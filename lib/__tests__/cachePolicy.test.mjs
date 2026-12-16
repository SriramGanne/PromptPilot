import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldCacheResult } from "../cachePolicy.mjs";

const embedding = [0.1, 0.2];
const payload = (evaluationResult) => ({
  status: "optimized",
  finalPrompt: "### PROMPT START\nYou are…\n### PROMPT END",
  evaluationResult,
});

test("a judged result is cached", () => {
  assert.equal(shouldCacheResult({
    queryEmbedding: embedding, hasSuppliedSource: false,
    payload: payload({ evaluation_failed: false, overall_score: 82 }),
  }), true);
});

test("a judge failure is never cached", () => {
  for (const reason of ["judge_error", "invalid_response", "missing_api_key", "judge_disabled"]) {
    assert.equal(shouldCacheResult({
      queryEmbedding: embedding, hasSuppliedSource: false,
      payload: payload({ evaluation_failed: true, reason }),
    }), false, reason);
  }
  assert.equal(shouldCacheResult({ queryEmbedding: embedding, hasSuppliedSource: false, payload: payload(undefined) }), false);
});

test("no embedding, supplied source material, or a missing prompt block is not cached", () => {
  const ok = payload({ evaluation_failed: false });
  assert.equal(shouldCacheResult({ queryEmbedding: null, hasSuppliedSource: false, payload: ok }), false);
  assert.equal(shouldCacheResult({ queryEmbedding: embedding, hasSuppliedSource: true, payload: ok }), false);
  assert.equal(shouldCacheResult({
    queryEmbedding: embedding, hasSuppliedSource: false,
    payload: { ...ok, finalPrompt: "I need more information." },
  }), false);
});

test("stale cache entries with a failed judge or questions are not served", async () => {
  const { isServableCachedResult } = await import("../cachePolicy.mjs");
  const { looksLikeClarificationRequest, extractPromptBody } = await import("../synthesisOutput.mjs");
  const looksLikeClarification = (t) => looksLikeClarificationRequest(extractPromptBody(t));
  const good = payload({ evaluation_failed: false });
  assert.equal(isServableCachedResult(good, { looksLikeClarification }), true);
  assert.equal(isServableCachedResult(payload({ evaluation_failed: true, reason: "judge_error" }), { looksLikeClarification }), false);
  assert.equal(isServableCachedResult({
    ...good,
    finalPrompt: "### PROMPT START\nI need a bit more information:\n1. Who is it for?\n2. What tone?\n### PROMPT END",
  }, { looksLikeClarification }), false);
});
