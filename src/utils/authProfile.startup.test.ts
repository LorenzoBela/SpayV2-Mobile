import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  cached: null as string | null,
  set: vi.fn(),
  getSession: vi.fn(),
  signOut: vi.fn(async () => ({ error: null })),
  secureGetItem: vi.fn(async () => null as string | null),
}));
vi.mock('./supabase', () => ({
  SUPABASE_AUTH_STORAGE_KEY: 'sb-test-auth-token',
  supabase: {
    rpc: state.rpc,
    from: state.from,
    auth: { getSession: state.getSession, signOut: state.signOut },
  },
  expoSecureStorage: { getItem: state.secureGetItem },
}));
vi.mock('./queryPersister', () => ({
  storage: {
    getString: () => state.cached,
    set: (key: string, value: string) => {
      state.set(key, value);
      if (key === 'cached_user_profile') state.cached = value;
    },
  },
}));
import {
  getLinkedProfileForUser,
  getLinkedProfileForCurrentUser,
  primeCurrentUserProfile,
  clearMemoryProfileCache,
  getCachedUserProfile,
  setCachedUserProfile,
  setCachedAuthSession,
  getCachedAccessToken,
  getSessionWithTimeout,
  getStoredSessionWithTimeout,
  getOptimisticStartupProfile,
  isDefinitiveAuthError,
  verifyStoredSessionInBackground,
} from './authProfile';

