import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizePromptMarkers,
  extractPromptBody,
  looksLikeClarificationRequest,
  extractClarifyingQuestions,
  checkSynthesisOutput,
  synthesizeWithRepair,
  REPAIR_INSTRUCTIONS,
} from "../synthesisOutput.mjs";

const quiet = { warn() {} };

const GOOD = `<thinking>Short intent; use placeholders.</thinking>
<context_grounding>none</context_grounding>
### PROMPT START
You are an expert email writer. Write an email to [RECIPIENT — default: a colleague] about [TOPIC].
Tone: [TONE — default: professional]. Do NOT invent facts.
### PROMPT END
<eval_prediction>0.8</eval_prediction>`;

const CLARIFYING_BODY = `I need a bit more information before I can write this prompt:
1. Who is the email for?
2. What is the email about?
3. What tone should it use?`;

const CLARIFYING_IN_MARKERS = `<thinking>The Raw Intent is just the word "email". Clarity is far below 0.7.</thinking>
### PROMPT START
${CLARIFYING_BODY}
### PROMPT END`;

const NO_MARKER = `<thinking>The Raw Intent is just the word "email" ... Clarity is far below the 0.7 threshold, so I must enter CLARIFICATION_MODE rather than guess.</thinking>
1. Who is the recipient?
2. What is the purpose of the email?`;

function fakeModel(replies) {
  const calls = [];
  return {
    calls,
    complete: async (messages) => {
      calls.push(messages);
      const next = replies[calls.length - 1];
      if (next instanceof Error) throw next;
      return { content: next, finishReason: "stop" };
    },
  };
}

test("marker variants are normalised to the exact front-end form", () => {
  for (const variant of ["## Prompt Start", "####  PROMPT START ###", "###prompt start", "### Prompt  Start"]) {
    const out = normalizePromptMarkers(`${variant}\nBody text here\n### prompt end`);
    assert.equal(out, "### PROMPT START\nBody text here\n### PROMPT END");
  }
  assert.equal(extractPromptBody(normalizePromptMarkers("## prompt start\nHello\n## PROMPT END ##")), "Hello");
});

test("a real prompt passes the check unchanged", () => {
  const res = checkSynthesisOutput(GOOD);
  assert.equal(res.ok, true);
  assert.equal(res.output, GOOD);
  assert.equal(looksLikeClarificationRequest(extractPromptBody(GOOD)), false);
});

test("clarification-style replies inside the markers are detected", () => {
  assert.equal(looksLikeClarificationRequest(CLARIFYING_BODY), true);
  assert.equal(looksLikeClarificationRequest("1. Who is the audience?\n2. What format do you want?"), true);
  assert.equal(looksLikeClarificationRequest("Could you clarify what the email is about?"), true);
  assert.equal(checkSynthesisOutput(CLARIFYING_IN_MARKERS).reason, "clarification");
  assert.deepEqual(extractClarifyingQuestions(CLARIFYING_BODY), [
    "Who is the email for?",
    "What is the email about?",
    "What tone should it use?",
  ]);
});

test("prompts that tell the later AI to ask questions are not mistaken for clarification", () => {
  const body = `You are a support agent. Read the customer's message in <message>.
If key details are missing, ask the customer up to two clarifying questions, such as "Could you share your order number?".
Otherwise reply with a resolution in under 150 words. Do NOT promise refunds.`;
  assert.equal(looksLikeClarificationRequest(body), false);
});

test("missing marker: retries once with a reformat instruction and succeeds", async () => {
  const model = fakeModel([NO_MARKER, GOOD]);
  const res = await synthesizeWithRepair({ complete: model.complete, system: "SYS", userInput: "email", log: quiet });
  assert.equal(res.ok, true);
  assert.equal(res.repaired, true);
  assert.equal(res.output, GOOD);
  assert.equal(model.calls.length, 2);
  const retry = model.calls[1];
  assert.deepEqual(retry.slice(0, 2), [
    { role: "system", content: "SYS" },
    { role: "user", content: "email" },
  ]);
  assert.deepEqual(retry[2], { role: "assistant", content: NO_MARKER });
  assert.deepEqual(retry[3], { role: "user", content: REPAIR_INSTRUCTIONS.missing_marker });
});

