import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./supabase', () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
    },
  },
  expoSecureStorage: {
    getItem: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock('./queryPersister', () => ({
  storage: {
    getString: () => null,
    set: vi.fn(),
  },
}));

vi.mock('@trpc/react-query', () => ({
  createTRPCReact: () => ({}),
}));

import { clearMemoryProfileCache, setCachedAuthSession } from './authProfile';
import {
  TRPC_FETCH_TIMEOUT_MS,
  fetchWithTimeout,
  setCachedImpersonatedUserId,
  trpcVanillaClient,
} from './trpc';

describe('trpc splitLink & per-call timeout transport', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    clearMemoryProfileCache();
    setCachedImpersonatedUserId(null);
    const nowSec = Math.floor(Date.now() / 1000);
    setCachedAuthSession({ access_token: 'test-token', expires_at: nowSec + 600 });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('routes mutations through httpLink (non-batched) and forwards per-call timeoutMs while stripping internal header', async () => {
    fetchSpy.mockImplementationOnce((_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      expect(headers['x-spay-internal-timeout-ms']).toBeUndefined();
      expect(headers.Authorization).toBe('Bearer test-token');
      return Promise.resolve(
        new Response(JSON.stringify({ result: { data: { json: { success: true } } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });

    const res = await (trpcVanillaClient.admin as any).dispatch.mutate(
      { action: 'bulk-mark-paid', ids: ['p1'] },
      { context: { timeoutMs: 25000 } },
    );

    expect(res).toEqual({ success: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toMatch(/\/api\/trpc\/admin\.dispatch$/);
    expect(url).not.toContain('batch=1');
    expect(init.method).toBe('POST');
  });

  it('routes queries through httpBatchLink', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify([{ result: { data: { json: 'csv' } } }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const res = await (trpcVanillaClient.admin as any).exportReport.query({ allTime: true });
    expect(res).toBe('csv');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toContain('batch=1');
  });

  it('honors per-call timeoutMs in fetchWithTimeout and defaults to TRPC_FETCH_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    fetchSpy.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      });
    });

    const shortReq = fetchWithTimeout('https://example.com/api/trpc/admin.dispatch', {
      headers: { 'x-spay-internal-timeout-ms': '25000', Authorization: 'Bearer tok' },
    });
    const shortAssert = expect(shortReq).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(24999);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((fetchSpy.mock.calls[0][1].headers as Record<string, string>)['x-spay-internal-timeout-ms']).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await shortAssert;

    const defaultReq = fetchWithTimeout('https://example.com/api/trpc/admin.dispatch');
    const defaultAssert = expect(defaultReq).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(TRPC_FETCH_TIMEOUT_MS);
    await defaultAssert;
  });
});
