// Decides whether a finished result may be written to the 24h semantic cache.
// Dependency-free so the rule is unit-tested apart from the route.

/**
 * Cache only complete, reviewed results. A judge failure (e.g. the judge model
 * being retired) would otherwise be served from cache for 24h after the judge
 * is fixed, so those results are never stored.
 */
export function shouldCacheResult({ queryEmbedding, hasSuppliedSource, payload }) {
  if (!queryEmbedding || hasSuppliedSource) return false;
  if (!payload || payload.status !== "optimized") return false;
  if (typeof payload.finalPrompt !== "string" || !payload.finalPrompt.includes("### PROMPT START")) return false;
  const evaluation = payload.evaluationResult;
  if (!evaluation || evaluation.evaluation_failed !== false) return false;
  return true;
}

/**
 * Whether a cache hit may be served. Entries written before the judge fix
 * (evaluation_failed) or holding clarification questions instead of a prompt
 * are skipped, so they fall through to a fresh synthesis.
 */
export function isServableCachedResult(cached, { looksLikeClarification } = {}) {
  if (!cached || typeof cached !== "object") return false;
  if (cached.evaluationResult?.evaluation_failed !== false) return false;
  const prompt = typeof cached.finalPrompt === "string" ? cached.finalPrompt : cached.optimizedPrompt;
  if (typeof prompt !== "string" || !prompt.includes("### PROMPT START")) return false;
  if (looksLikeClarification?.(prompt)) return false;
  return true;
}
