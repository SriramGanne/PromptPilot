import { NextResponse, after } from "next/server";
import OpenAI from "openai";
import { supabase } from "../../../lib/supabase";
import { getCachedResult, setCachedResult } from "../../../lib/semanticCache";
import { enforceRateLimit, getClientIp } from "../../../lib/ratelimit";
import { evaluatePrompt } from "../../../lib/evaluatePrompt";
import { refinePrompt } from "../../../lib/refinePrompt";
import { REASONING_MODEL } from "../../../lib/models.mjs";
import { embedText } from "../../../lib/embeddings.mjs";
import { MIN_INPUT_LEN, MAX_INPUT_LEN } from "../../../lib/limits.mjs";
import { retrieveHybridResearch } from "../../../lib/vaultSearch.mjs";
import { selectResearchWithinBudget } from "../../../lib/researchSelection.mjs";
import { buildSynthesisSystem } from "../../../lib/synthesisPrompt.mjs";
import { synthesizeWithRepair, looksLikeClarificationRequest, extractPromptBody } from "../../../lib/synthesisOutput.mjs";
import { composeFinalScores, rescoreTimeoutMs } from "../../../lib/finalScores.mjs";
import { shouldCacheResult, isServableCachedResult } from "../../../lib/cachePolicy.mjs";
import { getCitedSources } from "../../../lib/researchCitations.mjs";
import { getTechniqueVocabulary, buildRetrievalQuerySystem } from "../../../lib/vaultTaxonomy.mjs";
import { hasSuppliedSourceBlock, hasMissingSourceMaterial, ensureSourceMaterialInPrompt } from "../../../lib/sourceMaterialGuard.mjs";

// The pipeline (retrieve → draft → judge → optional refine) normally finishes
// in ~20s but can approach a minute when Together is under load and refinement
// fires. Without this, Vercel's default ceiling would kill the stream mid-flight
// and the client would sit on a frozen stepper with no error. 60 is the maximum
// the Hobby plan allows and is valid on Pro too.
export const maxDuration = 60;

// ---------------------------------------------------------------------------
// Input validation constants
// ---------------------------------------------------------------------------

const ALLOWED_TARGET_MODELS = ["ChatGPT", "Claude", "Gemini", "Grok"];

// Tokens/markers that only our system prompt should emit. If a user's raw
// intent contains any of these, a clever attacker could trick the client-side
// parser into attributing their text to a privileged section (e.g. making
// "### PROMPT START" bogus content appear as the official output).
const PROMPT_INJECTION_MARKERS = [
  // Same variants the output normaliser accepts (lib/synthesisOutput.mjs),
  // so user text can never be promoted to a real marker.
  /#{2,6}[ \t]*PROMPT[ \t]*START/gi,
  /#{2,6}[ \t]*PROMPT[ \t]*END/gi,
  /<\/?thinking>/gi,
  /<\/?context_grounding>/gi,
  /<\/?eval_prediction>/gi,
];

function sanitizeUserInput(text) {
  let out = text;
  for (const re of PROMPT_INJECTION_MARKERS) out = out.replace(re, "[redacted]");
  return out;
}

/**
 * Validate + normalize the incoming POST body.
 * Returns { ok: true, userInput, targetModel, skipClarification } or
 * { ok: false, status, error } on failure. Errors returned here are safe to
 * surface to the client — they describe the client's own mistake, not our
 * internals.
 */