test("missing marker twice: returns a failure only after the retry", async () => {
  const model = fakeModel(["no markers here", "still nothing"]);
  const res = await synthesizeWithRepair({ complete: model.complete, system: "S", userInput: "email", log: quiet });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "missing_marker");
  assert.equal(res.attempts, 2);
  assert.equal(model.calls.length, 2);
});

test("empty first output: retry omits the empty assistant turn", async () => {
  const model = fakeModel(["", GOOD]);
  const res = await synthesizeWithRepair({ complete: model.complete, system: "S", userInput: "email", log: quiet });
  assert.equal(res.ok, true);
  assert.equal(model.calls[1].length, 3);
  assert.equal(model.calls[1][2].role, "user");
});

test("a repair-call error counts as a failed repair, not a crash", async () => {
  const model = fakeModel(["nothing", new Error("socket hang up")]);
  const res = await synthesizeWithRepair({ complete: model.complete, system: "S", userInput: "email", log: quiet });
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 1);
});

test("the first call's error propagates to the caller", async () => {
  const model = fakeModel([new Error("quota")]);
  await assert.rejects(
    synthesizeWithRepair({ complete: model.complete, system: "S", userInput: "email", log: quiet }),
    /quota/
  );
});

test("questions inside the markers: regenerated with placeholders", async () => {
  const model = fakeModel([CLARIFYING_IN_MARKERS, GOOD]);
  const res = await synthesizeWithRepair({ complete: model.complete, system: "S", userInput: "email", log: quiet });
  assert.equal(res.ok, true);
  assert.equal(res.output, GOOD);
  assert.equal(model.calls[1].at(-1).content, REPAIR_INSTRUCTIONS.clarification);
});

test("questions inside the markers twice: failure carries the questions, never a prompt", async () => {
  const model = fakeModel([CLARIFYING_IN_MARKERS, CLARIFYING_IN_MARKERS]);
  const res = await synthesizeWithRepair({ complete: model.complete, system: "S", userInput: "email", log: quiet });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "clarification");
  assert.equal(res.questions.length, 3);
});

test("non-English text survives marker normalisation and body extraction", () => {
  const telugu = "ప్రపంచం గురించి ఒక ఇమెయిల్ రాయండి";
  const out = normalizePromptMarkers(`## prompt start\n${telugu}\n### PROMPT END`);
  assert.equal(extractPromptBody(out), telugu);
  assert.ok(out.includes("ప్రపంచం"));
});

test("real prompts written in the user's voice are not flagged, even with a clarification phrase", () => {
  const firstPerson = `Before I can write my quarterly report, I need you to gather the key numbers.
1. What were total sales for Q3?
2. Which region grew fastest?
Present the answers as a short table. Do not estimate missing figures.`;
  assert.equal(looksLikeClarificationRequest(firstPerson), false);

  const needMore = `I need more information about electric vehicle adoption in India.
You are a market analyst. Summarise adoption trends since 2020 for [AUDIENCE — default: investors].
What are the three biggest barriers?`;
  assert.equal(looksLikeClarificationRequest(needMore), false);

  const sectioned = `## Task
Could you clarify the trade-offs between REST and GraphQL for a mobile team?
## Output
A comparison table.`;
  assert.equal(looksLikeClarificationRequest(sectioned), false);

  const xml = `<task>Answer these for a beginner:
1. What is a vector database?
2. When should I use one?</task>`;
  assert.equal(looksLikeClarificationRequest(xml), false);
});

test("a phrase alone is not enough: the body must also be mostly questions", () => {
  assert.equal(looksLikeClarificationRequest(
    "Before I can write the summary, read the three attached notes carefully.\nThen list the decisions made.\nKeep it under 100 words."
  ), false);
  // Mostly questions, no prompt structure, with a first-person ask: flagged.
  assert.equal(looksLikeClarificationRequest(
    "Before I can write this prompt, I need to know:\nWho will read the email?"
  ), true);
});
