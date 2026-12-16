import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldCacheResult } from "../cachePolicy.mjs";

const embedding = [0.1, 0.2];
const payload = (evaluationResult) => ({
  status: "optimized",
  optimizedPrompt: "<thinking>t</thinking>\n### PROMPT START\nYou are…\n### PROMPT END",
  finalPrompt: "You are…",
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
    payload: { ...ok, optimizedPrompt: "I need more information." },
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
    optimizedPrompt: "### PROMPT START\nI need a bit more information:\n1. Who is it for?\n2. What tone?\n### PROMPT END",
  }, { looksLikeClarification }), false);
});

test("cache lookup skips a stale near-duplicate and serves the good entry next to it", async () => {
  const { selectCachedPayload, isServableCachedResult } = await import("../cachePolicy.mjs");
  const now = 1_000_000;
  // Similarity is read from the stored vector's first component.
  const similarity = (_q, e) => e[0];
  const entry = (sim, payloadOverrides, extra = {}) => JSON.stringify({
    embedding: [sim], targetModel: "ChatGPT", expiresAt: now + 1000, ...extra,
    payload: { ...payload({ evaluation_failed: false }), ...payloadOverrides },
  });
  const stale = entry(0.9999, { evaluationResult: { evaluation_failed: true, reason: "judge_error" } });
  const good = entry(0.9998, { marker: "good" });
  const opts = { embedding: [1], targetModel: "ChatGPT", now, threshold: 0.82, similarity };

  // Old behaviour (rank first, reject after) would land on the stale entry.
  assert.equal(selectCachedPayload([stale, good], opts).evaluationResult.evaluation_failed, true);

  const hit = selectCachedPayload([stale, good], { ...opts, isServable: (p) => isServableCachedResult(p) });
  assert.equal(hit.marker, "good");
  assert.equal(hit.cacheHit, true);
  assert.equal(hit.cacheSimilarity, 0.9998);

  // Only stale entries: a clean miss.
  assert.equal(selectCachedPayload([stale], { ...opts, isServable: (p) => isServableCachedResult(p) }), null);

  // Expired, other-model, below-threshold and malformed entries are still ignored.
  const ignored = [
    entry(0.99, {}, { expiresAt: now - 1 }),
    entry(0.99, {}, { targetModel: "Claude" }),
    entry(0.5, {}),
    "{not json",
  ];
  assert.equal(selectCachedPayload(ignored, opts), null);
});
