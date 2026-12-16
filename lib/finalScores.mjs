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

/**
 * evaluationResult always describes the prompt shown when possible:
 *   - no refinement (or it fell back to V1): the draft scores, which are final;
 *   - refined and re-scored: the refined scores;
 *   - refined but re-scoring failed or was skipped: the draft scores, flagged
 *     scoresFor "draft" so the UI can say so.
 * draftEvaluationResult keeps the V1 review whenever a refinement replaced it,
 * since its insight explains why the prompt was changed.
 */
export function composeFinalScores({ draftEvaluation, refinedEvaluation, refinementSuccessful }) {
  if (!refinementSuccessful) {
    return { evaluationResult: draftEvaluation, draftEvaluationResult: null, scoresFor: "final" };
  }
  if (refinedEvaluation && refinedEvaluation.evaluation_failed === false) {
    return { evaluationResult: refinedEvaluation, draftEvaluationResult: draftEvaluation, scoresFor: "final" };
  }
  return { evaluationResult: draftEvaluation, draftEvaluationResult: draftEvaluation, scoresFor: "draft" };
}
