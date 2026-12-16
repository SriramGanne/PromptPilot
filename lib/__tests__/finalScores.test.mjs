import { test } from "node:test";
import assert from "node:assert/strict";
import { composeFinalScores, rescoreTimeoutMs } from "../finalScores.mjs";

const draft = { evaluation_failed: false, overall_score: 60, evaluator_insight: "Missing an output format." };
const refined = { evaluation_failed: false, overall_score: 84, evaluator_insight: "Clear and complete." };

test("without a successful refinement the draft scores are the final scores", () => {
  assert.deepEqual(composeFinalScores({ draftEvaluation: draft, refinedEvaluation: null, refinementSuccessful: false }), {
    evaluationResult: draft, draftEvaluationResult: null, scoresFor: "final",
  });
});

test("a re-scored refinement returns the refined prompt's scores and keeps the draft review", () => {
  const res = composeFinalScores({ draftEvaluation: draft, refinedEvaluation: refined, refinementSuccessful: true });
  assert.equal(res.evaluationResult, refined);
  assert.equal(res.draftEvaluationResult, draft);
  assert.equal(res.scoresFor, "final");
});

test("if the refined prompt can't be scored, draft scores are returned and labelled as draft", () => {
  for (const refinedEvaluation of [null, { evaluation_failed: true, reason: "judge_error" }]) {
    const res = composeFinalScores({ draftEvaluation: draft, refinedEvaluation, refinementSuccessful: true });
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
