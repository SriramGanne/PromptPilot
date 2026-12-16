export function deriveReviewStatus(result) {
  const empty = { state: null, text: "", insight: "" };
  if (!result || typeof result !== "object") return empty;

  if (result.streaming === true && result.draft === true) {
    return { state: "running", text: "Draft ready · Quality review in progress", insight: "" };
  }

  const evaluationFailed = result.evaluationResult?.evaluation_failed;
  // A revision was made, re-scored, and came out worse, so the draft is shown.
  if (result.refinementReverted === true) {
    return {
      state: "kept",
      text: "Reviewed · A revision scored lower, so the original draft is shown",
      insight: "",
    };
  }
  if (evaluationFailed === true ||
      (result.refinementTriggered === true && result.refinementSuccessful === false)) {
    return { state: "failed", text: "Review couldn't complete · Initial prompt shown", insight: "" };
  }

  if (result.refinementSuccessful === true) {
    return {
      state: "revised",
      text: "Updated after quality review",
      // "Why it was updated" is the draft review's insight. evaluationResult
      // holds the refined prompt's scores once it has been re-scored.
      insight: (() => {
        const review = result.draftEvaluationResult ?? result.evaluationResult;
        return typeof review?.evaluator_insight === "string" ? review.evaluator_insight.trim() : "";
      })(),
    };
  }

  if (evaluationFailed === false && result.refinementTriggered === false) {
    return { state: "passed", text: "Reviewed · No changes needed", insight: "" };
  }

  return empty;
}

export function isCopyStale(copiedText, finalPrompt) {
  return typeof copiedText === "string" && copiedText.length > 0 &&
    typeof finalPrompt === "string" && finalPrompt.length > 0 &&
    copiedText !== finalPrompt;
}
