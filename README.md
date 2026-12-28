# PromptPilot 🚀
**Bridging the Gap Between Raw Intent and Production-Ready Prompts.**

PromptPilot is AI middleware that turns a rough request into a structured prompt for ChatGPT, Claude, Gemini or Grok. It asks clarifying questions when the request is vague, grounds the draft in prompt-engineering research, and has a separate LLM judge check the quality before the final version is returned. It is designed for non-technical professionals.

**[Try the live app](https://promptbuddy-two.vercel.app)** · Built solo by [Sriram Ganne](https://www.linkedin.com/in/sriramganne), a product manager, with Claude and Codex · Tested with 50+ early users

---

## 🎯 The Problem
Most professional users struggle with **Instruction Drift** and **Prompt Ambiguity**. While frontier models are powerful, they require specific structural markers (XML, CoT, Delimiters) to perform consistently. PromptPilot acts as the "Navigator," translating simple language into the technical "handshake" LLMs require.

## ✨ Key Product Features
* **Agentic Interviewer:** Uses a "Gap Analysis" logic to identify missing variables (Context, Persona, Format) and asks targeted follow-up questions before generating.
* **Knowledge Vault (RAG):** A curated, versioned collection spanning foundational and current prompt-engineering research — from *Chain-of-Thought* (2022) through automatic prompt optimization (*MIPRO*, *TextGrad*, *GEPA*). Records carry lifecycle state, so superseded or model-dependent techniques are archived with their provenance rather than deleted, and never reach retrieval.
* **Asymmetric Reasoning:** Powered by **GLM-5.3-Flash**, a 320B-parameter Mixture-of-Experts model (18B active) delivering high-density logic at low latency.
* **Review details:** Shows the model's reasoning trace, quality scores, and papers it cites for the final prompt. If the quality review can't run, the panel says "Quality review unavailable" instead of showing empty scores.
* **Model-Aware Optimization:** Tailors output structure specifically for the target model (ChatGPT, Claude, Gemini, or Grok).
* **Draft-First Delivery:** The optimized prompt appears as soon as it is drafted — readable and copyable while the quality check runs in the background. A stage stepper shows which step is active and how long it has taken.

---

## 🧭 Product Decisions
The AI choices here were made as product trade-offs: what the user gets, what it costs, and what happens when the model is wrong.

| Decision | Why |
| --- | --- |
| **RAG instead of fine-tuning** | New research can be added, or an outdated technique retired, without retraining a model. |
| **Ask before generating** | When a request is too vague, up to three short questions cost less than a wrong answer. Users can always skip them. |
| **A separate judge model** | The model that writes the prompt does not grade it. |
| **Keep the better version** | A revision that scores lower than the draft is thrown away, and the UI says so. |
| **Show the draft first** | The user can read and copy the draft while the quality check runs. |
| **Semantic caching** | A similar request within 24 hours is answered from the cache in about 3 seconds, without a full paid run. |
| **Be honest about limits** | If the quality review fails, the UI says it is unavailable instead of showing made-up scores. |

---

## 🏗️ Technical Architecture


### The Intelligence Stack
* **Core Logic:** `zai-org/GLM-5.3-Flash` (MoE, 320B total / 18B active parameters, optimized for latency-to-logic efficiency).
* **Vector Database:** `Supabase (pgvector)` storing 1024-dimension embeddings.
* **Embedding Model:** OpenAI `text-embedding-3-small` at 1024 dimensions (shared by ingest, curation, and query-time retrieval via `lib/embeddings.mjs`).
* **Semantic Cache:** `Upstash Redis` — cosine-matched on the raw-intent embedding, so paraphrases of a previous request return instantly. Results are cached for 24 hours, and only when the judge review completed. Requests with pasted source material are never cached. On lookup, entries that hold a failed review or clarifying questions instead of a prompt are skipped, so the next best match is served.
* **Evaluator:** OpenAI `gpt-6.1-terra` (override with `JUDGE_MODEL`) as LLM-as-a-judge, on a separate client from the optimizer so the grader never shares weights with the model it grades. The request uses JSON mode and `reasoning_effort: "low"`. If a model rejects either parameter, the judge drops it and retries once (`lib/judgeRequest.mjs`).
* **Rate Limiting:** `Upstash Ratelimit` — 10 requests/minute and 60/day per IP.

### Evaluator-Optimizer Design Pattern
PromptPilot doesn't just "guess." It follows a closed-loop system:
1.  **Retrieval:** A HyDE-style rewrite supplies the semantic signal. Hybrid retrieval combines cosine similarity with BM25F lexical evidence from the original user intent across the active vault, then supplies qualifying whole records in relevance order within an 8,000-character research-context budget.
2.  **Gap Analysis:** Scores the intent's clarity and, when it is too vague, asks up to three targeted follow-up questions instead of guessing. Once the user answers or clicks "Skip & Generate", the request carries `skipClarification: true` and synthesis is told clarification is complete: it never asks questions and fills gaps with `[PLACEHOLDER — default: ...]`.
3.  **Synthesis:** GLM-5.3-Flash generates the "Improved Prompt" (V1), which is shown to the user as a draft. Before that, the output is checked: marker variants are normalised to `### PROMPT START` / `### PROMPT END`, and if the marker is missing or the model wrote questions instead of a prompt, it gets one repair call (`lib/synthesisOutput.mjs`). Only if the repair also fails does the request return `MALFORMED_OUTPUT`.
4.  **Audit:** The judge grades only the prompt text between the markers, not PromptPilot's `<thinking>`, `<context_grounding>` or `<eval_prediction>` notes. It grades V1 on five 0–10 metrics (intent fidelity, technique use, constraint adherence, task success, output quality) plus a 0–100 composite. If the judge call fails, the draft is still returned, refinement is skipped, and the result is not cached.
5.  **Refinement:** If any gated metric falls below its threshold, a single refinement pass produces V2. Any failure falls back to V1 — refinement never fails the request. V2 is then scored again, so the dashboard shows scores for the prompt the user actually gets. If V2 scores lower than V1 (composite, or overall when there is no composite), V1 is returned instead and the UI says the revision scored lower (`refinementReverted: true`). If there isn't enough time left in the 60s function limit, the draft scores are shown and labelled as such. The refinement model sees the draft's citations and keeps the ones still reflected in V2.

---

## 📈 Performance
Measured against the deployed Vercel app. Together AI's serverless throughput varies
run to run, so these are ranges rather than guarantees.

| Path | Latency |
| --- | --- |
| Clarifying questions returned | ~1.5s |
| Draft prompt visible | ~10–20s |
| Final prompt (after judge + optional refinement) | ~20–30s |
| Semantic cache hit | ~3s |

* **Context Grounding:** The research list shows only papers the model explicitly cites for
  the final prompt. Citation IDs are checked against supplied records, but model citations
  cannot prove which papers influenced internal reasoning. If none are cited, the UI says so.
* **Reasoning depth:** All model calls run at `reasoning_effort: "low"`. The synthesis prompt
  already asks for an explicit `<thinking>` section, so the default depth duplicated that work
  for ~4–6x the latency with no measured quality gain.

---

## 🛠️ Getting Started

### Prerequisites
* Node.js 20.6.0+
* Together AI API Key (reasoning model)
* OpenAI API Key (embeddings + LLM-as-a-judge evaluation)
* Supabase Project (with `pgvector` enabled — schema in `lib/supabase.js`)
* Upstash Redis (for semantic caching)

### Installation
1.  **Clone the Repo:**
    ```bash
    git clone https://github.com/SriramGanne/PromptPilot.git
    cd PromptPilot
    ```
2.  **Environment Setup:**
    Create a `.env.local` file:
    ```env
    TOGETHER_API_KEY=your_key
    OPENAI_API_KEY=your_key
    SUPABASE_URL=your_url
    SUPABASE_SERVICE_ROLE_KEY=your_key
    UPSTASH_REDIS_REST_URL=your_url
    UPSTASH_REDIS_REST_TOKEN=your_token
    # Optional. Defaults to gpt-6.1-terra.
    JUDGE_MODEL=gpt-6.1-terra
    ```
3.  **Connect the reviewed Vault:**
    Use the existing PromptPilot database with the lifecycle migrations in
    `db/migrations/`. Follow [Vault maintenance](docs/vault-maintenance.md) for
    reviewed updates. The current curation manifests target existing UUIDs;
    they are not an empty-database bootstrap. Legacy seed ingestion is disabled
    to prevent old citations and retired records from being restored.
4.  **Launch:**
    ```bash
    npm run dev
    ```

### Maintenance
* **Changing the embedding model.** `EMBEDDING_MODEL` and `EMBEDDING_DIM` live in
  `lib/models.mjs` and every embedding call goes through `lib/embeddings.mjs`. Vectors from
  different models are not comparable, so after changing either value, re-embed the vault in
  place and update the pgvector column if the dimension changed:
    ```bash
    node --env-file=.env.local scripts/reembed_research.mjs
    ```
  The cosine thresholds are calibrated per model — see the notes on `RAG_MATCH_THRESHOLD`
  (`app/api/orchestrate/route.js`), `SIMILARITY_THRESHOLD` (`lib/semanticCache.js`) and
  `DEFAULT_SIM_THRESHOLD` (`lib/researchCurator.mjs`) before swapping models.
* **Changing the reasoning model.** `REASONING_MODEL` in `lib/models.mjs` is the single source
  for gap analysis, synthesis, and refinement. The synthesis system prompt lives in
  `lib/synthesisPrompt.mjs`.
* **Changing the judge model.** Set `JUDGE_MODEL` in the environment (default in
  `lib/eval-config.js`) and redeploy. Judge failures are logged as
  `[judge] evaluation error ... (model <name>, status <code>, code <code>)` in the Vercel
  function logs. Results with a failed review are never written to the cache, but entries from
  before a fix can still be in Redis: flush the Upstash cache after deploying, or bump the
  version suffix of `CACHE_HASH_KEY` in `lib/semanticCache.js`.
* **API response fields.** `finalPrompt` is the clean prompt (what Copy puts on the clipboard).
  `optimizedPrompt` is the full structured output, including the reasoning blocks, for the
  Review details panel. `evaluationResult` scores the prompt shown; `scoresFor` is `"draft"`
  when a refined prompt couldn't be re-scored.
* **Testing:** `npm test` runs evaluation, curation, maintenance and hybrid-retrieval
  regressions, plus the synthesis output checks, judge fallback and cache rules. `npm run build` checks the production build. Read-only live retrieval
  probes and the safe curation workflow are documented in [Vault maintenance](docs/vault-maintenance.md).

---

## 🗺️ Roadmap
* **[ ] Multilingual Support:** Requested by early users.
* **[ ] File-to-Prompt:** Start from a document instead of typed intent. Requested by early users.
* **[ ] Multimodal Intent:** Support for image-to-prompt (Visual Prompt Engineering).
* **[ ] Team Workspaces:** Collaborative Knowledge Vaults for enterprise teams.
* **[ ] Live Eval Dashboard:** Public-facing metrics from the LLM-as-a-judge reviews.

## 📄 License
Distributed under the MIT License.

---
**Developed by [Sriram Ganne](https://www.linkedin.com/in/sriramganne)**
