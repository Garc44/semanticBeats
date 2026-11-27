import { describe, it, expect, beforeEach, vi } from 'vitest';
import { S3all, ABLATION_STAGES } from '../../eval/stages/ablations.js';
import { STAGES } from '../../eval/stages/index.js';
import { soundLibrary } from '../../src/library/soundLibrary.js';
import { mockOllama, bodies, isIntentCall, isPlanCall, intentJson, firstChoicePlan } from './helpers.js';

describe('S3all ablation (whole pillar as catalog)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('offers every pattern of the pillar, without reasoning or graph context', async () => {
    mockOllama(b => (isIntentCall(b) ? intentJson(['drums']) : firstChoicePlan(b)));
    const r = await S3all.run('hypnotic techno', { temperature: 0.7, seed: 1 });
    const plans = bodies().filter(isPlanCall);
    expect(plans).toHaveLength(3);
    const sizes = plans.map(p => p.format.properties.selectedId.enum.length);
    expect(sizes).toEqual(['drums', 'bass', 'melody'].map(p => soundLibrary[p].length));
    for (const plan of plans) {
      expect(Object.keys(plan.format.properties)).not.toContain('reasoning');
      expect(plan.messages[0].content).not.toContain('Knowledge graph context');
    }
    expect(r.selectedIds).toHaveLength(3);
  });

  it('stays out of the stage ladder', () => {
    expect(ABLATION_STAGES).toEqual({ S3all });
    expect(STAGES.S3all).toBeUndefined();
    expect(S3all).toMatchObject({ id: 'S3all', tagSource: 'ids' });
  });
});
