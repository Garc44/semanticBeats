// Usage: node eval/scripts/s3allPerCallTokens.mjs   (needs a running Ollama with qwen2.5:7b)
// Context-window check for the S3all ablation. Run files only store the prompt tokens summed over the
// four calls of a run, but Ollama truncates per call at its context window (num_ctx, not set by the
// test bench). This repeats the S3all runs with the largest sums (same prompt, temperature, seed) and
// records prompt_eval_count per call plus the context window Ollama reports for the loaded model.
// Output: eval/results/ablation-s3all-2026-11-27.percall-tokens.json (read by eval/report/thesisReport.mjs).
import { readFileSync, writeFileSync } from 'node:fs';
import { S3all } from '../stages/ablations.js';
import { loadCorpus } from '../corpus/corpus.js';

const ABL = 'eval/results/ablation-s3all-2026-11-27.jsonl';
const OUT = 'eval/results/ablation-s3all-2026-11-27.percall-tokens.json';
const N = 3;
const OLLAMA = process.env.OLLAMA_URL ?? 'http://localhost:11434';

const rows = readFileSync(ABL, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const largest = [...rows].sort((a, b) => b.llm.promptTokens - a.llm.promptTokens).slice(0, N);
const text = new Map(loadCorpus().prompts.map(p => [p.id, p.text]));

// Observe every Ollama response without touching the measured code.
const perCall = [];
const fetch0 = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const res = await fetch0(...args);
  const body = await res.clone().json().catch(() => null);
  if (body && Number.isFinite(body.prompt_eval_count)) perCall.push(body.prompt_eval_count);
  return res;
};

const checked = [];
for (const r of largest) {
  perCall.length = 0;
  const out = await S3all.run(text.get(r.promptId), { temperature: r.temperature, seed: r.seed });
  checked.push({
    promptId: r.promptId, rep: r.rep, seed: r.seed,
    recordedPromptTokens: r.llm.promptTokens, rerunPromptTokens: out.llm.promptTokens,
    perCallPromptTokens: [...perCall], samePicksAsRecorded: JSON.stringify(out.selectedIds) === JSON.stringify(r.selectedIds),
  });
  console.log(checked.at(-1));
}

const ps = await (await fetch0(`${OLLAMA}/api/ps`)).json();
const loaded = ps.models?.find(m => m.name === rows[0].llm?.model) ?? ps.models?.[0];
const ver = await (await fetch0(`${OLLAMA}/api/version`)).json();
writeFileSync(OUT, JSON.stringify({
  checkedAt: new Date().toISOString(), source: ABL, ollamaVersion: ver.version,
  model: loaded?.name ?? null, contextLength: loaded?.context_length ?? null,
  maxPerCallPromptTokens: Math.max(...checked.flatMap(c => c.perCallPromptTokens)),
  checked,
}, null, 2) + '\n');
console.log(`written ${OUT}`);
