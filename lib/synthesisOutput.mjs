// Synthesis output checks and the one-shot repair pass. Dependency-free: the
// model call is injected, so the unit tests can drive every path.

export const PROMPT_START = "### PROMPT START";
export const PROMPT_END = "### PROMPT END";

// Tolerates case, spacing and extra/missing "#" ("## Prompt Start",
// "#### PROMPT START ###"). User input has these markers redacted before
// synthesis, so a match here can only come from the model.
const START_VARIANT = /#{2,6}[ \t]*prompt[ \t]*start\b[ \t]*#*/gi;
const END_VARIANT = /#{2,6}[ \t]*prompt[ \t]*end\b[ \t]*#*/gi;

/** Rewrite marker variants to the exact form the front-end parser expects. */
export function normalizePromptMarkers(text) {
  if (typeof text !== "string") return "";
  return text.replace(START_VARIANT, PROMPT_START).replace(END_VARIANT, PROMPT_END);
}

export function hasPromptStart(text) {
  return typeof text === "string" && text.includes(PROMPT_START);
}

/** Body between the (normalized) markers, or "" when there is no start marker. */
export function extractPromptBody(text) {
  if (!hasPromptStart(text)) return "";
  const after = text.slice(text.indexOf(PROMPT_START) + PROMPT_START.length);
  const end = after.indexOf(PROMPT_END);
  return (end === -1 ? after : after.slice(0, end)).trim();
}

// First-person requests addressed to the user. On their own these prove
// nothing: a real prompt can be written in the user's voice ("Before I can
// write my report, I need you to…"), so a phrase only counts as supporting
// evidence next to the structural checks below.
const CLARIFICATION_PHRASES = [
  /\bI (?:need|would need|'d need|require) (?:a (?:bit|little) )?(?:more|some|additional|further) (?:information|info|details|context)\b/i,
  /\bbefore I (?:can )?(?:write|create|draft|generate|craft|build|produce)\b/i,
  /^\s*(?:could|can|would) you (?:please )?(?:clarify|tell me|provide|share|specify|let me know)\b/i,
  /\bplease (?:answer|clarify|provide answers to|respond to) (?:the following|these|a few)\b/i,
  /\bto (?:write|create|craft|generate) (?:a |the |an |this )?(?:good |effective |better )?prompt,? I\b/i,
  /\bCLARIFICATION_MODE\b/,
];

// Structure every synthesized prompt carries and a list of questions to the
// user doesn't: the system prompt requires a role, a negative-constraint
// section and placeholders for unknowns.
const PROMPT_SIGNALS = [
  /\b(?:you are|act as|your (?:role|task) is)\b/i, // role line
  /\b(?:do not|don't|never|must not|should not|avoid)\b/i, // negative constraints
  /\[[A-Z][A-Z0-9_ ]{2,}(?:[\]—:-]|\s—)/, // [PLACEHOLDER] or [TONE — default: …]
  /<\/?(?:role|task|context|constraints|instructions|output_format|source_material)>/i, // XML sections
  /^\s*#{1,4}\s+\S/m, // markdown section headers
  /^\s*\*\*[^*\n]{2,40}\*\*:?\s*$/m, // bold section labels
];

const QUESTION_LINE = /^\s*(?:\d+[.)]|[-*•]|Q\d*[:.])?\s*.+\?\s*$/;

/**
 * True when the text between the markers is a request for more information
 * rather than a prompt. All of these must hold:
 *   - it asks at least one question, and question lines make up at least
 *     half of its lines;
 *   - it shows none of the structure a real prompt has (PROMPT_SIGNALS);
 *   - it is short, and either opens with a first-person ask or asks 2+
 *     questions.
 * A false positive costs one repair call; a prompt is only rejected if the
 * repaired output fails these checks too.
 */
export function looksLikeClarificationRequest(body) {
  if (typeof body !== "string" || !body.trim()) return false;
  if (body.length > 1500) return false;

  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const questions = lines.filter((l) => QUESTION_LINE.test(l));
  if (questions.length === 0 || questions.length / lines.length < 0.5) return false;
  if (PROMPT_SIGNALS.some((re) => re.test(body))) return false;

  // Only the opening is checked: a clarification reply leads with its ask.
  const head = body.trimStart().slice(0, 400);
  return questions.length >= 2 || CLARIFICATION_PHRASES.some((re) => re.test(head));
}

/** Question lines from a clarification-style reply, for the clarification UI. */
export function extractClarifyingQuestions(text, max = 3) {
  if (typeof text !== "string") return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => QUESTION_LINE.test(l))
    .map((l) => l.replace(/^(?:\d+[.)]|[-*•]|Q\d*[:.])\s*/, "").replace(/\*\*/g, "").trim())
    .filter((q) => q.length > 3)
    .slice(0, max);
}