function validateBody(body) {
  if (!body || typeof body !== "object") {
    return { ok: false, status: 400, error: "Request body must be a JSON object." };
  }
  const { userInput, targetModel, skipClarification } = body;

  if (typeof userInput !== "string") {
    return { ok: false, status: 400, error: "userInput must be a string." };
  }
  const trimmed = userInput.trim();
  if (trimmed.length < MIN_INPUT_LEN) {
    return { ok: false, status: 400, error: `userInput must be at least ${MIN_INPUT_LEN} characters.` };
  }
  if (trimmed.length > MAX_INPUT_LEN) {
    return { ok: false, status: 413, error: `userInput exceeds ${MAX_INPUT_LEN} character limit.` };
  }
  if (typeof targetModel !== "string" || !ALLOWED_TARGET_MODELS.includes(targetModel)) {
    return {
      ok: false,
      status: 400,
      error: `targetModel must be one of: ${ALLOWED_TARGET_MODELS.join(", ")}.`,
    };
  }

  return {
    ok: true,
    userInput: sanitizeUserInput(trimmed),
    targetModel,
    // Strict boolean check — reject string "true"/"false" and any other truthy
    // value, so attackers can't cheaply bypass gap analysis.
    skipClarification: skipClarification === true,
  };
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

const together = new OpenAI({
  apiKey: process.env.TOGETHER_API_KEY,
  baseURL: "https://api.together.xyz/v1",
});

// ---------------------------------------------------------------------------
// Call limits
// ---------------------------------------------------------------------------

// Timeouts only trip on a genuinely hung provider so the request fails fast
// instead of stalling the user on the skeleton forever.
const SYNTHESIS_TIMEOUT_MS = 60000;
// The repair pass only runs after a full synthesis, so it gets what is left of
// the 60s function budget in the typical case (~6s synthesis), not a full minute.
const SYNTHESIS_REPAIR_TIMEOUT_MS = 30000;
const GAP_ANALYSIS_TIMEOUT_MS = 30000;

// Runaway guards, not budgets. GLM-5.3-Flash's reasoning tokens count toward
// max_tokens alongside the visible content, so these are deliberately loose.
const GAP_ANALYSIS_MAX_TOKENS = 2000;
const SYNTHESIS_MAX_TOKENS = 8000;

// Latency control, not cost control. GLM-5.3-Flash always runs a hidden
// reasoning pass; at its default ("max") synthesis emitted ~1800 reasoning
// tokens (30s) on top of the explicit <thinking> section the prompt already
// asks for — the same reasoning done twice. "low" cut synthesis to ~6s with
// judge scores unchanged (see commit history for the A/B).
const REASONING_EFFORT = "low";

// ---------------------------------------------------------------------------
// Prompt templates
// ---------------------------------------------------------------------------

// Synthesis system prompt (BASE_SYSTEM_MESSAGE, MODEL_HINTS) lives in
// lib/synthesisPrompt.mjs so it can be unit-tested.

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function estimateTokens(text) {
  return Math.ceil(text.trim().split(/\s+/).filter(Boolean).length * 1.3);
}

function extractJSON(text) {
  try { return JSON.parse(text); } catch { /* fall through */ }
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try { return JSON.parse(match[0]); } catch { /* fall through */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Stage 1 — Gap Analysis
// ---------------------------------------------------------------------------

const GAP_ANALYSIS_SYSTEM = `You are a prompt clarity evaluator. Analyse the user's raw intent and return ONLY a JSON object — no prose, no markdown fences.

Schema:
{
  "sufficient": boolean,
  "clarityScore": number,
  "missingDimensions": string[],
  "questions": string[]
}

Dimensions to check:
- target_audience   : Who will read/use the output?
- output_format     : Expected structure (paragraph, list, JSON, code, table…)?
- tone              : Formal, casual, technical, empathetic…?
- task_constraints  : Word limits, forbidden topics, required sections?
- domain_context    : Is enough subject-matter context provided?

Rules:
- If 3+ dimensions are missing → sufficient: false
- clarityScore < 0.7 → sufficient: false
- Return at most 3 questions, each under 15 words.`;

async function analyzeGaps(userInput) {
  const response = await together.chat.completions.create(
    {
      model: REASONING_MODEL,
      messages: [
        { role: "system", content: GAP_ANALYSIS_SYSTEM },
        { role: "user", content: userInput },
      ],
      temperature: 0.1,
      max_tokens: GAP_ANALYSIS_MAX_TOKENS,
      reasoning_effort: REASONING_EFFORT,
    },
    { timeout: GAP_ANALYSIS_TIMEOUT_MS, maxRetries: 1 }
  );

  const raw = response.choices[0].message.content.trim();
  const parsed = extractJSON(raw);

  if (!parsed) {
    // Default to INSUFFICIENT on parse failure — not sufficient. The prior
    // default let adversarial inputs (that made the model emit prose instead of
    // JSON) bypass the cheap gatekeeper and force the expensive synthesis
    // path on every call. A generic clarifying question is the correct
    // fail-safe: cheap, informative to the user, and not exploitable.
    console.warn("Gap analysis JSON parse failed; defaulting to sufficient=false. Raw:", raw);
    return {
      sufficient: false,
      clarityScore: 0.5,
      questions: [
        "Who is the intended audience for the output?",
        "What format or structure should the output take?",
        "Are there any specific constraints or requirements to follow?",
      ],
      missingDimensions: ["target_audience", "output_format", "task_constraints"],
    };
  }

  return {
    sufficient: Boolean(parsed.sufficient),
    clarityScore: Number(parsed.clarityScore ?? 0.5),
    questions: Array.isArray(parsed.questions) ? parsed.questions.slice(0, 3) : [],
    missingDimensions: Array.isArray(parsed.missingDimensions) ? parsed.missingDimensions : [],
  };
}

// ---------------------------------------------------------------------------
// Stage 2a — Embedding
// ---------------------------------------------------------------------------

// The embedding only feeds the semantic cache and RAG retrieval, both of which
// already degrade to a no-op. So an embedding failure must not fail the
// request — resolve to null and let those stages skip.
async function embedQuery(text) {
  try {
    return await embedText(text);
  } catch (err) {
    console.warn("[generate] embedding failed — skipping cache + RAG:", err?.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Stage 2b — Retrieval query rewrite (HyDE)
// ---------------------------------------------------------------------------

// User intents are TASKS ("write a cover letter") but vault entries describe
// TECHNIQUES ("Chain-of-Thought"), so embedding the raw intent gives weak,
// often wrong matches (measured: 0.2-0.4, e.g. cover letter → EmotionPrompt).
// Instead, have the model write a short hypothetical passage about which
// techniques suit the task, and embed THAT — technique-language matches
// technique-language. Semantic similarity alone cannot distinguish every
// optimization sibling; lexical fusion below retains the original intent.
//
// The semantic cache must NOT use this embedding: two different intents that
// call for the same techniques would cache-hit each other and serve the wrong
// prompt. The cache keys on the raw-intent embedding; only RAG uses this one.
// The technique vocabulary is read from the ACTIVE vault rather than
// hardcoded. The previous inline list was a snapshot that silently rotted:
// it still named archived techniques (Toolformer, Constitutional AI) and knew
// nothing about anything added since. getTechniqueVocabulary() caches per
// process, so this costs no round trip per request.
const RETRIEVAL_QUERY_TIMEOUT_MS = 30000;
const RETRIEVAL_QUERY_MAX_TOKENS = 2000;

// Never throws: on any failure resolves to null and the caller falls back to
// the raw-intent embedding, so retrieval degrades rather than disappears.
async function buildRetrievalEmbedding(userInput) {
  try {
    const vocabulary = await getTechniqueVocabulary(supabase);
    const response = await together.chat.completions.create(
      {
        model: REASONING_MODEL,
        messages: [
          { role: "system", content: buildRetrievalQuerySystem(vocabulary) },
          { role: "user", content: userInput },
        ],
        temperature: 0.2,
        max_tokens: RETRIEVAL_QUERY_MAX_TOKENS,
        reasoning_effort: REASONING_EFFORT,
      },
      { timeout: RETRIEVAL_QUERY_TIMEOUT_MS, maxRetries: 1 }
    );
    const passage = response.choices?.[0]?.message?.content?.trim();
    if (!passage) return null;
    return await embedText(passage);
  } catch (err) {
    console.warn("[generate] retrieval query rewrite failed — falling back to intent embedding:", err?.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Stage 2c — RAG retrieval (enriched with citation_url)
// ---------------------------------------------------------------------------

// Floor calibrated for text-embedding-3-small. With the HyDE rewrite above,
// genuine matches land at 0.5-0.7; on the raw-intent fallback path they land
// at 0.27-0.42 with noise at <=0.22. (The old 0.65 was for e5, whose baseline
// similarity is ~0.8 for anything.)
const RAG_MATCH_THRESHOLD = 0.25;

// Keep the research context bounded even when many vault records qualify.
const RAG_CONTEXT_CHAR_BUDGET = 8000;

async function retrieveContext(embedding, originalQuery) {
  try {
    return await retrieveHybridResearch(supabase, embedding, {
      query: originalQuery,
      limit: Infinity,
      matchThreshold: RAG_MATCH_THRESHOLD,
    });
  } catch (err) {
    console.warn("RAG retrieval skipped:", err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Stage 3 — Synthesis
// ---------------------------------------------------------------------------

// buildSynthesisSystem lives in lib/synthesisPrompt.mjs.

// ---------------------------------------------------------------------------
// Stage 4 — Faithfulness Score (simplified Ragas)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the","a","an","and","or","but","in","on","at","to","for","of","with","by",
  "from","is","are","was","were","be","been","have","has","had","do","does",
  "did","will","would","could","should","may","might","that","this","these",
  "those","it","its","as","if","not","no","so","also","than","into","about",
  "each","which","their","there","use","used","using","your","you","your",
]);

function meaningfulWords(text) {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 4 && !STOPWORDS.has(w))
  );
}

function computeFaithfulness(ragChunks, output) {
  if (!ragChunks.length) return null;
  const contextWords = new Set(ragChunks.flatMap((c) => [...meaningfulWords(c.content)]));
  const outputWords = meaningfulWords(output);
  if (!outputWords.size) return 0;
  let grounded = 0;
  for (const word of outputWords) if (contextWords.has(word)) grounded++;
  return Math.round((grounded / outputWords.size) * 100) / 100;
}

// ---------------------------------------------------------------------------
// POST — streaming NDJSON pipeline
// ---------------------------------------------------------------------------
//
// Event shapes (one JSON object per line):
//   { type: "clarifying", clarityScore, missingDimensions, questions }
//   { type: "cached",  ...fullPayload }
//   { type: "stage",   key, label }      // lightweight progress label
//   { type: "meta",    clarityScore, ragSources, originalTokens, targetModel }
//   { type: "draft",   optimizedPrompt }  // V1, shown while the judge runs
//   { type: "done",    ...finalMetrics } // after eval + optional refinement
//   { type: "error",   error }
//
// Eval Layer V1 intentionally does NOT stream V1 token-by-token: the final
// prompt can only be chosen AFTER judge evaluation and optional refinement
// complete. Instead we emit coarse `stage` events so the client can show a
// deterministic loading sequence (retrieving → optimizing → evaluating →
// refining) while the orchestration runs.
// ---------------------------------------------------------------------------

export async function POST(request) {
  // ── Rate limiting ─────────────────────────────────────────────────────
  // Must run BEFORE body parse / LLM calls so an attacker burning requests
  // doesn't cost us anything beyond one cheap Redis round-trip.
  const ip = getClientIp(request);
  const rl = await enforceRateLimit(ip).catch((err) => {
    // Fail open on rate-limiter errors — better to accept a flood than to
    // hard-fail legitimate traffic if Upstash has a hiccup. Log loudly so
    // we notice.
    console.error("Rate limiter error (failing open):", err.message);
    return { ok: true };
  });
  if (!rl.ok) {
    return NextResponse.json(
      {
        error: rl.scope === "daily"
          ? "Daily limit reached. Please try again tomorrow."
          : "You're going too fast. Please wait a moment and try again.",
        stage: "validation",
        code: rl.scope === "daily" ? "RATE_LIMIT_DAILY" : "RATE_LIMIT_BURST",
        retryAfterSec: rl.retryAfterSec,
      },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  // ── Body parse + validation ───────────────────────────────────────────
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const v = validateBody(body);
  if (!v.ok) {
    return NextResponse.json(
      { error: v.error, stage: "validation", code: "INVALID_INPUT" },
      { status: v.status }
    );
  }
  const { userInput, targetModel, skipClarification } = v;

  const encoder = new TextEncoder();

  // Work that runs after the response closes (cache write, metrics log).
  // Without after(), Vercel may freeze the function as soon as the stream
  // ends, which cut those requests off mid-flight ("fetch failed"). The
  // stream resolves this promise on every exit path, so after() never waits
  // on work that was not started.
  const backgroundTasks = [];
  let releaseBackground;
  const backgroundDone = new Promise((resolve) => { releaseBackground = resolve; });
  after(() => backgroundDone);

  const stream = new ReadableStream({
    async start(controller) {
     try {
      const streamStartedAt = Date.now();
      const send = (obj) => {
        const event = ["stage", "draft", "done", "error"].includes(obj.type)
          ? { ...obj, elapsedMs: Date.now() - streamStartedAt }
          : obj;
        controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };

      // Per-stage error emitter. Logs the raw error server-side (visible in
      // Vercel function logs as `[generate] <stage>`) and emits a structured
      // NDJSON error event the client can render verbatim. We deliberately
      // ship `stage` + `code` — useful for debugging — but keep the raw
      // error message out of `error` (that string is user-facing).
      const stageFail = (stage, err, userMessage) => {
        console.error("[generate]", stage, err);
        send({
          type: "error",
          stage,
          code: err?.code || "STAGE_ERROR",
          error: userMessage,
        });
        controller.close();
      };

      // ── Parallel: gap analysis + intent embedding + retrieval rewrite ──
      // Gap analysis decides whether we even synthesize. The intent
      // embedding feeds the semantic cache. The retrieval rewrite (HyDE)
      // takes several seconds, so it is STARTED here but only awaited right
      // before RAG — the clarification path and cache hits never wait on it.
      //
      // skipClarification bypasses gap analysis entirely — used when the
      // user clicks "Skip & Generate" on the clarification step, or on any
      // re-submission after a clarifying round. Prevents infinite loops
      // and lets users force a generation with whatever detail they have.
      const retrievalEmbeddingPromise = buildRetrievalEmbedding(userInput);
      const queryEmbeddingPromise = embedQuery(userInput); // never rejects
      let gap;
      try {
        gap = skipClarification
          ? { sufficient: true, clarityScore: 0.7, questions: [], missingDimensions: [] }
          : await analyzeGaps(userInput);
      } catch (err) {
        return stageFail(
          "llm",
          err,
          "Our reasoning model couldn't analyse your intent. Please try again in a moment."
        );
      }

      try {

        if (!gap.sufficient) {
          send({
            type: "clarifying",
            clarityScore: gap.clarityScore,
            missingDimensions: gap.missingDimensions,
            questions: gap.questions,
          });
          controller.close();
          return;
        }

        // ── Semantic cache ────────────────────────────────────────────────
        const queryEmbedding = await queryEmbeddingPromise;
        // Similar requests can contain different source text; reuse would return
        // another user's material instead of the material supplied here.
        const hasSuppliedSource = hasSuppliedSourceBlock(userInput);
        // Older entries can hold a failed judge review or clarification
        // questions in place of a prompt. The lookup skips those and serves
        // the best remaining match, or misses if there is none.
        const cached = queryEmbedding && !hasSuppliedSource
          ? await getCachedResult(queryEmbedding, targetModel, {
              isServable: (payload) => isServableCachedResult(payload, {
                looksLikeClarification: (text) => looksLikeClarificationRequest(extractPromptBody(text)),
              }),
            })
          : null;
        if (cached) {
          send({ type: "cached", ...cached });
          controller.close();
          return;
        }

        // ── Stage 2b — RAG retrieval ──────────────────────────────────────
        send({ type: "stage", key: "retrieving", label: "Retrieving prompting techniques…" });
        const retrievalEmbedding = (await retrievalEmbeddingPromise) ?? queryEmbedding;
        const qualifyingChunks = retrievalEmbedding ? await retrieveContext(retrievalEmbedding, userInput) : [];
        const {
          selected: ragChunks,
          qualifyingCount: qualifyingSourceCount,
          suppliedCount: suppliedSourceCount,
        } = selectResearchWithinBudget(qualifyingChunks, RAG_CONTEXT_CHAR_BUDGET);
        const originalTokens = estimateTokens(userInput);

        const ragSources = ragChunks.map((c, i) => ({
          id: i + 1,
          title: c.title,
          similarity: c.similarity,
          citation_url: c.citation_url ?? null,
        }));

        // Meta event: UI can render RAG badges + clarity immediately.
        send({
          type: "meta",
          clarityScore: gap.clarityScore,
          ragSources,
          qualifyingSourceCount,
          suppliedSourceCount,
          originalTokens,
          targetModel,
        });

        // ── Stage 3 — GLM Optimization V1 (non-streaming) ───────────────
        // Buffered rather than token-streamed so the shape guard below can
        // reject malformed output before anything reaches the client.
        // Isolated try/catch so a Together AI quota/network error surfaces
        // as stage "llm".
        send({ type: "stage", key: "optimizing", label: "Drafting your prompt…" });
        // One model call. Used for the draft and, if the draft fails the
        // shape checks, for a single repair pass (see synthesizeWithRepair).
        let synthCalls = 0;
        const completeSynthesis = async (messages) => {
          const callStartedAt = Date.now();
          const isRepair = synthCalls++ > 0;
          const completion = await together.chat.completions.create(
            {
              model: REASONING_MODEL,
              messages,
              temperature: 0.4,
              max_tokens: SYNTHESIS_MAX_TOKENS,
              reasoning_effort: REASONING_EFFORT,
            },
            // Bound the call: one retry max so a timeout can't be multiplied by
            // the SDK's default 2 retries into a multi-minute hang. The repair
            // pass gets a tighter budget and no retry, to stay inside maxDuration.
            isRepair
              ? { timeout: SYNTHESIS_REPAIR_TIMEOUT_MS, maxRetries: 0 }
              : { timeout: SYNTHESIS_TIMEOUT_MS, maxRetries: 1 }
          );
          const choice = completion.choices?.[0];
          console.log("[synthesis]", JSON.stringify({
            repair: isRepair,
            latency_ms: Date.now() - callStartedAt,
            finish_reason: choice?.finish_reason ?? null,
            output_length: choice?.message?.content?.length ?? 0,
            completion_tokens: completion.usage?.completion_tokens ?? null,
            reasoning_tokens: completion.usage?.completion_tokens_details?.reasoning_tokens ?? null,
          }));
          return { content: choice?.message?.content ?? "", finishReason: choice?.finish_reason ?? null };
        };

        let synthesis;
        try {
          synthesis = await synthesizeWithRepair({
            complete: completeSynthesis,
            system: buildSynthesisSystem(targetModel, ragChunks, { skipClarification }),
            userInput,
          });
        } catch (err) {
          const timedOut =
            err?.name === "APIConnectionTimeoutError" || /timed? ?out/i.test(err?.message ?? "");
          return stageFail(
            "llm",
            err,
            timedOut
              ? "Optimization took too long and timed out. Please try again — shortening your intent can help."
              : "The synthesis model failed. Please try again — if it persists, shorten your intent."
          );
        }

        // ── Output shape guard ────────────────────────────────────────────
        // Marker variants are already normalised to "### PROMPT START". If the
        // model still gave no prompt (no marker, or questions between the
        // markers) after the repair pass, nothing is evaluated or cached.
        if (!synthesis.ok) {
          console.warn("[generate] synthesis unusable after repair:", JSON.stringify({
            reason: synthesis.reason,
            attempts: synthesis.attempts,
            output_length: synthesis.output.length,
          }));
          // The model is asking for details. If the user hasn't been through
          // clarification yet, show its questions there instead of an error.
          if (synthesis.reason === "clarification" && !skipClarification && synthesis.questions.length > 0) {
            send({
              type: "clarifying",
              clarityScore: gap.clarityScore,
              missingDimensions: gap.missingDimensions,
              questions: synthesis.questions,
            });
            controller.close();
            return;
          }
          send({
            type: "error",
            stage: "llm",
            code: "MALFORMED_OUTPUT",
            error: "The model didn't return a usable prompt. Please try again, or add a little more detail to your intent.",
          });
          controller.close();
          return;
        }
        let v1Output = synthesis.output;

        if (hasMissingSourceMaterial(userInput, v1Output)) {
          console.warn("[generate] synthesis omitted supplied source material; restoring it before review.");
        }
        v1Output = ensureSourceMaterialInPrompt(userInput, v1Output);

        // ── Draft ─────────────────────────────────────────────────────────
        // Show V1 now rather than after the judge: the judge + refinement
        // take longer than synthesis itself, and refinement only sometimes
        // replaces V1. The client renders the draft immediately and swaps in
        // the final prompt on `done` if it changed.
        send({ type: "draft", optimizedPrompt: v1Output });

        // ── Stage 4 — Judge evaluation (JUDGE_MODEL) ───────────────────────
        // evaluatePrompt() never throws: on disabled judge, missing key,
        // provider error, or bad JSON it returns { evaluation_failed: true }.
        send({ type: "stage", key: "evaluating", label: "Checking quality…" });
        // The judge grades only the prompt between the markers. The
        // <thinking>, <context_grounding> and <eval_prediction> blocks are
        // PromptPilot's working notes, not part of what the user copies, and
        // were being scored as if they were.
        const evaluationResult = await evaluatePrompt({
          userIntent: userInput,
          ragChunks,
          optimizedPromptV1: extractPromptBody(v1Output),
          targetModel,
        });

        // ── Stage 5 — Optional single-pass refinement ─────────────────────
        // Driven ONLY by the judge's refinement_required flag. Any failure
        // (timeout, provider error, malformed) falls back to V1 — we never
        // fail the request over refinement.
        let finalPrompt = v1Output;
        let refinementTriggered = false;
        let refinementSuccessful = false;
        let refinementLatencyMs = null;

        if (!evaluationResult.evaluation_failed && evaluationResult.refinement_required) {
          refinementTriggered = true;
          send({ type: "stage", key: "refining", label: "Refining based on quality check…" });

          const refineRes = await refinePrompt({
            originalUserIntent: userInput,
            retrievedChunks: ragChunks,
            optimizedPromptV1: v1Output,
            evaluationResult,
            targetModel,
          });

          refinementLatencyMs = refineRes.latencyMs ?? null;
          if (refineRes.ok) {
            finalPrompt = ensureSourceMaterialInPrompt(userInput, refineRes.refinedPrompt);
            refinementSuccessful = true;
          } else {
            console.warn(`[eval-layer] refinement fell back to V1 (reason: ${refineRes.reason})`);
          }
        }

        // ── Stage 5b — Re-score the refined prompt ────────────────────────
        // The V1 scores describe a prompt the user no longer sees, so the
        // refined V2 is graded again before `done`. Only when there is time
        // left inside maxDuration; otherwise the draft scores are returned
        // and labelled as such (scoresFor: "draft").
        let refinedEvaluation = null;
        if (refinementSuccessful) {
          const timeoutMs = rescoreTimeoutMs(Date.now() - streamStartedAt);
          if (timeoutMs) {
            refinedEvaluation = await evaluatePrompt({
              userIntent: userInput,
              ragChunks,
              optimizedPromptV1: extractPromptBody(finalPrompt),
              targetModel,
              timeoutMs,
            });
          } else {
            console.warn("[eval-layer] no time left to re-score the refined prompt; returning draft scores.");
          }
        }
        const scores = composeFinalScores({
          draftEvaluation: evaluationResult,
          refinedEvaluation,
          refinementSuccessful,
        });
        // The revision scored lower than the draft: ship the draft instead.
        const refinementReverted = scores.refinementReverted;
        if (refinementReverted) {
          console.warn("[eval-layer] refined prompt scored lower than the draft; keeping the draft.", JSON.stringify({
            draft: evaluationResult.composite_score ?? evaluationResult.overall_score,
            refined: refinedEvaluation.composite_score ?? refinedEvaluation.overall_score,
          }));
          finalPrompt = v1Output;
          refinementSuccessful = false;
        }

        // ── Telemetry (Part 6) ────────────────────────────────────────────
        console.log("[eval-layer]", JSON.stringify({
          target_model: targetModel,
          evaluation_failed: evaluationResult.evaluation_failed === true,
          judge_latency_ms: evaluationResult.latencyMs ?? null,
          refinement_triggered: refinementTriggered,
          refinement_successful: refinementSuccessful,
          refinement_reverted: refinementReverted,
          refinement_latency_ms: refinementLatencyMs,
          scores_for: scores.scoresFor,
        }));

        // ── Final metrics ─────────────────────────────────────────────────
        // The prompt the user copies, without PromptPilot's working notes.
        const promptText = extractPromptBody(finalPrompt);
        const optimizedTokens = estimateTokens(promptText);
        // Prompts usually grow (an 11-token intent becomes a ~600-token prompt),
        // which made this read as e.g. -5155%. Report a reduction only when
        // the prompt actually got shorter; null otherwise.
        const reductionPercent =
          originalTokens > 0 && optimizedTokens < originalTokens
            ? Math.round(((originalTokens - optimizedTokens) / originalTokens) * 100)
            : null;
        // Lexical faithfulness retained for the existing 0–1 metrics column and
        // dashboard fallback; the judge's scores live in evaluationResult.
        const faithfulnessScore = computeFaithfulness(ragChunks, promptText);
        const citedSources = getCitedSources(finalPrompt, ragSources);

        const finalPayload = {
          status: "optimized",
          // Full structured output (<thinking>, <context_grounding>, the
          // marked prompt, <eval_prediction>) for the client's parser and the
          // Review details panel.
          optimizedPrompt: finalPrompt,
          // Just the final prompt: what Copy puts on the clipboard.
          finalPrompt: promptText,
          // Scores for the prompt shown. scoresFor says whether they belong
          // to it ("final") or, if re-scoring was not possible, the draft.
          evaluationResult: scores.evaluationResult,
          draftEvaluationResult: scores.draftEvaluationResult,
          scoresFor: scores.scoresFor,
          refinementTriggered,
          refinementSuccessful,
          // true when a revision was made but scored lower, so the draft is shown.
          refinementReverted,
          // The revision's scores when it was kept or rejected on score; null
          // when there was none or it couldn't be scored.
          refinedEvaluationResult: scores.refinedEvaluationResult,
          faithfulnessScore,
          ragSources,
          citedSources,
          qualifyingSourceCount,
          suppliedSourceCount,
          clarityScore: gap.clarityScore,
          originalTokens,
          optimizedTokens,
          reductionPercent,
          targetModel,
          cacheHit: false,
        };

        // A failed judge (evaluation_failed) is never cached: the 24h entry
        // would keep serving "—" scores after the judge recovers.
        const cacheWritten = shouldCacheResult({ queryEmbedding, hasSuppliedSource, payload: finalPayload });
        send({ type: "done", ...finalPayload, cacheWritten });
        controller.close();

        // ── After the response: cache write + metrics log ─────────────────
        // Collected in backgroundTasks and kept alive by after() (see top).
        if (cacheWritten) {
          backgroundTasks.push(
            setCachedResult(queryEmbedding, targetModel, finalPayload).catch((err) =>
              console.warn("Cache write failed (non-fatal):", err.message)
            )
          );
        }

        backgroundTasks.push((async () => {
          const scored = (r) => r && r.evaluation_failed === false;
          // V1 and V2 scores for the dashboard. V2 comes from the re-score
          // above; null when there was no refinement or it couldn't be scored.
          const beforeEval = evaluationResult;
          const afterEval = refinedEvaluation;
          const row = {
            target_model: targetModel,
            // Pre-refinement (V1) quality from the judge:
            intent_fidelity:  scored(beforeEval) ? beforeEval.faithfulness_score : null,
            technique_used:   scored(beforeEval) ? beforeEval.context_relevancy_score : null,
            overall_quality:  scored(beforeEval) ? beforeEval.overall_score : null,
            constraint_adherence: scored(beforeEval) ? beforeEval.constraint_adherence_score : null,
            task_success:         scored(beforeEval) ? beforeEval.task_success_score : null,
            output_quality:       scored(beforeEval) ? beforeEval.output_quality_score : null,
            composite_score:      scored(beforeEval) ? beforeEval.composite_score : null,
            constraint_adherence_reasoning: scored(beforeEval) ? beforeEval.constraint_adherence_reasoning : null,
            task_success_reasoning:         scored(beforeEval) ? beforeEval.task_success_reasoning : null,
            output_quality_reasoning:       scored(beforeEval) ? beforeEval.output_quality_reasoning : null,
            refinement_triggered: refinementTriggered,
            // Post-refinement (V2) quality — null unless a V2 was produced and
            // successfully re-evaluated:
            refined_intent_fidelity: scored(afterEval) ? afterEval.faithfulness_score : null,
            refined_technique_used:  scored(afterEval) ? afterEval.context_relevancy_score : null,
            refined_overall_quality: scored(afterEval) ? afterEval.overall_score : null,
            refined_constraint_adherence: scored(afterEval) ? afterEval.constraint_adherence_score : null,
            refined_task_success:         scored(afterEval) ? afterEval.task_success_score : null,
            refined_output_quality:       scored(afterEval) ? afterEval.output_quality_score : null,
            refined_composite_score:      scored(afterEval) ? afterEval.composite_score : null,
            rag_sources_count: ragChunks.length,
          };
          // One retry: the remaining failures were transient network errors.
          for (let attempt = 1; attempt <= 2; attempt++) {
            try {
              const { error: dbErr } = await supabase.from("prompt_metrics").insert(row);
              if (!dbErr) return;
              console.error(`Supabase log error (attempt ${attempt}):`, dbErr.message);
            } catch (err) {
              console.warn(`Metrics logging failed (attempt ${attempt}, non-fatal):`, err.message, err.cause?.code ?? "");
            }
          }
        })());
      } catch (err) {
        // Final safety net — anything that escaped the per-stage handlers
        // (e.g. an unexpected throw in the metrics block, a cache/RAG path
        // that stopped swallowing errors, a programming bug). We still keep
        // the raw `err.message` out of the user payload — only `stage` +
        // `code` travel to the client. Full error goes to Vercel logs.
        console.error("[generate] unknown", err);
        send({
          type: "error",
          stage: "unknown",
          code: "UNEXPECTED",
          error: "Something went wrong while generating your prompt. Please try again.",
        });
        controller.close();
      }
     } finally {
      releaseBackground(Promise.allSettled(backgroundTasks));
     }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
