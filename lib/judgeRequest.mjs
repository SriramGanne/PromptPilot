// Judge request helpers. Dependency-free so the unit tests can exercise the
// parameter fallback without an OpenAI client or API key.

// Params the judge sends that some OpenAI models reject. Each is dropped on a
// 400 that names it, so a model swap (e.g. gpt-5-mini -> gpt-6.1-terra) can't
// silently turn every evaluation into judge_error again.
const OPTIONAL_PARAMS = ["reasoning_effort", "response_format"];

export function buildJudgeParams({ model, system, user, maxCompletionTokens, reasoningEffort }) {
  const params = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: { type: "json_object" },
    max_completion_tokens: maxCompletionTokens,
  };
  if (reasoningEffort) params.reasoning_effort = reasoningEffort;
  return params;
}

/** Name of the optional param a 400 error rejected, or null. */
export function rejectedOptionalParam(err, params) {
  if (err?.status !== 400) return null;
  const param = typeof err.param === "string" ? err.param : "";
  const text = `${param} ${err.code ?? ""} ${err.message ?? ""}`;
  return OPTIONAL_PARAMS.find((name) => name in params && text.includes(name)) ?? null;
}

/** Short, loggable description of an OpenAI SDK error. */
export function describeJudgeError(err) {
  return {
    status: err?.status ?? null,
    code: err?.code ?? null,
    type: err?.type ?? null,
    param: err?.param ?? null,
    message: err?.message ?? String(err),
  };
}

/**
 * Call the judge, retrying without each optional param the model rejects.
 * Throws the last error when no fallback applies.
 */
export async function createJudgeCompletion(client, params, options) {
  let current = params;
  for (;;) {
    try {
      return await client.chat.completions.create(current, options);
    } catch (err) {
      const dropped = rejectedOptionalParam(err, current);
      if (!dropped) throw err;
      console.warn(`[judge] model rejected "${dropped}"; retrying without it.`, describeJudgeError(err));
      current = { ...current };
      delete current[dropped];
    }
  }
}
