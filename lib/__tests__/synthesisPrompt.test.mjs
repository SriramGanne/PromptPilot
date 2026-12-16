import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSynthesisSystem, CLARIFICATION_COMPLETE } from "../synthesisPrompt.mjs";

const chunks = [{ title: "Chain-of-Thought", content: "Reason step by step.", similarity: 0.6 }];

test("skipClarification prompt has no CLARIFICATION_MODE text and forbids questions", () => {
  for (const model of ["ChatGPT", "Claude", "Gemini", "Grok"]) {
    const system = buildSynthesisSystem(model, chunks, { skipClarification: true });
    assert.ok(!system.includes("CLARIFICATION_MODE"), model);
    assert.ok(!/generate 2-3 focused questions/i.test(system), model);
    assert.ok(system.includes(CLARIFICATION_COMPLETE), model);
    assert.ok(system.includes("### PROMPT START") && system.includes("### PROMPT END"));
  }
});

test("without skipClarification the clarification step is still described", () => {
  const system = buildSynthesisSystem("ChatGPT", chunks);
  assert.ok(system.includes("CLARIFICATION_MODE"));
  assert.ok(!system.includes(CLARIFICATION_COMPLETE));
});

test("research context is still included", () => {
  const system = buildSynthesisSystem("Claude", chunks, { skipClarification: true });
  assert.ok(system.includes("[1] Chain-of-Thought (similarity: 0.60)"));
});
