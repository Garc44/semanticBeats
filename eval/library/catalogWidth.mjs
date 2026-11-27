// Usage: node --import ./eval/node-hooks/register.mjs eval/library/catalogWidth.mjs [results.jsonl]
// Diagnosis of the catalog width (top-k of the ranking, k = 8 in S3–S5). No model calls: works on the
// intents and picks recorded in a finished run and recomputes the catalogs with the frozen code.
//   1. ceiling per width: best ID-derived F1 any drums × bass × melody combination from the top-k
//      catalogs reaches, mean over runs with an expectation (k = all equals eval/library/ceiling.mjs)
//   2. catalog size in the prompt per width (characters of the JSON block the model sees)
//   3. rank of the picked pattern inside the catalog the model actually saw (k = 8)
// Writes <results>.catalog-width.json next to the input and prints a short summary.
import { readFileSync, writeFileSync } from 'node:fs';
import { rankPatternsByIntent } from '../../src/promptEngine.js';
import { soundLibrary } from '../../src/library/soundLibrary.js';
import { loadCorpus } from '../corpus/corpus.js';
import { retrieveGraph, rankWithGraph } from '../graph/graphRag.js';
import { tagsForPatternIds } from '../vocabulary.js';
import { prf1, mean, median } from '../metrics.js';
import { TRACK_PILLARS } from '../stages/common.js';

const input = process.argv[2] ?? 'eval/results/full-lib2-2026-11-18.jsonl';
const WIDTHS = [1, 3, 5, 8, 12, 16, 24, Infinity];
const SHOWN = 8; // width used in the run
const STAGES = ['S3', 'S4', 'S5'];

const promptText = new Map(loadCorpus().prompts.map(p => [p.id, p.text]));
const runs = readFileSync(input, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  .filter(r => STAGES.includes(r.stage) && r.intent);

// Full ranking per pillar as the stage computes it (S5: graph rerank over the whole pillar).
function rankings(run) {
  const prompt = promptText.get(run.promptId);
  const retrieval = run.stage === 'S5' ? retrieveGraph(prompt, run.intent) : null;
  return TRACK_PILLARS.map(pillar => retrieval
    ? rankWithGraph(pillar, retrieval, run.intent, Infinity)
    : rankPatternsByIntent(pillar, run.intent).map(r => r.pattern));
}

const tagCache = new Map();
const tagsOf = id => {
  if (!tagCache.has(id)) tagCache.set(id, tagsForPatternIds([id]));
  return tagCache.get(id);
};

// Best F1 over all combinations; memoised on (expected, catalog ids) since many runs share both.
const ceilingCache = new Map();
function ceiling(expected, catalogs) {
  const key = expected.join(',') + '|' + catalogs.map(c => c.map(p => p.id).join(',')).join('|');
  if (ceilingCache.has(key)) return ceilingCache.get(key);
  let best = 0;
  const walk = (i, acc) => {
    if (i === catalogs.length) { best = Math.max(best, prf1(expected, acc).f1); return; }
    for (const p of catalogs[i]) walk(i + 1, acc.concat(tagsOf(p.id)));
  };
  walk(0, []);
  ceilingCache.set(key, best);
  return best;
}

const catalogChars = list =>
  JSON.stringify(list.map(p => ({ id: p.id, name: p.name, tags: p.tags })), null, 2).length;

// Same aggregation as eval/analysis.js (median over prompts of the per-prompt mean) next to the run mean.
function agg(rs, value) {
  const byPrompt = {};
  rs.forEach(r => (byPrompt[r.promptId] ??= []).push(value(r)));
  return { meanRuns: mean(rs.map(value)), medianPrompts: median(Object.values(byPrompt).map(mean)) };
}

const width = k => (k === Infinity ? 'all' : String(k));
const report = { input, widthInRun: SHOWN, pillarSizes: {}, stages: {} };
for (const p of TRACK_PILLARS) report.pillarSizes[p] = soundLibrary[p].length;

for (const stage of STAGES) {
  const rs = runs.filter(r => r.stage === stage);
  const withExp = rs.filter(r => r.expected?.length);
  const ranked = new Map(rs.map(r => [r, rankings(r)]));

  const perWidth = {};
  for (const k of WIDTHS) {
    perWidth[width(k)] = {
      ceilingF1: agg(withExp, r => ceiling(r.expected, ranked.get(r).map(list => list.slice(0, k)))),
      catalogCharsPerPillar: mean(rs.flatMap(r => ranked.get(r).map(list => catalogChars(list.slice(0, k))))),
    };
  }

  // Rank of each pick in the catalog shown (1-based); 'tiedWithTop' = pick scores as high as rank 1.
  const ranks = [];
  let tiedWithTop = 0;
  let picks = 0;
  rs.forEach(r => {
    const lists = ranked.get(r);
    (r.plans ?? []).forEach(({ pillar, plan }) => {
      if (!plan?.selectedId) return;
      const list = lists[TRACK_PILLARS.indexOf(pillar)];
      const pos = list.slice(0, SHOWN).findIndex(p => p.id === plan.selectedId);
      if (pos < 0) return;
      picks++;
      ranks.push(pos + 1);
      const scoreOf = id => (stage === 'S5' ? null : rankPatternsByIntent(pillar, r.intent).find(x => x.pattern.id === id).score);
      if (pos === 0 || (stage !== 'S5' && scoreOf(plan.selectedId) === scoreOf(list[0].id))) tiedWithTop++;
    });
  });
  const histogram = {};
  for (let i = 1; i <= SHOWN; i++) histogram[i] = ranks.filter(x => x === i).length;

  report.stages[stage] = {
    runs: rs.length,
    runsWithExpectation: withExp.length,
    achievedF1: agg(withExp, r => prf1(r.expected, tagsForPatternIds(r.selectedIds ?? [])).f1),
    perWidth,
    picks,
    rankHistogram: histogram,
    shareRank1: picks ? histogram[1] / picks : NaN,
    shareTiedWithTop: stage === 'S5' ? null : (picks ? tiedWithTop / picks : NaN),
  };
}

const out = input.replace(/\.jsonl$/, '.catalog-width.json');
writeFileSync(out, JSON.stringify(report, null, 2) + '\n');

const f = x => (x == null || Number.isNaN(x) ? '–' : x.toFixed(3));
console.log(`input: ${input}`);
console.log(`pillar sizes: ${TRACK_PILLARS.map(p => `${p} ${report.pillarSizes[p]}`).join(', ')}`);
for (const [stage, s] of Object.entries(report.stages)) {
  console.log(`\n${stage}: runs ${s.runs}, with expectation ${s.runsWithExpectation}, achieved F1 ${f(s.achievedF1.meanRuns)} (median prompts ${f(s.achievedF1.medianPrompts)})`);
  console.log('  width  ceiling F1 (mean runs / median prompts)  catalog chars/pillar');
  for (const [k, v] of Object.entries(s.perWidth)) {
    console.log(`  ${k.padEnd(5)}  ${f(v.ceilingF1.meanRuns).padStart(10)} / ${f(v.ceilingF1.medianPrompts)}  ${Math.round(v.catalogCharsPerPillar).toString().padStart(8)}`);
  }
  console.log(`  rank of pick (of ${SHOWN}): ${Object.entries(s.rankHistogram).map(([k, v]) => `${k}:${v}`).join(' ')}`);
  console.log(`  share rank 1: ${f(s.shareRank1)}, share tied with rank 1: ${f(s.shareTiedWithTop)}`);
}
console.log(`\nwritten: ${out}`);