/** Classify a synthesis output. */
export function checkSynthesisOutput(raw) {
  const output = normalizePromptMarkers(raw);
  if (!hasPromptStart(output)) return { ok: false, reason: "missing_marker", output };
  if (looksLikeClarificationRequest(extractPromptBody(output))) {
    return { ok: false, reason: "clarification", output };
  }
  return { ok: true, output };
}

export const REPAIR_INSTRUCTIONS = {
  missing_marker:
    "Your previous answer is missing the required format. Rewrite it now as the final prompt using the exact OUTPUT FORMAT: <thinking>, <context_grounding>, then the prompt between a line \"### PROMPT START\" and a line \"### PROMPT END\", then <eval_prediction>. If your previous answer asked questions, do not ask them: write the prompt and insert [PLACEHOLDER — default: ...] for each missing detail.",
  clarification:
    "Clarification is already complete. Do not ask questions. Your previous answer put questions between the markers instead of a prompt. Write the final prompt now between \"### PROMPT START\" and \"### PROMPT END\", using [PLACEHOLDER — default: ...] for each missing detail, in the exact OUTPUT FORMAT.",
};

/**
 * Run synthesis and, if the output fails the shape checks, ask the model once
 * to fix it. `complete(messages)` returns { content, finishReason, usage }.
 * The first call's errors propagate (the caller reports them as stage "llm");
 * an error during the repair call counts as a failed repair.
 *
 * Returns { ok: true, output, repaired } or
 *         { ok: false, reason, output, questions, attempts }.
 */
export async function synthesizeWithRepair({ complete, system, userInput, log = console }) {
  const messages = [
    { role: "system", content: system },
    { role: "user", content: userInput },
  ];

  const first = await complete(messages);
  const firstCheck = checkSynthesisOutput(first?.content ?? "");
  if (firstCheck.ok) return { ok: true, output: firstCheck.output, repaired: false };

  log.warn?.("[synthesis] output failed shape check; retrying once.", JSON.stringify({
    reason: firstCheck.reason,
    output_length: (first?.content ?? "").length,
    finish_reason: first?.finishReason ?? null,
    head: (first?.content ?? "").slice(0, 200),
  }));

  const repairMessages = [...messages];
  // An empty assistant turn is rejected by some providers; with nothing to
  // reformat, just restate the requirement after the original request.
  if (first?.content?.trim()) repairMessages.push({ role: "assistant", content: first.content });
  repairMessages.push({ role: "user", content: REPAIR_INSTRUCTIONS[firstCheck.reason] });

  let second = null;
  try {
    second = await complete(repairMessages);
  } catch (err) {
    log.warn?.("[synthesis] repair call failed:", err?.message);
  }
  const secondCheck = second ? checkSynthesisOutput(second.content ?? "") : null;
  if (secondCheck?.ok) return { ok: true, output: secondCheck.output, repaired: true };

  const finalCheck = secondCheck ?? firstCheck;
  log.warn?.("[synthesis] repair failed.", JSON.stringify({
    reason: finalCheck.reason,
    output_length: (second?.content ?? "").length,
    finish_reason: second?.finishReason ?? null,
    head: (second?.content ?? "").slice(0, 200),
  }));

  const questionSource = [secondCheck, firstCheck]
    .filter((c) => c && c.reason === "clarification")
    .map((c) => extractPromptBody(c.output))[0]
    ?? (looksLikeClarificationRequest(first?.content ?? "") ? first.content : "");
  return {
    ok: false,
    reason: finalCheck.reason,
    output: finalCheck.output,
    questions: extractClarifyingQuestions(questionSource),
    attempts: second ? 2 : 1,
  };
}
