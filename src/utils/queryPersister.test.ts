import { beforeEach, describe, expect, it } from 'vitest';
import {
  clientPersister,
  getQueryCacheBuster,
  MAX_PERSISTED_CACHE_BYTES,
  shouldDehydrateQuery,
  storage,
} from './queryPersister';

describe('queryPersister S-6 allowlist, buster, and size cap', () => {
  beforeEach(() => {
    storage.clearAll();
  });

  it('persists only successful allowlisted queries (dashboard, profile, orders page 1)', () => {
    expect(
      shouldDehydrateQuery({
        queryKey: ['admin-dashboard'],
        state: { status: 'success' } as any,
      }),
    ).toBe(true);

    expect(
      shouldDehydrateQuery({
        queryKey: [['dashboard', 'summary'], { type: 'query' }],
        state: { status: 'success' } as any,
      }),
    ).toBe(true);

    expect(
      shouldDehydrateQuery({
        queryKey: ['profile'],
        state: { status: 'success' } as any,
      }),
    ).toBe(true);

    expect(
      shouldDehydrateQuery({
        queryKey: [['profile', 'me'], { type: 'query' }],
        state: { status: 'success' } as any,
      }),
    ).toBe(true);

    expect(
      shouldDehydrateQuery({
        queryKey: ['admin-orders', 'monthly-shares-v1', 1, '', 'all', null],
        state: { status: 'success' } as any,
      }),
    ).toBe(true);

    expect(
      shouldDehydrateQuery({
        queryKey: [['orders', 'list'], { type: 'query' }],
        state: { status: 'success' } as any,
      }),
    ).toBe(true);

    expect(
      shouldDehydrateQuery({
        queryKey: [['orders', 'list'], { input: { page: 1 }, type: 'query' }],
        state: { status: 'success' } as any,
      }),
    ).toBe(true);
  });

  it('rejects non-success, orders page > 1, search queries, and non-allowlisted keys', () => {
    expect(
      shouldDehydrateQuery({
        queryKey: ['admin-dashboard'],
        state: { status: 'error' } as any,
      }),
    ).toBe(false);

    expect(
      shouldDehydrateQuery({
        queryKey: ['admin-orders', 'monthly-shares-v1', 2, '', 'all', null],
        state: { status: 'success' } as any,
      }),
    ).toBe(false);

    expect(
      shouldDehydrateQuery({
        queryKey: ['admin-orders', 'monthly-shares-v1', 1, 'laptop', 'all', null],
        state: { status: 'success' } as any,
      }),
    ).toBe(false);

    expect(
      shouldDehydrateQuery({
        queryKey: [['orders', 'list'], { input: { page: 2 }, type: 'query' }],
        state: { status: 'success' } as any,
      }),
    ).toBe(false);

    expect(
      shouldDehydrateQuery({
        queryKey: ['admin-payments', 1, '', 'all'],
        state: { status: 'success' } as any,
      }),
    ).toBe(false);

    expect(
      shouldDehydrateQuery({
        queryKey: [['payments', 'listClient'], { type: 'query' }],
        state: { status: 'success' } as any,
      }),
    ).toBe(false);
  });

  it('ties cache buster to the app version', () => {
    expect(getQueryCacheBuster()).toBe('1.0.0');
  });

  it('persists small blobs and drops blobs exceeding MAX_PERSISTED_CACHE_BYTES', async () => {
    const smallPayload = {
      timestamp: Date.now(),
      buster: getQueryCacheBuster(),
      clientState: { mutations: [], queries: [{ queryKey: ['admin-dashboard'], data: 'ok' }] },
    } as any;
    await clientPersister.persistClient(smallPayload);
    await expect(clientPersister.restoreClient()).resolves.toEqual(smallPayload);

    const oversizedPayload = {
      timestamp: Date.now(),
      buster: getQueryCacheBuster(),
      clientState: {
        mutations: [],
        queries: [{ queryKey: ['admin-dashboard'], data: 'x'.repeat(MAX_PERSISTED_CACHE_BYTES + 1024) }],
      },
    } as any;
    await clientPersister.persistClient(oversizedPayload);
    await expect(clientPersister.restoreClient()).resolves.toBeUndefined();
  });
});
