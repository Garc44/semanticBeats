// Usage: npm run eval:thesis -- --out <dir>
// Builds every number of the thesis results chapter from the frozen run files:
//   eval/results/thesis-report.json   all derived values (cited in the text)
//   <out>/*.tex                       table bodies (\input inside a table float) and code excerpts
// Iteration 1 = run 1 (all stages). Iteration 2 = run 2 (S2–S6) + S0/S1 from run 1, as in eval:analyze.
// Nothing here changes a measure: it reuses analysis.js / metrics.js and the config constants.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadRuns, perPrompt, foreignPrompts } from '../analysis.js';
import { prf1, median, mean, bootstrapCI, pairedDiffCI } from '../metrics.js';
import { BOOTSTRAP, THRESHOLDS } from '../config.js';
import { EVAL_VOCAB, tagsForPatternIds } from '../vocabulary.js';
import { soundLibrary } from '../../src/library/soundLibrary.js';
import { TECHNO_DRUMS } from '../../src/library/techno/drums.js';
import { TECHNO_BASS } from '../../src/library/techno/bass.js';
import { TECHNO_MELODY } from '../../src/library/techno/melody.js';
import { loadCorpus } from '../corpus/corpus.js';
import { selectionBaselines } from '../library/baselines.js';
import { rankPatternsByIntent } from '../../src/promptEngine.js';
import { retrieveGraph, rankWithGraph } from '../graph/graphRag.js';
import { TRACK_PILLARS } from '../stages/common.js';

const R = 'eval/results/';
const RUN1 = `${R}full-2026-11-08.jsonl`;
const RUN2 = `${R}full-lib2-2026-11-18.jsonl`;
const SUM1 = JSON.parse(readFileSync(`${R}full-2026-11-08.summary.json`, 'utf8'));
const SUM2 = JSON.parse(readFileSync(`${R}full-lib2-2026-11-18.summary.json`, 'utf8'));
const WIDTH = JSON.parse(readFileSync(`${R}full-lib2-2026-11-18.catalog-width.json`, 'utf8'));
const META2 = JSON.parse(readFileSync(`${RUN2}.meta.json`, 'utf8'));
const ABL = `${R}ablation-s3all-2026-11-27.jsonl`;
const META_ABL = JSON.parse(readFileSync(`${ABL}.meta.json`, 'utf8'));
// Per-call prompt tokens of the largest S3all runs (eval/scripts/s3allPerCallTokens.mjs, needs Ollama).
const PERCALL = (({ contextLength, maxPerCallPromptTokens, ollamaVersion, checkedAt, checked }) =>
  ({ contextLength, maxPerCallPromptTokens, ollamaVersion, checkedAt, runsChecked: checked.length }))(
  JSON.parse(readFileSync(`${R}ablation-s3all-2026-11-27.percall-tokens.json`, 'utf8')));

const outIdx = process.argv.indexOf('--out');
if (outIdx < 0 || !process.argv[outIdx + 1]) { console.error('usage: --out <dir>'); process.exit(1); }
const OUT = process.argv[outIdx + 1];
mkdirSync(OUT, { recursive: true });

const STAGES = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6'];
const SELECTION = ['S3', 'S4', 'S5'];
const CATEGORIES = ['direct_hit', 'alias', 'structure', 'underspecified'];
const CAT_DE = { direct_hit: 'Direkt', alias: 'Umschreibung', structure: 'Aufbau', underspecified: 'Vage' };
const ERR_DE = {
  syntax: 'Syntax', forbidden: 'unzulässig', unknown_function: 'unbekannte Funktion', runtime: 'Laufzeitfehler',
  no_pattern: 'kein Muster', silent: 'stumm', unknown_sound: 'unbekannter Klang', degenerate: 'entartet', empty: 'leer',
};
const METRIC_DE = {
  validity: 'Gültigkeit', f1: 'Treue (Schlagworte/Code)', f1Code: 'Treue', entropy: 'Vielfalt', inKey: 'In Tonart',
  clashRate: 'Reibungsrate', lowCrowding: 'Gedränge im Bass', latencyMs: 'Antwortzeit',
};

// ---------- formatting (German decimal comma) ----------
// Values that round to zero print as 0 (no "-0,00"); minus as $-$ (safe with inputenc/T1).
const num = (x, d = 2) => {
  if (!Number.isFinite(x)) return '--';
  const s = x.toFixed(d);
  return (Number(s) === 0 ? (0).toFixed(d) : s).replace('-', '$-$').replace('.', ',');
};
const sec = ms => num(ms / 1000, 1);
const ciStr = (c, d = 2, scale = 1) =>
  Number.isFinite(c.lower) ? `[${num(c.lower / scale, d)}; ${num(c.upper / scale, d)}]` : '';
