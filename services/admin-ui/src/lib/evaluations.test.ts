import { describe, expect, it } from 'vitest';
import { activeAgents, experimentProgress, startPayload } from './evaluations';

describe('evaluations helpers', () => {
  it('keeps active agents for the picker', () => {
    expect(
      activeAgents([
        { id: '1', kind: 'agent', name: 'demo', version: '1', status: 'active' },
        { id: '2', kind: 'mcp', name: 'search', version: '1', status: 'active' },
        { id: '3', kind: 'agent', name: 'old', version: '1', status: 'retired' },
      ]).map((s) => s.id)
    ).toEqual(['1']);
  });

  it('summarizes Phoenix run counts', () => {
    expect(
      experimentProgress({
        example_count: 4,
        successful_run_count: 2,
        failed_run_count: 1,
        missing_run_count: 1,
      })
    ).toBe('3/4');
  });

  it('builds a start body with optional custom GEval', () => {
    expect(
      startPayload({
        datasetId: 'ds1',
        agent: 'demo',
        version: '1',
        name: 'nightly',
        metrics: ['AnswerRelevancyMetric'],
        customName: 'Correctness',
        customCriteria: 'is correct',
        extraMetrics: 'ExactMatchMetric, PatternMatchMetric',
      })
    ).toEqual({
      dataset_id: 'ds1',
      agent: 'demo',
      version: '1',
      name: 'nightly',
      metrics: [
        'AnswerRelevancyMetric',
        'ExactMatchMetric',
        'PatternMatchMetric',
        { type: 'GEval', name: 'Correctness', criteria: 'is correct' },
      ],
    });
  });
});
