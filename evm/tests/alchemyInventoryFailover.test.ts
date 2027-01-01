import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectAlchemyPosmTransferIds } from '../src/chain/v4.js';

const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7' as const;
const OWNER = '0x877dE5b8079Ac967645C4F4f3c64B381688b0C2C' as const;

describe('collectAlchemyPosmTransferIds', () => {
  it('fails over to the next Alchemy RPC when the first key hit monthly capacity', async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('dead-key')) {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: 429, message: 'Monthly capacity limit exceeded' },
        }), { status: 429, headers: { 'content-type': 'application/json' } });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { params?: Array<Record<string, unknown>> };
      const direction = body.params?.[0]?.toAddress ? 'to' : 'from';
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          transfers: direction === 'to'
            ? [{ tokenId: '0x01' }, { tokenId: '0x02' }]
            : [{ tokenId: '0x02' }, { tokenId: '0x03' }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const ids = await collectAlchemyPosmTransferIds(
      ['https://dead-key.g.alchemy.com/v2/x', 'https://live-key.g.alchemy.com/v2/y'],
      POSM,
      OWNER,
      fakeFetch,
    );

    assert.deepEqual([...ids].sort(), ['1', '2', '3']);
    assert.equal(calls.filter((url) => url.includes('dead-key')).length, 1);
    assert.equal(calls.filter((url) => url.includes('live-key')).length, 2);
  });
});
