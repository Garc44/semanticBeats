import { runSelectionStage } from './common.js';
import { rankPatternsByIntent } from '../../src/promptEngine.js';

// Ablation stages: not part of the stage ladder (EVAL_CONFIG.stages), run on request only.
//
// S3all — S3 with the whole pillar as catalog instead of the top 8. Same ranking order, so the only
// change is the catalog width; with the same seeds it is paired with S3 of the main run.
// Question: does a wider catalog help, or is the model's pick the bottleneck (eval/library/catalogWidth.mjs)?
export const S3all = {
  id: 'S3all',
  tagSource: 'ids',
  run: (prompt, opts) => runSelectionStage(prompt, opts, {
    planOptionsFor: (pillar, intent) => ({
      catalogOverride: rankPatternsByIntent(pillar, intent).map(r => r.pattern),
    }),
  }),
};

export const ABLATION_STAGES = { S3all };