describe('startup profile request coalescing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.cached = null;
    state.secureGetItem.mockResolvedValue(null);
    clearMemoryProfileCache();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('reuses the profile resolved by navigation without a second RPC', async () => {
    state.getSession.mockResolvedValue({ data: { session: { user: { id: 'owner' } } } });
    primeCurrentUserProfile('owner', { id: 'linked', email: 'owner@example.com', role: 'CLIENT' });
    expect((await getLinkedProfileForCurrentUser()).profileId).toBe('linked');
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it('restores only the signed-in account profile', () => {
    const profile = { authUserId: 'owner', linkedProfileId: 'linked', role: 'CLIENT' };
    state.cached = JSON.stringify(profile);
    expect(getCachedUserProfile('owner')).toEqual(profile);
    expect(getCachedUserProfile('other')).toBeNull();
  });

  it('rejects old unscoped profiles and incomplete caches', () => {
    state.cached = JSON.stringify({ linkedProfileId: 'linked', role: 'ADMIN' });
    expect(getCachedUserProfile('owner')).toBeNull();
    state.cached = JSON.stringify({ authUserId: 'owner' });
    expect(getCachedUserProfile('owner')).toBeNull();
  });

  it('shares the in-flight lookup between navigation, widgets and dashboard', async () => {
    let finish!: (value: any) => void;
    state.rpc.mockReturnValue({ maybeSingle: () => new Promise(resolve => { finish = resolve; }) });
    const user = { id: 'owner', email: 'owner@example.com' };
    const requests = [getLinkedProfileForUser(user), getLinkedProfileForUser(user), getLinkedProfileForUser(user)];
    expect(state.rpc).toHaveBeenCalledTimes(1);
    finish({ data: { id: 'linked', role: 'CLIENT' }, error: null });
    expect(await Promise.all(requests)).toEqual(Array(3).fill({ id: 'linked', role: 'CLIENT' }));
  });

  it('does not share results across accounts', async () => {
    state.rpc.mockReturnValue({ maybeSingle: async () => ({ data: { id: 'linked' }, error: null }) });
    await Promise.all([getLinkedProfileForUser({ id: 'a' }), getLinkedProfileForUser({ id: 'b' })]);
    expect(state.rpc).toHaveBeenCalledTimes(2);
  });

  it('retries a failed lookup instead of caching its rejection', async () => {
    state.rpc.mockReturnValue({ maybeSingle: () => Promise.reject(new Error('offline')) });
    await expect(getLinkedProfileForUser({ id: 'a' })).rejects.toThrow('offline');
    await expect(getLinkedProfileForUser({ id: 'a' })).rejects.toThrow('offline');
    expect(state.rpc).toHaveBeenCalledTimes(2);
  });

  it('resolves session or rejects with TimeoutError/AbortError in getSessionWithTimeout', async () => {
    state.getSession.mockResolvedValueOnce({ data: { session: { user: { id: 'owner' } } }, error: null });
    await expect(getSessionWithTimeout(500)).resolves.toEqual({ user: { id: 'owner' } });

    state.getSession.mockResolvedValueOnce({ data: { session: null }, error: new Error('storage corrupted') });
    await expect(getSessionWithTimeout(500)).rejects.toThrow('storage corrupted');

    vi.useFakeTimers();
    state.getSession.mockReturnValueOnce(new Promise(() => {}));
    const timedOut = getSessionWithTimeout(250);
    const assertion = expect(timedOut).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(250);
    await assertion;

    const controller = new AbortController();
    state.getSession.mockReturnValueOnce(new Promise(() => {}));
    const aborted = getSessionWithTimeout(5000, controller.signal);
    controller.abort('cancelled');
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('evicts a wedged pendingProfiles promise when force: true is passed', async () => {
    let finishFirst!: (value: any) => void;
    state.rpc
      .mockReturnValueOnce({ maybeSingle: () => new Promise(resolve => { finishFirst = resolve; }) })
      .mockReturnValueOnce({ maybeSingle: async () => ({ data: { id: 'fresh-linked', role: 'ADMIN' }, error: null }) });

    const user = { id: 'owner', email: 'owner@example.com' };
    const first = getLinkedProfileForUser(user);
    const forced = getLinkedProfileForUser(user, { force: true });

    expect(state.rpc).toHaveBeenCalledTimes(2);
    await expect(forced).resolves.toEqual({ id: 'fresh-linked', role: 'ADMIN' });

    finishFirst({ data: { id: 'stale-linked', role: 'CLIENT' }, error: null });
    await expect(first).resolves.toEqual({ id: 'stale-linked', role: 'CLIENT' });
  });

  it('forwards AbortSignal, rejects with AbortError, and evicts pendingProfiles on abort or timeout', async () => {
    const abortSpy = vi.fn();
    state.rpc.mockImplementation(() => {
      const builder: any = {
        abortSignal: (signal: AbortSignal) => {
          abortSpy(signal);
          return builder;
        },
        maybeSingle: () => new Promise(() => {}),
      };
      return builder;
    });

    const controller = new AbortController();
    const user = { id: 'abort-user', email: 'abort@example.com' };
    const abortedReq = getLinkedProfileForUser(user, { signal: controller.signal });
    expect(abortSpy).toHaveBeenCalledTimes(1);
    controller.abort('user retry');
    await expect(abortedReq).rejects.toMatchObject({ name: 'AbortError' });

    vi.useFakeTimers();
    state.rpc.mockReturnValueOnce({
      maybeSingle: async () => ({ data: { id: 'recovered', role: 'CLIENT' }, error: null }),
    });
    await expect(getLinkedProfileForUser(user)).resolves.toEqual({ id: 'recovered', role: 'CLIENT' });
    expect(state.rpc).toHaveBeenCalledTimes(2);

    state.rpc.mockReturnValueOnce({ maybeSingle: () => new Promise(() => {}) });
    const hungReq = getLinkedProfileForUser({ id: 'timeout-user' });
    const timeoutAssert = expect(hungReq).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(6000);
    await timeoutAssert;
  });

  it('persists and restores optional name and avatarUrl in CachedUserProfile', async () => {
    const adminCache = {
      authUserId: 'admin-1',
      linkedProfileId: 'admin-profile-1',
      role: 'ADMIN',
      theme: 'dark',
      name: 'Lorenzo Bela',
      avatarUrl: 'https://cdn.example.com/avatar.png',
    };
    setCachedUserProfile(adminCache);
    expect(getCachedUserProfile('admin-1')).toEqual(adminCache);

    clearMemoryProfileCache();
    state.cached = null;
    state.getSession.mockResolvedValueOnce({
      data: {
        session: {
          access_token: 'tok-1',
          expires_at: Math.floor(Date.now() / 1000) + 300,
          user: {
            id: 'admin-2',
            email: 'admin2@example.com',
            user_metadata: { avatar_url: 'https://cdn.example.com/meta.png' },
          },
        },
      },
      error: null,
    });
    state.rpc.mockReturnValueOnce({
      maybeSingle: async () => ({
        data: { id: 'linked-2', email: 'admin2@example.com', name: 'Admin Two', role: 'ADMIN' },
        error: null,
      }),
    });

    await getLinkedProfileForCurrentUser();
    expect(getCachedUserProfile('admin-2')).toEqual({
      authUserId: 'admin-2',
      linkedProfileId: 'linked-2',
      role: 'ADMIN',
      name: 'Admin Two',
      avatarUrl: 'https://cdn.example.com/meta.png',
    });
  });

  it('caches valid access tokens in RAM, enforces 30s expiry buffer, and clears on sign-out', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    setCachedAuthSession({ access_token: 'fresh-token', expires_at: nowSec + 120 });
    expect(getCachedAccessToken()).toBe('fresh-token');

    setCachedAuthSession({ access_token: 'expiring-token', expires_at: nowSec + 20 });
    expect(getCachedAccessToken()).toBeNull();

    setCachedAuthSession({ access_token: 'fresh-token', expires_at: nowSec + 120 });
    clearMemoryProfileCache();
    expect(getCachedAccessToken()).toBeNull();
  });

  it('reads stored session from SecureStore without invoking supabase.auth.getSession and leaves expired access tokens gated', async () => {
    const expiredSec = Math.floor(Date.now() / 1000) - 3600;
    const storedSession = {
      access_token: 'expired-jwt',
      refresh_token: 'rt-1',
      expires_at: expiredSec,
      user: { id: 'u-1', email: 'client@example.com' },
    };
    state.secureGetItem.mockResolvedValueOnce(JSON.stringify(storedSession));

    const resolved = await getStoredSessionWithTimeout(500);
    expect(resolved).toEqual(storedSession);
    expect(state.secureGetItem).toHaveBeenCalledWith('sb-test-auth-token');
    expect(state.getSession).not.toHaveBeenCalled();
    expect(getCachedAccessToken()).toBeNull();

    state.secureGetItem.mockResolvedValueOnce('{broken');
    await expect(getStoredSessionWithTimeout(500)).resolves.toBeNull();
  });

  it('validates optimistic startup profile cache only when verification state is known for clients', () => {
    const session = { user: { id: 'client-1' } } as any;
    state.cached = JSON.stringify({ authUserId: 'client-1', linkedProfileId: 'p-1', role: 'CLIENT' });
    expect(getOptimisticStartupProfile(session)).toBeNull();

    state.cached = JSON.stringify({
      authUserId: 'client-1',
      linkedProfileId: 'p-1',
      role: 'CLIENT',
      verificationStatus: 'VERIFIED',
    });
    expect(getOptimisticStartupProfile(session)).toMatchObject({ linkedProfileId: 'p-1', role: 'CLIENT' });

    state.cached = JSON.stringify({ authUserId: 'admin-1', linkedProfileId: 'a-1', role: 'ADMIN' });
    expect(getOptimisticStartupProfile({ user: { id: 'admin-1' } } as any)).toMatchObject({
      linkedProfileId: 'a-1',
      role: 'ADMIN',
    });
  });

  it('distinguishes definitive auth errors from offline, timeout, and retryable fetch failures', () => {
    expect(isDefinitiveAuthError({ name: 'TimeoutError', message: 'timed out' })).toBe(false);
    expect(isDefinitiveAuthError({ name: 'AbortError', message: 'Aborted' })).toBe(false);
    expect(isDefinitiveAuthError({ name: 'AuthRetryableFetchError', message: 'Network request failed' })).toBe(false);
    expect(isDefinitiveAuthError({ status: 503, message: 'Service Unavailable' })).toBe(false);
    expect(isDefinitiveAuthError({ status: 429, message: 'Rate limited' })).toBe(false);

    expect(isDefinitiveAuthError({ code: 'invalid_grant', status: 400, message: 'Invalid Refresh Token' })).toBe(true);
    expect(isDefinitiveAuthError({ code: 'refresh_token_not_found', status: 400 })).toBe(true);
    expect(isDefinitiveAuthError({ code: 'session_not_found', status: 403 })).toBe(true);
    expect(isDefinitiveAuthError({ status: 401, message: 'Unauthorized' })).toBe(false);
    expect(isDefinitiveAuthError({ status: 400, message: 'Bad Request' })).toBe(false);
    expect(isDefinitiveAuthError({ status: 403, message: 'Forbidden' })).toBe(false);
  });

  it('runs id and email profile fallbacks in parallel when the linked-profile RPC is unavailable', async () => {
    state.rpc.mockReturnValueOnce({
      maybeSingle: async () => ({ data: null, error: { message: 'rpc missing' } }),
    });

    let resolveId!: (v: any) => void;
    let resolveEmail!: (v: any) => void;
    const eqMock = vi.fn(() => ({
      maybeSingle: () => new Promise((resolve) => { resolveId = resolve; }),
    }));
    const ilikeMock = vi.fn(() => ({
      limit: () => ({
        maybeSingle: () => new Promise((resolve) => { resolveEmail = resolve; }),
      }),
    }));
    state.from.mockImplementation(() => ({
      select: () => ({
        eq: eqMock,
        ilike: ilikeMock,
      }),
    }));

    const promise = getLinkedProfileForUser({ id: 'u-1', email: 'u1@example.com' });
    await vi.waitFor(() => {
      expect(eqMock).toHaveBeenCalledTimes(1);
      expect(ilikeMock).toHaveBeenCalledTimes(1);
    });

    resolveId({ data: null, error: null });
    resolveEmail({ data: { id: 'linked-by-email', role: 'CLIENT' }, error: null });
    await expect(promise).resolves.toEqual({ id: 'linked-by-email', role: 'CLIENT' });
  });

  it('keeps optimistic session on offline/transient refresh errors and signs out only on definitive auth failure', async () => {
    state.getSession.mockResolvedValueOnce({
      data: { session: null },
      error: { name: 'AuthRetryableFetchError', message: 'Network request failed' },
    });
    await expect(verifyStoredSessionInBackground()).resolves.toMatchObject({ status: 'transient_error' });
    expect(state.signOut).not.toHaveBeenCalled();

    state.getSession.mockResolvedValueOnce({
      data: { session: null },
      error: { code: 'invalid_grant', status: 400, message: 'Invalid Refresh Token' },
    });
    await expect(verifyStoredSessionInBackground()).resolves.toMatchObject({ status: 'auth_failed' });
    expect(state.signOut).toHaveBeenCalledWith({ scope: 'local' });

    const freshSession = { access_token: 'fresh-jwt', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u-1' } };
    state.getSession.mockResolvedValueOnce({ data: { session: freshSession }, error: null });
    await expect(verifyStoredSessionInBackground()).resolves.toEqual({ status: 'refreshed', session: freshSession });
    expect(getCachedAccessToken()).toBe('fresh-jwt');
  });
});
