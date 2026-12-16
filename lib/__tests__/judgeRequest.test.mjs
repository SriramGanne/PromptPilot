import { test } from "node:test";
import assert from "node:assert/strict";
import { buildJudgeParams, createJudgeCompletion, describeJudgeError, rejectedOptionalParam } from "../judgeRequest.mjs";

const base = () => buildJudgeParams({
  model: "gpt-6.1-terra", system: "S", user: "U", maxCompletionTokens: 2000, reasoningEffort: "low",
});

function apiError(status, fields) {
  return Object.assign(new Error(fields.message ?? `${status} error`), { status, ...fields });
}

function fakeClient(outcomes) {
  const seen = [];
  return {
    seen,
    chat: { completions: { create: async (params) => {
      seen.push(params);
      const next = outcomes[seen.length - 1];
      if (next instanceof Error) throw next;
      return next;
    } } },
  };
}

const quiet = () => { const w = console.warn; console.warn = () => {}; return () => { console.warn = w; }; };

test("judge params use JSON mode, max_completion_tokens and low effort", () => {
  const p = base();
  assert.equal(p.model, "gpt-6.1-terra");
  assert.deepEqual(p.response_format, { type: "json_object" });
  assert.equal(p.max_completion_tokens, 2000);
  assert.equal(p.reasoning_effort, "low");
  assert.ok(!("max_tokens" in p) && !("temperature" in p));
});

test("a rejected reasoning_effort is dropped and the call retried", async () => {
  const restore = quiet();
  const client = fakeClient([
    apiError(400, { code: "unsupported_parameter", param: "reasoning_effort", message: "Unsupported parameter: 'reasoning_effort'" }),
    { choices: [{ message: { content: "{}" } }] },
  ]);
  try {
    const res = await createJudgeCompletion(client, base(), {});
    assert.equal(res.choices[0].message.content, "{}");
  } finally { restore(); }
  assert.equal(client.seen.length, 2);
  assert.ok(!("reasoning_effort" in client.seen[1]));
  assert.deepEqual(client.seen[1].response_format, { type: "json_object" });
});

test("a deprecated model is not retried and the error surfaces", async () => {
  const err = apiError(404, { code: "model_not_found", message: "The model `gpt-5-mini` has been deprecated" });
  const client = fakeClient([err]);
  await assert.rejects(createJudgeCompletion(client, base(), {}), /deprecated/);
  assert.equal(client.seen.length, 1);
  assert.equal(rejectedOptionalParam(err, base()), null);
  assert.deepEqual(describeJudgeError(err), {
    status: 404, code: "model_not_found", type: null, param: null,
    message: "The model `gpt-5-mini` has been deprecated",
  });
});
