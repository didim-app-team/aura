import { describe, expect, it, vi } from 'vitest';
import {
  copyOverlaysBetweenSources,
  overlayCopyBodies,
} from './copy-overlays';

describe('overlayCopyBodies', () => {
  it('maps rows to PUT bodies and drops empty principals', () => {
    expect(
      overlayCopyBodies([
        { principal_id: 'user-a', config: { k: 1 }, secret_refs: { t: 'k8s:secret/a#v' }, visibility: 'tenant' },
        { principal_id: '', config: {} },
        { principal_id: 'user-b', config: null },
      ])
    ).toEqual([
      {
        principal_id: 'user-a',
        body: {
          principal_id: 'user-a',
          config: { k: 1 },
          secret_refs: { t: 'k8s:secret/a#v' },
          visibility: 'tenant',
        },
      },
      {
        principal_id: 'user-b',
        body: { principal_id: 'user-b', config: {}, secret_refs: {}, visibility: 'private' },
      },
    ]);
  });
});

describe('copyOverlaysBetweenSources', () => {
  it('lists from source and PUTs each overlay onto target', async () => {
    const get = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        overlays: [
          { principal_id: 'p1', config: { a: true } },
          { principal_id: 'p2', config: {}, secret_refs: { k: 'ref' } },
        ],
      },
    });
    const put = vi.fn().mockResolvedValue({ status: 200, body: {} });

    const n = await copyOverlaysBetweenSources(
      { get, put },
      'from-id',
      'to-id'
    );

    expect(n).toBe(2);
    expect(get).toHaveBeenCalledWith('/v1/sources/from-id/overlays');
    expect(put).toHaveBeenNthCalledWith(
      1,
      '/v1/sources/to-id/overlays/p1',
      { principal_id: 'p1', config: { a: true }, secret_refs: {}, visibility: 'private' }
    );
    expect(put).toHaveBeenNthCalledWith(
      2,
      '/v1/sources/to-id/overlays/p2',
      { principal_id: 'p2', config: {}, secret_refs: { k: 'ref' }, visibility: 'private' }
    );
  });

  it('returns 0 when source has no overlays', async () => {
    const get = vi.fn().mockResolvedValue({ status: 200, body: { overlays: [] } });
    const put = vi.fn();
    await expect(
      copyOverlaysBetweenSources({ get, put }, 'a', 'b')
    ).resolves.toBe(0);
    expect(put).not.toHaveBeenCalled();
  });

  it('throws when list fails', async () => {
    const get = vi.fn().mockResolvedValue({
      status: 404,
      body: { error: 'source_not_found' },
    });
    await expect(
      copyOverlaysBetweenSources({ get, put: vi.fn() }, 'a', 'b')
    ).rejects.toThrow(/source_not_found|404/);
  });
});