const tex = s => String(s).replace(/[&%#_]/g, m => `\\${m}`);
const write = (name, body) => writeFileSync(join(OUT, name), `% Erzeugt von musicAgent eval/report/thesisReport.mjs – nicht von Hand ändern.\n${body}\n`);

// ---------- data ----------
const run1 = loadRuns([RUN1]);
const run2 = loadRuns([RUN2, RUN1], { stagesByPath: { [RUN1]: ['S0', 'S1'] } });
const pp1 = perPrompt(run1, foreignPrompts(run1, BOOTSTRAP.seed));
const pp2 = perPrompt(run2, foreignPrompts(run2, BOOTSTRAP.seed));
const promptIds = [...new Set(run1.map(r => r.promptId))].sort();
const series = (pp, stage, field) => promptIds.map(id => {
  const p = pp.get(`${stage}|${id}`);
  if (!p) return NaN;
  if (field === 'liftF1') return p.f1 - p.f1Foreign;
  if (field === 'liftF1Code') return p.f1Code - p.f1CodeForeign;
  return p[field];
});

// Distinct combinations of chosen patterns per prompt (S3–S5), over valid runs.
const combos = (runs, stage) => promptIds.map(id => {
  const rs = runs.filter(r => r.stage === stage && r.promptId === id && r.errorClass === null && Array.isArray(r.selectedIds));
  return rs.length ? new Set(rs.map(r => [...r.selectedIds].sort().join('|'))).size : NaN;
});
const mostFrequent = (runs, stage) => promptIds.map(id => {
  const rs = runs.filter(r => r.stage === stage && r.promptId === id && r.errorClass === null && Array.isArray(r.selectedIds));
  const c = new Map();
  for (const r of rs) { const k = [...r.selectedIds].sort().join('|'); c.set(k, (c.get(k) ?? 0) + 1); }
  return rs.length ? Math.max(...c.values()) : NaN;
});

const report = {
  generatedFrom: { run1: RUN1, run2: RUN2, catalogWidth: `${R}full-lib2-2026-11-18.catalog-width.json`, ablationS3all: ABL },
  bootstrap: BOOTSTRAP,
};

// ---------- iteration comparison (pre-registered rules, protocol 2026-11-18) ----------
const v2Ids = new Set([...TECHNO_DRUMS, ...TECHNO_BASS, ...TECHNO_MELODY].map(p => p.id));
const it = {};
for (const s of ['S2', ...SELECTION, 'S6']) {
  const d = {};
  for (const f of ['validityRate', 'f1Code', 'liftF1', 'liftF1Code', 'entropy', 'inKey', 'clashRate', 'lowCrowding', 'latencyMedian']) {
    d[f] = pairedDiffCI(series(pp1, s, f), series(pp2, s, f), median, BOOTSTRAP);
  }
  it[s] = { pairedDiffRun2MinusRun1: d };
  if (SELECTION.includes(s)) {
    it[s].combinationsMedian = { run1: median(combos(run1, s)), run2: median(combos(run2, s)) };
    it[s].mostFrequentMedian = { run1: median(mostFrequent(run1, s)), run2: median(mostFrequent(run2, s)) };
    const sel = run2.filter(r => r.stage === s && Array.isArray(r.selectedIds));
    it[s].shareRunsWithV2Pattern = sel.filter(r => r.selectedIds.some(id => v2Ids.has(id))).length / sel.length;
  }
}
const deltaCombos = SELECTION.map(s => it[s].combinationsMedian.run2 - it[s].combinationsMedian.run1);
report.iterations = {
  stages: it,
  rules: {
    H1_supported: deltaCombos.filter(x => x >= 2).length >= 2,
    H2_supported: deltaCombos.every(x => Math.abs(x) <= 1),
    deltaCombinations: Object.fromEntries(SELECTION.map((s, i) => [s, deltaCombos[i]])),
    // Rule as written on 2026-11-18: "Lift F1" = liftF1 (pattern tags for S3–S5, code lexicon otherwise).
    fidelityImprovementShown: Object.fromEntries(['S2', ...SELECTION, 'S6'].map(s => {
      const c = it[s].pairedDiffRun2MinusRun1.liftF1;
      return [s, c.lower > 0];
    })),
  },
};

// Pilot check before run 2: 8 prompts named in the run-2 meta file, S2–S6.
{
  const ids = new Set(META2.config.promptIds);
  const rs = run2.filter(r => ids.has(r.promptId) && r.stage !== 'S0' && r.stage !== 'S1');
  const s36 = rs.filter(r => ['S3', 'S4', 'S5', 'S6'].includes(r.stage));
  const sel = rs.filter(r => SELECTION.includes(r.stage));
  const classes1 = new Set(run1.map(r => r.errorClass).filter(Boolean));
  const classesPilot = [...new Set(rs.map(r => r.errorClass).filter(Boolean))];
  report.pilotRun2 = {
    prompts: [...ids], runs: rs.length,
    validityS3toS6: s36.filter(r => r.errorClass === null).length / s36.length,
    crashes: existsSync(`${RUN2}.errors.jsonl`) ? readFileSync(`${RUN2}.errors.jsonl`, 'utf8').trim().split('\n').filter(Boolean).length : 0,
    shareRunsWithV2PatternS3toS5: sel.filter(r => r.selectedIds?.some(id => v2Ids.has(id))).length / sel.length,
    errorClasses: classesPilot,
    newErrorClasses: classesPilot.filter(c => !classes1.has(c)),
  };
}

// ---------- random pick and ceiling (pattern-tag fidelity, S3–S5) ----------
const corpus = loadCorpus().prompts.filter(p => p.expected?.length);
const baselines = v1 => {
  const pillars = ['drums', 'bass', 'melody'].map(name =>
    soundLibrary[name].filter(p => !(v1 && v2Ids.has(p.id))).map(p => tagsForPatternIds([p.id])));
  const rows = corpus.map(p => ({ id: p.id, category: p.category, ...selectionBaselines(p.expected, pillars) }));
  const agg = rs => ({
    randomMedian: median(rs.map(r => r.random.f1)), ceilingMedian: median(rs.map(r => r.best.f1)),
    randomMean: mean(rs.map(r => r.random.f1)), ceilingMean: mean(rs.map(r => r.best.f1)), prompts: rs.length,
  });
  return {
    sizes: pillars.map(x => x.length), all: agg(rows),
    byCategory: Object.fromEntries(CATEGORIES.map(c => [c, agg(rows.filter(r => r.category === c))])),
  };
};
report.baselines = { libraryV1: baselines(true), libraryV2: baselines(false) };

// ---------- recall per vocabulary kind (code lexicon), iteration 2 ----------
const kindOf = t => (EVAL_VOCAB.subgenre.includes(t) ? 'subgenre' : EVAL_VOCAB.character.includes(t) ? 'character' : 'element');
report.recallByKind = {};
for (const s of ['S2', ...SELECTION, 'S6']) {
  report.recallByKind[s] = {};
  for (const c of CATEGORIES) {
    const acc = { subgenre: [0, 0], character: [0, 0], element: [0, 0] };
    for (const r of run2.filter(x => x.stage === s && x.category === c && x.executes && x.expected?.length)) {
      for (const t of r.expected) { const a = acc[kindOf(t)]; a[1]++; if (r.tagsFromCode.includes(t)) a[0]++; }
    }
    report.recallByKind[s][c] = Object.fromEntries(Object.entries(acc).map(([k, [hit, n]]) => [k, { recall: n ? hit / n : null, expectedTerms: n }]));
  }
}

// ---------- tokens per stage ----------
report.tokens = Object.fromEntries(['S2', ...SELECTION, 'S6'].map(s => [s, {
  run1: SUM1.stages[s].tokens, run2: SUM2.stages[s].tokens,
}]));

// ---------- case study: d01, repetition 2 ----------
const CASE = { promptId: 'd01', rep: 2 };
const caseRuns = STAGES.map(s => run2.find(r => r.stage === s && r.promptId === CASE.promptId && r.rep === CASE.rep));
report.caseStudy = {
  ...CASE, seed: caseRuns[0].seed, expected: caseRuns[0].expected,
  stages: caseRuns.map(r => ({
    stage: r.stage, errorClass: r.errorClass, errorDetail: r.errorDetail, executes: r.executes,
    tagsFromCode: r.tagsFromCode, f1Code: r.executes ? prf1(r.expected, r.tagsFromCode).f1 : null,
    selectedIds: r.selectedIds ?? null, latencyMs: r.latencyMs, codeLines: (r.code ?? '').split('\n').length,
  })),
};
for (const r of caseRuns) writeFileSync(join(OUT, `fallbeispiel-${r.stage.toLowerCase()}.js`), `${r.code ?? ''}\n`);

// Links that open a valid case-study run in the Strudel REPL. The REPL reads the URL fragment with
// hash2code = base64ToUnicode(decodeURIComponent(fragment)) (@strudel/core util.mjs); plain base64
// survives decodeURIComponent unchanged, so the fragment carries no % (safe inside \href).
// Usage in the chapter: \fallbeispielRepl{S3}{link text} (whole run) and \bausteinRepl{<pattern id>}{link text}
// (one library pattern alone, for every pattern the case study picked in S3-S5). \replStil styles the link
// text; the thesis defines it in macros.tex, the fallback here leaves the text unchanged.
const b64 = code => Buffer.from(code, 'utf8').toString('base64');
const replRuns = caseRuns.filter(r => r.errorClass === null && r.code);
const replStages = new Set(replRuns.map(r => r.stage));
report.caseStudy.replLinks = Object.fromEntries(replRuns.map(r => [r.stage, `https://strudel.cc/#${b64(r.code)}`]));
const LIB_BY_ID = new Map([...TECHNO_DRUMS, ...TECHNO_BASS, ...TECHNO_MELODY].map(p => [p.id, p]));
const casePatternIds = [...new Set(caseRuns.flatMap(r => r.selectedIds ?? []))].sort();
for (const id of casePatternIds) if (!LIB_BY_ID.has(id)) throw new Error(`case-study pattern ${id} not in library`);
report.caseStudy.patternLinks = Object.fromEntries(casePatternIds.map(id => [id, `https://strudel.cc/#${b64(LIB_BY_ID.get(id).code)}`]));
write('fallbeispiel-repl.tex', [
  '\\providecommand{\\replStil}[1]{#1}',
  '\\providecommand{\\fallbeispielRepl}[2]{\\href{https://strudel.cc/\\#\\csname fallbeispielReplCode#1\\endcsname}{\\replStil{#2}}}',
  '\\providecommand{\\bausteinRepl}[2]{\\href{https://strudel.cc/\\#\\csname bausteinReplCode#1\\endcsname}{\\replStil{#2}}}',
  ...replRuns.map(r => `\\expandafter\\def\\csname fallbeispielReplCode${r.stage}\\endcsname{${b64(r.code)}}`),
  ...casePatternIds.map(id => `\\expandafter\\def\\csname bausteinReplCode${id}\\endcsname{${b64(LIB_BY_ID.get(id).code)}}`),
].join('\n'));

// ---------- checks for the discussion chapter (iteration 2, no model calls) ----------
// Catalogs are not stored in the run files; they are recomputed with the frozen ranking code, as in
// eval/library/catalogWidth.mjs. S3/S4: top-k of rankPatternsByIntent; S5: graph rerank (rankWithGraph).
const CATALOG = 8;
const promptText = new Map(loadCorpus().prompts.map(p => [p.id, p.text]));
const catalogsOf = r => {
  const retrieval = r.stage === 'S5' ? retrieveGraph(promptText.get(r.promptId), r.intent) : null;
  return TRACK_PILLARS.map(pillar => (retrieval
    ? rankWithGraph(pillar, retrieval, r.intent, CATALOG)
    : rankPatternsByIntent(pillar, r.intent).slice(0, CATALOG).map(x => x.pattern)));
};
const perPromptMedian = (rs, value) => {
  const by = new Map();
  for (const r of rs) { const v = value(r); if (Number.isFinite(v)) (by.get(r.promptId) ?? by.set(r.promptId, []).get(r.promptId)).push(v); }
  return promptIds.map(id => (by.has(id) ? mean(by.get(id)) : NaN));
};
const ciOf = xs => ({ ...bootstrapCI(xs.filter(Number.isFinite), median, BOOTSTRAP), estimate: median(xs.filter(Number.isFinite)) });
const discussion = {};

// B. Does the model pick better than chance among the candidates it was shown?
//    random = exact expectation of a uniform pick per pillar inside the shown catalog (pattern-tag F1),
//    top1 = always rank 1, achieved = the model's pick. Paired per prompt (achieved − random).
discussion.pickVsCatalogChance = {};
for (const s of SELECTION) {
  const rs = run2.filter(r => r.stage === s && r.intent && r.expected?.length && Array.isArray(r.selectedIds));
  const cache = new Map(rs.map(r => [r, catalogsOf(r)]));
  const random = r => selectionBaselines(r.expected, cache.get(r).map(c => c.map(p => tagsForPatternIds([p.id])))).random.f1;
  const top1 = r => prf1(r.expected, tagsForPatternIds(cache.get(r).map(c => c[0].id))).f1;
  const achievedF1 = r => prf1(r.expected, tagsForPatternIds(r.selectedIds)).f1;
  const a = perPromptMedian(rs, achievedF1), rnd = perPromptMedian(rs, random), t1 = perPromptMedian(rs, top1);
  discussion.pickVsCatalogChance[s] = {
    runs: rs.length,
    achieved: ciOf(a), randomInCatalog: ciOf(rnd), alwaysRank1: ciOf(t1),
    pairedAchievedMinusRandom: pairedDiffCI(rnd, a, median, BOOTSTRAP),
    pairedAchievedMinusRank1: pairedDiffCI(t1, a, median, BOOTSTRAP),
  };
}

// C. Precision and recall of the main measure (code lexicon) per stage, plus what the lexicon finds
//    that was not expected (by vocabulary kind).
discussion.codeLexiconPR = {};
for (const s of ['S2', ...SELECTION, 'S6']) {
  const rs = run2.filter(r => r.stage === s && r.executes && r.expected?.length);
  const extraKinds = { subgenre: 0, character: 0, element: 0 };
  for (const r of rs) for (const t of r.tagsFromCode) if (!r.expected.includes(t)) extraKinds[kindOf(t)]++;
  discussion.codeLexiconPR[s] = {
    runs: rs.length,
    precision: ciOf(perPromptMedian(rs, r => prf1(r.expected, r.tagsFromCode).precision)),
    recall: ciOf(perPromptMedian(rs, r => prf1(r.expected, r.tagsFromCode).recall)),
    f1: ciOf(perPromptMedian(rs, r => prf1(r.expected, r.tagsFromCode).f1)),
    termsFromCodeMeanPerRun: mean(rs.map(r => r.tagsFromCode.length)),
    expectedMeanPerRun: mean(rs.map(r => r.expected.length)),
    unexpectedTermsPerRunByKind: Object.fromEntries(Object.entries(extraKinds).map(([k, n]) => [k, n / rs.length])),
  };
}

// D. What does the knowledge graph change between S4 and S5? Same prompt, repetition and seed.
{
  const key = r => `${r.promptId}|${r.rep}`;
  const s4 = new Map(run2.filter(r => r.stage === 'S4').map(r => [key(r), r]));
  const s3 = new Map(run2.filter(r => r.stage === 'S3').map(r => [key(r), r]));
  const s5 = run2.filter(r => r.stage === 'S5');
  const pairs = s5.map(r => [s4.get(key(r)), r]).filter(([a, b]) => a?.intent && b?.intent);
  let sameIntent = 0, graphSeeded = 0, pillars = 0, setDiff = 0, orderDiff = 0, top1Diff = 0, pickDiff = 0, picks = 0;
  for (const [a, b] of pairs) {
    if (JSON.stringify(a.intent) === JSON.stringify(b.intent)) sameIntent++;
    const retrieval = retrieveGraph(promptText.get(b.promptId), b.intent);
    if (retrieval.bands.length) graphSeeded++;
    // Catalog S5 would have shown vs. S4's catalog for the SAME intent (isolates the graph rerank).
    const c4 = TRACK_PILLARS.map(p => rankPatternsByIntent(p, b.intent).slice(0, CATALOG).map(x => x.pattern.id));
    const c5 = catalogsOf(b).map(c => c.map(p => p.id));
    c4.forEach((ids, i) => {
      pillars++;
      const ids5 = c5[i];
      if (ids.some(id => !ids5.includes(id))) setDiff++;
      if (ids.join() !== ids5.join()) orderDiff++;
      if (ids[0] !== ids5[0]) top1Diff++;
    });
    if (Array.isArray(a.selectedIds) && Array.isArray(b.selectedIds)) {
      a.selectedIds.forEach((id, i) => { picks++; if (id !== b.selectedIds[i]) pickDiff++; });
    }
  }
  // Reference: how often do picks differ between S3 and S4 (other mechanism, same seed)?
  let ref = 0, refN = 0;
  for (const r of run2.filter(x => x.stage === 'S4' && Array.isArray(x.selectedIds))) {
    const o = s3.get(key(r));
    if (!Array.isArray(o?.selectedIds)) continue;
    r.selectedIds.forEach((id, i) => { refN++; if (id !== o.selectedIds[i]) ref++; });
  }
  discussion.graphEffectS4toS5 = {
    pairedRuns: pairs.length,
    shareSameIntent: sameIntent / pairs.length,
    shareRunsGraphSeeded: graphSeeded / pairs.length,
    catalogPillars: pillars,
    shareCatalogOtherPatterns: setDiff / pillars,
    shareCatalogOtherOrder: orderDiff / pillars,
    shareCatalogOtherRank1: top1Diff / pillars,
    sharePicksDifferentS4vsS5: pickDiff / picks,
    sharePicksDifferentS3vsS4: ref / refN,
  };
}
// E. Ablation S3all (whole pillar as catalog, same ranking order, same seeds) against S3 of run 2.
//    Paired per prompt (S3all − S3). Pick rank = position of the chosen pattern in the full ranking
//    rankPatternsByIntent(pillar, intent) of that run's own intent (1 = top).
{
  const abl = loadRuns([ABL]);
  const ppA = perPrompt(abl, foreignPrompts(run2, BOOTSTRAP.seed));
  const s3 = run2.filter(r => r.stage === 'S3');
  const paired = (field, ppX = ppA, stageX = 'S3all') => pairedDiffCI(series(pp2, 'S3', field), series(ppX, stageX, field), median, BOOTSTRAP);
  const est = (pp, stage, field) => median(series(pp, stage, field).filter(Number.isFinite));
  const tokSeries = rs => perPromptMedian(rs, r => r.llm.promptTokens);
  const ranksOf = rs => rs.filter(r => r.intent && Array.isArray(r.selectedIds)).flatMap(r =>
    r.selectedIds.map((id, i) => rankPatternsByIntent(TRACK_PILLARS[i], r.intent).findIndex(x => x.pattern.id === id) + 1));
  const rankStats = rs => {
    const ks = ranksOf(rs);
    if (ks.some(k => k < 1)) throw new Error('picked pattern missing from its ranking');
    return { picks: ks.length, rankMedian: median(ks), shareRank1: ks.filter(k => k === 1).length / ks.length,
      shareTop8: ks.filter(k => k <= CATALOG).length / ks.length, rankMax: Math.max(...ks) };
  };
  // Same pick as S3 (same prompt, repetition, seed), per pillar.
  const s3By = new Map(s3.map(r => [`${r.promptId}|${r.rep}`, r]));
  let same = 0, n = 0;
  for (const r of abl) {
    const o = s3By.get(`${r.promptId}|${r.rep}`);
    if (!Array.isArray(r.selectedIds) || !Array.isArray(o?.selectedIds)) continue;
    r.selectedIds.forEach((id, i) => { n++; if (id === o.selectedIds[i]) same++; });
  }
  // Pick against a uniform pick in the shown catalog (= whole pillar for S3all), pattern-tag fidelity.
  const full = r => TRACK_PILLARS.map(p => rankPatternsByIntent(p, r.intent).map(x => x.pattern));
  const rs = abl.filter(r => r.intent && r.expected?.length && Array.isArray(r.selectedIds));
  const cat = new Map(rs.map(r => [r, full(r)]));
  const rnd = perPromptMedian(rs, r => selectionBaselines(r.expected, cat.get(r).map(c => c.map(p => tagsForPatternIds([p.id])))).random.f1);
  const t1 = perPromptMedian(rs, r => prf1(r.expected, tagsForPatternIds(cat.get(r).map(c => c[0].id))).f1);
  const ach = perPromptMedian(rs, r => prf1(r.expected, tagsForPatternIds(r.selectedIds)).f1);
  discussion.ablationS3all = {
    file: ABL, gitCommit: META_ABL.gitCommit, ollamaVersion: META_ABL.ollamaVersion, runs: abl.length,
    pairedWith: 'S3 of run 2 (same prompt, repetition, seed)',
    validity: { S3: est(pp2, 'S3', 'validityRate'), S3all: est(ppA, 'S3all', 'validityRate'), diff: paired('validityRate') },
    f1Code: { S3: est(pp2, 'S3', 'f1Code'), S3all: est(ppA, 'S3all', 'f1Code'), diff: paired('f1Code') },
    f1PatternTags: { S3: est(pp2, 'S3', 'f1'), S3all: est(ppA, 'S3all', 'f1'), diff: paired('f1') },
    // Levels as in the stage table (median over all runs); Δ paired per prompt.
    latencyMedianMs: { S3: median(s3.map(r => r.latencyMs)), S3all: median(abl.map(r => r.latencyMs)), diff: paired('latencyMedian') },
    promptTokens: {
      S3: median(s3.map(r => r.llm.promptTokens)), S3all: median(abl.map(r => r.llm.promptTokens)),
      diff: pairedDiffCI(tokSeries(s3), tokSeries(abl), median, BOOTSTRAP),
      maxPerRunS3all: Math.max(...abl.map(r => r.llm.promptTokens)),
      perCallCheck: PERCALL,
    },
    combinations: {
      S3: median(combos(run2, 'S3')), S3all: median(combos(abl, 'S3all')),
      diff: pairedDiffCI(combos(run2, 'S3'), combos(abl, 'S3all'), median, BOOTSTRAP),
    },
    pickRank: { S3: rankStats(s3), S3all: rankStats(abl) },
    sharePicksSameAsS3: same / n,
    pickVsChance: {
      achieved: ciOf(ach), randomInCatalog: ciOf(rnd), alwaysRank1: ciOf(t1),
      ceiling: WIDTH.stages.S3.perWidth.all.ceilingF1.medianPrompts,
      pairedAchievedMinusRandom: pairedDiffCI(rnd, ach, median, BOOTSTRAP),
      pairedAchievedMinusRank1: pairedDiffCI(t1, ach, median, BOOTSTRAP),
    },
  };
}
report.discussion = discussion;

writeFileSync(`${R}thesis-report.json`, JSON.stringify(report, null, 2) + '\n');

// =================== LaTeX table bodies ===================
const SUMS = { 1: SUM1, 2: SUM2 };

// Case study
write('fallbeispiel.tex', [
  '\\begin{tabularx}{\\textwidth}{@{}l l >{\\raggedright\\arraybackslash}X r r@{}}',
  '\\toprule',
  'Stufe & Prüfkette & erkannte Begriffe (Code-Lexikon) & Treue & Zeit (s) \\\\',
  '\\midrule',
  ...report.caseStudy.stages.map(s =>
    `${replStages.has(s.stage) ? `\\fallbeispielRepl{${s.stage}}{${s.stage}}` : s.stage} & ${s.errorClass ? ERR_DE[s.errorClass] ?? tex(s.errorClass) : 'gültig'} & ${s.executes ? tex(s.tagsFromCode.join(', ') || '--') : '--'} & ${s.f1Code === null ? '--' : num(s.f1Code)} & ${sec(s.latencyMs)} \\\\`),
  '\\bottomrule',
  '\\end{tabularx}',
].join('\n'));

// Stage overview (iteration 2): estimate row + CI row per stage
const stageRows = (sum, stages) => stages.flatMap(s => {
  const x = sum.stages[s];
  return [
    `${s} & ${num(x.validity.estimate)} & ${num(x.f1Code.estimate)} & ${num(x.liftF1Code.estimate)} & ${num(x.entropy.estimate)} & ${sec(x.latency.median)} & ${sec(x.latency.p95)} \\\\`,
    `\\footnotesize & \\footnotesize ${ciStr(x.validity)} & \\footnotesize ${ciStr(x.f1Code)} & \\footnotesize ${ciStr(x.liftF1Code)} & \\footnotesize ${ciStr(x.entropy)} & \\footnotesize ${ciStr(x.latency.ci, 1, 1000)} & \\\\[2pt]`,
  ];
});
const stageTable = sum => [
  '\\begin{tabular}{@{}l c c c c c c@{}}',
  '\\toprule',
  'Stufe & Gültigkeit & Treue & Treue über Zufall & Vielfalt & Zeit Median (s) & Zeit p95 (s) \\\\',
  '\\midrule',
  ...stageRows(sum, STAGES),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n');
write('stufen.tex', stageTable(SUM2));
write('stufen-iteration1.tex', stageTable(SUM1));

// Response time below 10 s (iteration 2) and prompt/output length per stage in both iterations
// (medians over runs; S0, S1 come from run 1 in both summaries).
write('antwortzeit.tex', [
  '\\begin{tabular}{@{}l c c c c c@{}}',
  '\\toprule',
  ' & Läufe unter & \\multicolumn{2}{c}{Prompt-Token} & \\multicolumn{2}{c}{Ausgabe-Token} \\\\',
  '\\cmidrule(lr){3-4}\\cmidrule(lr){5-6}',
  'Stufe & 10\\,s (\\%) & It.~1 & It.~2 & It.~1 & It.~2 \\\\',
  '\\midrule',
  ...STAGES.map(s => {
    const a = SUM1.stages[s], b = SUM2.stages[s];
    return `${s} & ${num(100 * b.latency.shareWithin10s, 1)} & ${num(a.tokens.promptMedian, 0)} & ${num(b.tokens.promptMedian, 0)} & ${num(a.tokens.evalMedian, 0)} & ${num(b.tokens.evalMedian, 0)} \\\\`;
  }),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// Error classes: S0, S1 (same in both iterations), S2 per iteration
const errCols = ['syntax', 'unknown_function', 'unknown_sound', 'forbidden', 'runtime', 'degenerate', 'silent', 'no_pattern'];
const errRow = (label, counts, n) => `${label} & ${errCols.map(c => counts[c] ?? 0).join(' & ')} & ${n - Object.values(counts).reduce((a, b) => a + b, 0)} \\\\`;
write('fehlerklassen.tex', [
  `\\begin{tabular}{@{}l ${'r '.repeat(errCols.length)}r@{}}`,
  '\\toprule',
  `Stufe & ${errCols.map(c => `\\rotatebox{90}{${ERR_DE[c]}}`).join(' & ')} & \\rotatebox{90}{gültig} \\\\`,
  '\\midrule',
  errRow('S0', SUM2.stages.S0.errorCounts, SUM2.stages.S0.n),
  errRow('S1', SUM2.stages.S1.errorCounts, SUM2.stages.S1.n),
  errRow('S2 (Iteration 1)', SUM1.stages.S2.errorCounts, SUM1.stages.S2.n),
  errRow('S2 (Iteration 2)', SUM2.stages.S2.errorCounts, SUM2.stages.S2.n),
  `S3--S6 & ${errCols.map(() => 0).join(' & ')} & je ${SUM2.stages.S3.n} \\\\`,
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// Paired comparisons. Entropy rests on pattern tags for S3–S5 and on the code lexicon otherwise.
const mixedBase = c => (SELECTION.includes(c.from) !== SELECTION.includes(c.to));
const cmpLabel = c => `${c.from}\\,$\\to$\\,${c.to}`;
const cmpVal = c => {
  const ms = c.metric === 'latencyMs';
  return `${ms ? sec(c.estimate) + '\\,s' : num(c.estimate)} & ${ms ? ciStr(c, 1, 1000) : ciStr(c)}`;
};
const metricLabel = c => `${METRIC_DE[c.metric]}${c.metric === 'entropy' && mixedBase(c) ? '$^{\\dagger}$' : ''}`;
// Text table: substantial differences plus the fidelity rows Unterfrage 2 asks for; f1 (mixed sources) left out.
const fidelityPairs = new Set(['S2>S3', 'S3>S4', 'S4>S5']);
const shown = SUM2.comparisons.filter(c => c.metric !== 'f1' &&
  (c.substantial || (c.metric === 'f1Code' && fidelityPairs.has(`${c.from}>${c.to}`))));
write('vergleiche.tex', [
  '\\begin{tabular}{@{}l l r l r c@{}}',
  '\\toprule',
  'Paar & Messgröße & $\\Delta$ & 95-\\%-KI & $n$ & deutlich \\\\',
  '\\midrule',
  ...shown.map((c, i) => `${i && shown[i - 1].from === c.from && shown[i - 1].to === c.to ? '' : cmpLabel(c)} & ${metricLabel(c)} & ${cmpVal(c)} & ${c.n} & ${c.substantial ? 'ja' : 'nein'} \\\\`),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));
// Appendix: all comparisons of one iteration, split into two halves so each fits a page.
for (const [k, sum] of Object.entries(SUMS)) {
  const all = sum.comparisons;
  const half = Math.ceil(all.length / 2);
  [all.slice(0, half), all.slice(half)].forEach((part, j) => write(`vergleiche-alle-iteration${k}-${j + 1}.tex`, [
    '\\begin{tabular}{@{}l l r l r c@{}}',
    '\\toprule',
    'Paar & Messgröße & $\\Delta$ & 95-\\%-KI & $n$ & deutlich \\\\',
    '\\midrule',
    ...part.map((c, i) => `${i && part[i - 1].from === c.from && part[i - 1].to === c.to ? '' : cmpLabel(c)} & ${metricLabel(c)} & ${c.n ? cmpVal(c) : '-- & '} & ${c.n} & ${c.substantial ? 'ja' : 'nein'} \\\\`),
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n')));
}

// Harmony (iteration 2), S1–S6, with number of prompts that have a value
write('harmonie.tex', [
  '\\begin{tabular}{@{}l c c c r@{}}',
  '\\toprule',
  'Stufe & In Tonart & Reibungsrate & Gedränge im Bass & $n$ \\\\',
  '\\midrule',
  ...STAGES.slice(1).flatMap(s => {
    const x = SUM2.stages[s];
    return [
      `${s} & ${num(x.inKey.estimate)} & ${num(x.clashRate.estimate)} & ${num(x.lowCrowding.estimate)} & ${x.inKey.n} \\\\`,
      `\\footnotesize & \\footnotesize ${ciStr(x.inKey)} & \\footnotesize ${ciStr(x.clashRate)} & \\footnotesize ${ciStr(x.lowCrowding)} & \\\\[2pt]`,
    ];
  }),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// S6 form fields: entropy per field + fallback rate
const LANES = ['bassA', 'bassB', 'hat', 'openhat', 'clap', 'stab'];
write('formularfelder.tex', [
  `\\begin{tabular}{@{}l ${'c '.repeat(LANES.length)}@{}}`,
  '\\toprule',
  `Iteration & ${LANES.map(l => `\\texttt{${l}}`).join(' & ')} \\\\`,
  '\\midrule',
  ...Object.entries(SUMS).map(([k, sum]) => `${k} & ${LANES.map(l => num(sum.stages.S6.laneEntropy[l])).join(' & ')} \\\\`),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// Categories (iteration 2): validity S2, fidelity S2–S6
write('kategorien.tex', [
  '\\begin{tabular}{@{}l c c c c c c@{}}',
  '\\toprule',
  ' & Gültigkeit & \\multicolumn{5}{c}{Treue} \\\\',
  '\\cmidrule(lr){2-2}\\cmidrule(l){3-7}',
  'Kategorie & S2 & S2 & S3 & S4 & S5 & S6 \\\\',
  '\\midrule',
  ...CATEGORIES.map(c => `${CAT_DE[c]} & ${num(SUM2.byCategory.S2[c].validity)} & ${['S2', ...SELECTION, 'S6'].map(s => num(SUM2.byCategory[s][c].f1Code)).join(' & ')} \\\\`),
  '\\midrule',
  `alle & ${num(SUM2.stages.S2.validity.estimate)} & ${['S2', ...SELECTION, 'S6'].map(s => num(SUM2.stages[s].f1Code.estimate)).join(' & ')} \\\\`,
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// Recall per vocabulary kind (iteration 2), S3 and S6
const KIND_DE = { subgenre: 'Unterart', character: 'Charakter', element: 'Element' };
write('recall-arten.tex', [
  '\\begin{tabular}{@{}l c c c c c c@{}}',
  '\\toprule',
  ` & \\multicolumn{3}{c}{S3} & \\multicolumn{3}{c}{S6} \\\\`,
  '\\cmidrule(lr){2-4}\\cmidrule(l){5-7}',
  `Kategorie & ${[...Object.values(KIND_DE), ...Object.values(KIND_DE)].join(' & ')} \\\\`,
  '\\midrule',
  ...CATEGORIES.map(c => `${CAT_DE[c]} & ${['S3', 'S6'].flatMap(s => Object.keys(KIND_DE).map(k => {
    const v = report.recallByKind[s][c][k];
    return v.recall === null ? '--' : num(v.recall);
  })).join(' & ')} \\\\`),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// Random pick and ceiling against achieved pattern-tag fidelity (S3–S5), medians over prompts
const b2 = report.baselines.libraryV2;
const achieved = (s, c) => median(promptIds.map(id => pp2.get(`${s}|${id}`)).filter(p => p && (!c || p.category === c)).map(p => p.f1));
write('zufall-obergrenze.tex', [
  '\\begin{tabular}{@{}l c c c c c@{}}',
  '\\toprule',
  'Kategorie & Zufall & S3 & S4 & S5 & Obergrenze \\\\',
  '\\midrule',
  ...CATEGORIES.map(c => `${CAT_DE[c]} & ${num(b2.byCategory[c].randomMedian)} & ${SELECTION.map(s => num(achieved(s, c))).join(' & ')} & ${num(b2.byCategory[c].ceilingMedian)} \\\\`),
  '\\midrule',
  `alle & ${num(b2.all.randomMedian)} & ${SELECTION.map(s => num(achieved(s))).join(' & ')} & ${num(b2.all.ceilingMedian)} \\\\`,
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));
report.baselines.achievedPatternTagF1Run2 = Object.fromEntries(SELECTION.map(s => [s, {
  all: achieved(s), ...Object.fromEntries(CATEGORIES.map(c => [c, achieved(s, c)])),
}]));

// Iterations side by side + paired differences
const lr = (s, get, f = num) => `${f(get(SUM1.stages[s]))} & ${f(get(SUM2.stages[s]))}`;
write('iterationen.tex', [
  '\\begin{tabular}{@{}l cc cc cc cc cc@{}}',
  '\\toprule',
  ' & \\multicolumn{2}{c}{Gültigkeit} & \\multicolumn{2}{c}{Treue} & \\multicolumn{2}{c}{Vielfalt} & \\multicolumn{2}{c}{Kombinationen} & \\multicolumn{2}{c}{Zeit (s)} \\\\',
  '\\cmidrule(lr){2-3}\\cmidrule(lr){4-5}\\cmidrule(lr){6-7}\\cmidrule(lr){8-9}\\cmidrule(l){10-11}',
  `Stufe & ${Array(5).fill('1 & 2').join(' & ')} \\\\`,
  '\\midrule',
  ...['S2', ...SELECTION, 'S6'].map(s => [
    s, lr(s, x => x.validity.estimate), lr(s, x => x.f1Code.estimate), lr(s, x => x.entropy.estimate),
    SELECTION.includes(s) ? `${num(it[s].combinationsMedian.run1, 1)} & ${num(it[s].combinationsMedian.run2, 1)}` : '-- & --',
    lr(s, x => x.latency.median, sec),
  ].join(' & ') + ' \\\\'),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));
const dcell = c => `${num(c.estimate)} {\\footnotesize ${ciStr(c)}}`;
write('iterationen-differenz.tex', [
  '\\begin{tabular}{@{}l l l l l@{}}',
  '\\toprule',
  ' & \\multicolumn{2}{c}{Treue über Zufall} & & \\\\',
  '\\cmidrule(lr){2-3}',
  'Stufe & vorab & Code & Vielfalt & Gedränge im Bass \\\\',
  '\\midrule',
  ...['S2', ...SELECTION, 'S6'].map(s => {
    const d = it[s].pairedDiffRun2MinusRun1;
    return `${s} & ${dcell(d.liftF1)} & ${dcell(d.liftF1Code)} & ${dcell(d.entropy)} & ${dcell(d.lowCrowding)} \\\\`;
  }),
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// Catalog width (no model): ceiling per width vs. achieved, S3
const w = WIDTH.stages.S3;
const widths = Object.keys(w.perWidth);
write('katalogbreite.tex', [
  `\\begin{tabular}{@{}l ${'c '.repeat(widths.length)}@{}}`,
  '\\toprule',
  `Katalogbreite & ${widths.map(x => (x === 'all' ? 'alle' : x)).join(' & ')} \\\\`,
  '\\midrule',
  `Obergrenze & ${widths.map(x => num(w.perWidth[x].ceilingF1.medianPrompts)).join(' & ')} \\\\`,
  '\\bottomrule',
  '\\end{tabular}',
].join('\n'));

// Discussion checks as tables. B: model's pick against chance and rank 1 inside the shown catalog
// (pattern-tag fidelity), with the ceiling of the shown catalog (catalog-width.json, width 8).
{
  const pv = report.discussion.pickVsCatalogChance;
  write('wahl-katalog.tex', [
    '\\begin{tabular}{@{}l c c c c c l c@{}}',
    '\\toprule',
    ' & \\multicolumn{2}{c}{Zufall} & & & & & Wahl auf \\\\',
    '\\cmidrule(lr){2-3}',
    'Stufe & Bibliothek & Katalog & stets Platz~1 & erreicht & Obergrenze & $\\Delta$ erreicht $-$ Zufall (Katalog) & Platz~1 (Anteil) \\\\',
    '\\midrule',
    ...SELECTION.map(s => {
      const x = pv[s];
      const d = x.pairedAchievedMinusRandom;
      return `${s} & ${num(b2.all.randomMedian)} & ${num(x.randomInCatalog.estimate)} & ${num(x.alwaysRank1.estimate)} & ${num(x.achieved.estimate)} & ${num(WIDTH.stages[s].perWidth[String(CATALOG)].ceilingF1.medianPrompts)} & ${num(d.estimate)} ${ciStr(d)} & ${num(WIDTH.stages[s].shareRank1)} \\\\`;
    }),
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));
  // Graph effect S4 → S5 (same intent; catalog S5 against the catalog S4 would show). Shares in percent.
  const ge = report.discussion.graphEffectS4toS5;
  const pct = x => num(100 * x, 1);
  write('graph-katalog.tex', [
    '\\begin{tabular}{@{}l r@{}}',
    '\\toprule',
    'Merkmal & Anteil (\\%) \\\\',
    '\\midrule',
    `Läufe, in denen der Graph ansetzt (von ${ge.pairedRuns}) & ${pct(ge.shareRunsGraphSeeded)} \\\\`,
    `Spuren mit anderem Baustein im Katalog (von ${ge.catalogPillars}) & ${pct(ge.shareCatalogOtherPatterns)} \\\\`,
    `Spuren mit anderer Reihenfolge im Katalog & ${pct(ge.shareCatalogOtherOrder)} \\\\`,
    `Spuren mit anderem Baustein auf Platz~1 & ${pct(ge.shareCatalogOtherRank1)} \\\\`,
    '\\midrule',
    `Spuren mit anderer Wahl, S4 gegen S5 & ${pct(ge.sharePicksDifferentS4vsS5)} \\\\`,
    `Spuren mit anderer Wahl, S3 gegen S4 (gleicher Katalog) & ${pct(ge.sharePicksDifferentS3vsS4)} \\\\`,
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));
  // E. Ablation S3all against S3 (medians over prompts; Δ paired per prompt, S3all − S3).
  const ab = report.discussion.ablationS3all;
  const row = (label, x, f = num, scale = 1, d = 2) =>
    `${label} & ${f(x.S3)} & ${f(x.S3all)} & ${f(x.diff.estimate)} & ${ciStr(x.diff, d, scale)} \\\\`;
  const share = (label, k) => `${label} & ${num(ab.pickRank.S3[k])} & ${num(ab.pickRank.S3all[k])} & ${num(ab.pickRank.S3all[k] - ab.pickRank.S3[k])} & \\\\`;
  // Reference values for pattern-tag fidelity in the catalog shown to the model
  // (S3: top CATALOG of the ranking, pickVsCatalogChance; S3all: whole pillar, pickVsChance). Levels only.
  const pvS3 = report.discussion.pickVsCatalogChance.S3, pvA = ab.pickVsChance;
  const level = (label, a, b) => `${label} & ${num(a)} & ${num(b)} & & \\\\`;
  write('s3all.tex', [
    '\\begin{tabular}{@{}l c c r l@{}}',
    '\\toprule',
    'Messgröße & S3 & S3all & $\\Delta$ & 95-\\%-KI \\\\',
    '\\midrule',
    row('Gültigkeit', ab.validity),
    row('Treue', ab.f1Code),
    row('Treue (Schlagworte der Bausteine)', ab.f1PatternTags),
    level('\\quad zufällige Wahl im Katalog', pvS3.randomInCatalog.estimate, pvA.randomInCatalog.estimate),
    level('\\quad stets Platz~1 des Katalogs', pvS3.alwaysRank1.estimate, pvA.alwaysRank1.estimate),
    level('\\quad beste Kombination im Katalog', WIDTH.stages.S3.perWidth[String(CATALOG)].ceilingF1.medianPrompts, pvA.ceiling),
    '\\midrule',
    share('Wahl auf Platz~1 (Anteil)', 'shareRank1'),
    share(`Wahl unter den ersten ${CATALOG} (Anteil)`, 'shareTop8'),
    `Wahl gleich wie in S3 (Anteil) & -- & ${num(ab.sharePicksSameAsS3)} & & \\\\`,
    `Späteste Wahl (Platz im Katalog) & ${ab.pickRank.S3.rankMax} & ${ab.pickRank.S3all.rankMax} & & \\\\`,
    '\\midrule',
    row('Kombinationen je Beschreibung', ab.combinations, x => num(x, 1), 1, 1),
    row('Prompt-Token je Lauf', ab.promptTokens, x => num(x, 0), 1, 0),
    row('Zeit Median (s)', ab.latencyMedianMs, sec, 1000, 1),
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));
  // C. Precision and recall of the code lexicon per stage.
  const pr = report.discussion.codeLexiconPR;
  write('precision-recall.tex', [
    '\\begin{tabular}{@{}l c c c c c@{}}',
    '\\toprule',
    'Stufe & Precision & Recall & Treue & Begriffe je Lauf & davon unerwartete Unterarten \\\\',
    '\\midrule',
    ...['S2', ...SELECTION, 'S6'].map(s => {
      const x = pr[s];
      return `${s} & ${num(x.precision.estimate)} & ${num(x.recall.estimate)} & ${num(x.f1.estimate)} & ${num(x.termsFromCodeMeanPerRun, 1)} & ${num(x.unexpectedTermsPerRunByKind.subgenre, 1)} \\\\`;
    }),
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));
}

console.log(JSON.stringify({ rules: report.iterations.rules, pilotRun2: report.pilotRun2, baselines: { v1: report.baselines.libraryV1.all, v2: b2.all } }, null, 2));
console.log(`tables written to ${OUT}`);
