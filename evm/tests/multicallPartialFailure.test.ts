import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { splitMulticallResults } from '../src/chain/multicallSafety.js';

describe('splitMulticallResults', () => {
  it('returns all successful results when nothing failed', () => {
    const results = [
      { status: 'success', result: 1n },
      { status: 'success', result: 2n },
    ] as const;
    const { values, failedCount } = splitMulticallResults(results, (r) => r.result);
    assert.deepEqual(values, [1n, 2n]);
    assert.equal(failedCount, 0);
  });

  it('reports failedCount without silently dropping the call site context', () => {
    const results = [
      { status: 'success', result: 1n },
      { status: 'failure', error: new Error('rpc blip') },
      { status: 'success', result: 3n },
    ] as const;
    const { values, failedCount } = splitMulticallResults(results, (r) =>
      r.status === 'success' ? r.result : null,
    );
    assert.deepEqual(values, [1n, 3n]);
    assert.equal(failedCount, 1);
  });

  it('flags a run as unsafe to trust when any call failed', () => {
    const results = [
      { status: 'success', result: 1n },
      { status: 'failure', error: new Error('timeout') },
    ] as const;
    const { failedCount } = splitMulticallResults(results, (r) =>
      r.status === 'success' ? r.result : null,
    );
    assert.equal(failedCount > 0, true);
  });
});
