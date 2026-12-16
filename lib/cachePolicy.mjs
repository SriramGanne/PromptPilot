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
  // optimizedPrompt is the full structured output; finalPrompt is only the
  // prompt text (no markers) since the extra blocks were stripped from it.
  if (typeof payload.optimizedPrompt !== "string" || !payload.optimizedPrompt.includes("### PROMPT START")) return false;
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
  // Old entries carried the structured output in both fields; new ones only
  // in optimizedPrompt.
  const prompt = typeof cached.optimizedPrompt === "string" ? cached.optimizedPrompt : cached.finalPrompt;
  if (typeof prompt !== "string" || !prompt.includes("### PROMPT START")) return false;
  if (looksLikeClarification?.(prompt)) return false;
  return true;
}

/**
 * Pick the most similar servable payload from raw Redis hash values.
 * Unservable entries are skipped *before* ranking: picking the best match
 * first and rejecting it afterwards turned every stale near-duplicate (for
 * example an old judge_error result for the same intent) into a cache miss
 * and a full paid run, even when a good entry sat right next to it.
 */
export function selectCachedPayload(rawEntries, { embedding, targetModel, now, threshold, similarity, isServable = () => true }) {
  let bestSimilarity = 0;
  let bestPayload = null;
  for (const raw of rawEntries) {
    let entry;
    try {
      entry = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      continue;
    }
    if (!entry || entry.expiresAt < now) continue;
    if (entry.targetModel !== targetModel) continue;
    if (!Array.isArray(entry.embedding)) continue;

    const score = similarity(embedding, entry.embedding);
    if (score < threshold || score <= bestSimilarity) continue;
    if (!isServable(entry.payload)) continue;
    bestSimilarity = score;
    bestPayload = { ...entry.payload, cacheHit: true, cacheSimilarity: score };
  }
  return bestPayload;
}
