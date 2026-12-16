import { test } from "node:test";
import assert from "node:assert/strict";
import { composeFinalScores, headlineScore, rescoreTimeoutMs } from "../finalScores.mjs";

const draft = { evaluation_failed: false, composite_score: 70, overall_score: 74, evaluator_insight: "Missing an output format." };
const better = { evaluation_failed: false, composite_score: 84, overall_score: 86, evaluator_insight: "Clear and complete." };
const worse = { evaluation_failed: false, composite_score: 40, overall_score: 38, evaluator_insight: "Self-contradicting word count." };

test("without a successful refinement the draft ships with its scores", () => {
  assert.deepEqual(composeFinalScores({ draftEvaluation: draft, refinedEvaluation: null, refinementSuccessful: false }), {
    keepRefined: false, refinementReverted: false,
    evaluationResult: draft, draftEvaluationResult: null, refinedEvaluationResult: null, scoresFor: "final",
  });
});

test("a refinement that scores higher ships with its own scores", () => {
  const res = composeFinalScores({ draftEvaluation: draft, refinedEvaluation: better, refinementSuccessful: true });
  assert.equal(res.keepRefined, true);
  assert.equal(res.refinementReverted, false);
  assert.equal(res.evaluationResult, better);
  assert.equal(res.draftEvaluationResult, draft);
  assert.equal(res.scoresFor, "final");
});

test("a refinement that scores LOWER is dropped and the draft ships with its scores", () => {
  const res = composeFinalScores({ draftEvaluation: draft, refinedEvaluation: worse, refinementSuccessful: true });
  assert.equal(res.keepRefined, false);
  assert.equal(res.refinementReverted, true);
  assert.equal(res.evaluationResult, draft);
  assert.equal(res.refinedEvaluationResult, worse);
  assert.equal(res.scoresFor, "final");
});

test("an equal score keeps the refinement (it addressed the feedback)", () => {
  const same = { ...better, composite_score: 70 };
  assert.equal(composeFinalScores({ draftEvaluation: draft, refinedEvaluation: same, refinementSuccessful: true }).keepRefined, true);
});

test("comparison falls back to the overall score when a composite is missing", () => {
  const d = { evaluation_failed: false, composite_score: null, overall_score: 80 };
  const r = { evaluation_failed: false, composite_score: null, overall_score: 72 };
  assert.equal(headlineScore(d), 80);
  assert.equal(composeFinalScores({ draftEvaluation: d, refinedEvaluation: r, refinementSuccessful: true }).refinementReverted, true);
});

test("if the refined prompt can't be scored it still ships, with draft scores labelled as draft", () => {
  for (const refinedEvaluation of [null, { evaluation_failed: true, reason: "judge_error" }]) {
    const res = composeFinalScores({ draftEvaluation: draft, refinedEvaluation, refinementSuccessful: true });
    assert.equal(res.keepRefined, true);
    assert.equal(res.refinementReverted, false);
    assert.equal(res.evaluationResult, draft);
    assert.equal(res.scoresFor, "draft");
  }
});

test("re-scoring only starts when it can finish inside the function's 60s limit", () => {
  assert.equal(rescoreTimeoutMs(10000), 30000);
  assert.equal(rescoreTimeoutMs(40000), 15000);
  assert.equal(rescoreTimeoutMs(48000), null);
  assert.equal(rescoreTimeoutMs(70000), null);
  assert.equal(rescoreTimeoutMs(NaN), null);
});
