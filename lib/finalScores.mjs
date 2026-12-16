// Which judge scores go with the prompt the user sees. Dependency-free for tests.

// The route's maxDuration is 60s. Re-scoring must finish with headroom left
// for building and sending the final payload.
const FUNCTION_DEADLINE_MS = 55000;
// A judge call takes ~7s; below this there is no point starting one.
const MIN_RESCORE_MS = 8000;
const MAX_RESCORE_MS = 30000;

/** Timeout for re-scoring the refined prompt, or null if there's no time left. */
export function rescoreTimeoutMs(elapsedMs) {
  const remaining = FUNCTION_DEADLINE_MS - elapsedMs;
  if (!Number.isFinite(remaining) || remaining < MIN_RESCORE_MS) return null;
  return Math.min(MAX_RESCORE_MS, remaining);
}

/** Headline score used to compare two reviews: the composite, else overall. */
export function headlineScore(evaluation) {
  if (!evaluation || evaluation.evaluation_failed !== false) return null;
  if (Number.isFinite(evaluation.composite_score)) return evaluation.composite_score;
  if (Number.isFinite(evaluation.overall_score)) return evaluation.overall_score;
  return null;
}

/**
 * Decide which prompt ships and which scores go with it.
 *
 *   - no refinement (or it fell back to V1): the draft, with its scores;
 *   - refined and re-scored at least as high as the draft: the refined
 *     prompt, with its scores;
 *   - refined but re-scored LOWER than the draft: the draft is kept
 *     (keepRefined false, refinementReverted true), with the draft scores.
 *     A refinement can follow the judge's advice into a worse prompt, e.g.
 *     resolving an ambiguity the wrong way;
 *   - refined but re-scoring failed or was skipped: nothing to compare, so the
 *     refined prompt ships with the draft scores, flagged scoresFor "draft".
 *
 * draftEvaluationResult keeps the V1 review whenever a refinement was
 * attempted and produced a prompt, since its insight explains the change.
 */
export function composeFinalScores({ draftEvaluation, refinedEvaluation, refinementSuccessful }) {
  if (!refinementSuccessful) {
    return {
      keepRefined: false, refinementReverted: false,
      evaluationResult: draftEvaluation, draftEvaluationResult: null, refinedEvaluationResult: null, scoresFor: "final",
    };
  }
  const draftScore = headlineScore(draftEvaluation);
  const refinedScore = headlineScore(refinedEvaluation);
  if (refinedScore === null) {
    return {
      keepRefined: true, refinementReverted: false,
      evaluationResult: draftEvaluation, draftEvaluationResult: draftEvaluation, refinedEvaluationResult: null, scoresFor: "draft",
    };
  }
  if (draftScore !== null && refinedScore < draftScore) {
    return {
      keepRefined: false, refinementReverted: true,
      evaluationResult: draftEvaluation, draftEvaluationResult: draftEvaluation, refinedEvaluationResult: refinedEvaluation, scoresFor: "final",
    };
  }
  return {
    keepRefined: true, refinementReverted: false,
    evaluationResult: refinedEvaluation, draftEvaluationResult: draftEvaluation, refinedEvaluationResult: refinedEvaluation, scoresFor: "final",
  };
}
