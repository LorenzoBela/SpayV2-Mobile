import type { Session, User } from '@supabase/supabase-js';

import { supabase, expoSecureStorage } from './supabase';
import * as supabaseNamespace from './supabase';
import { storage } from './queryPersister';
import { withDeadline } from './networkResilience';

export type LinkedProfile = {
  id: string;
  email: string | null;
  name?: string | null;
  role?: string | null;
  mobile_number?: string | null;
  verification_status?: string | null;
  verification_notes?: string | null;
  avatar_url?: string | null;
  avatarUrl?: string | null;
};

export function getClientAvatarUrl(
  item: { avatar_url?: string | null; avatarUrl?: string | null; avatar?: string | null; name?: string | null; full_name?: string | null; email?: string | null } | null | undefined,
  fallbackName?: string,
  size = 120
): string {
  const url = item?.avatar_url || item?.avatarUrl || item?.avatar;
  if (url && typeof url === 'string' && url.trim().length > 0 && !url.includes('undefined') && !url.includes('null')) {
    return url.trim();
  }
  const name = fallbackName || item?.name || item?.full_name || item?.email || '?';
  return `https://ui-avatars.com/api/?name=${encodeURIComponent(name)}&background=ee4d2d&color=fff&size=${size}&bold=true`;
}

export type CachedUserProfile = {
  authUserId?: string;
  role: string;
  linkedProfileId: string;
  verificationStatus?: string | null;
  verificationNotes?: string | null;
  theme?: string;
  name?: string | null;
  avatarUrl?: string | null;
};

export function getCachedUserProfile(authUserId?: string): CachedUserProfile | null {
  try {
    const raw = storage.getString('cached_user_profile');
    if (raw) {
      const cached = JSON.parse(raw);
      if (authUserId && (cached?.authUserId !== authUserId ||
        !cached?.linkedProfileId || !['ADMIN', 'CLIENT'].includes(cached?.role))) return null;
      return cached;
    }
  } catch (e) {
    console.warn('[AuthProfile] Failed to read cached_user_profile from MMKV:', e);
  }
  return null;
}

export function setCachedUserProfile(cached: CachedUserProfile): void {
  try {
    storage.set('cached_user_profile', JSON.stringify(cached));
  } catch (e) {
    console.warn('[AuthProfile] Failed to write cached_user_profile to MMKV:', e);
  }
}

const PROFILE_SELECT = 'id, email, name, role, mobile_number, verification_status, verification_notes';

const pendingProfiles = new Map<string, Promise<LinkedProfile | null>>();

function withAbortSignal<T>(query: T, signal?: AbortSignal): T {
  if (signal && query && typeof (query as any).abortSignal === 'function') {
    return (query as any).abortSignal(signal);
  }
  return query;
}

type CachedAuthSession = {
  accessToken: string;
  expiresAtMs: number;
};

let cachedAuthSession: CachedAuthSession | null = null;

/** Updates the synchronous RAM session cache used by hot-path request headers. */
export function setCachedAuthSession(
  session: Pick<Session, 'access_token' | 'expires_at'> | null | undefined,
): void {
  if (!session?.access_token) {
    cachedAuthSession = null;
    return;
  }
  const expiresAtMs =
    typeof session.expires_at === 'number' && Number.isFinite(session.expires_at)
      ? session.expires_at * 1000
      : 0;
  cachedAuthSession = {
    accessToken: session.access_token,
    expiresAtMs,
  };
}

/** Returns the cached bearer token synchronously if valid for at least `minTtlMs`. */
export function getCachedAccessToken(minTtlMs = 30_000): string | null {
  if (!cachedAuthSession?.accessToken) return null;
  if (cachedAuthSession.expiresAtMs - minTtlMs > Date.now()) {
    return cachedAuthSession.accessToken;
  }
  return null;
}

/** Reads the Supabase session under a hard deadline so storage stalls never hang startup. */
export async function getSessionWithTimeout(
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<Session | null> {
  return withDeadline(
    async () => {
      const res = await supabase.auth.getSession();
      if (res?.error && !res?.data?.session) {
        throw res.error;
      }
      const session = res?.data?.session ?? null;
      setCachedAuthSession(session);
      return session;
    },
    timeoutMs,
    signal,
    'auth.getSession',
  );
}

const DEFAULT_AUTH_STORAGE_KEY = 'sb-drzqsptxeqsgnkythenv-auth-token';

function isValidStoredSession(value: unknown): value is Session {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, any>;
  return (
    typeof record.access_token === 'string' &&
    record.access_token.length > 0 &&
    typeof record.refresh_token === 'string' &&
    typeof record.expires_at === 'number' &&
    typeof record.user?.id === 'string' &&
    record.user.id.length > 0
  );
}

/** Reads the persisted session from SecureStore without acquiring GoTrue's network refresh lock. */
export async function getStoredSessionWithTimeout(
  timeoutMs = 1500,
  signal?: AbortSignal,
): Promise<Session | null> {
  const storageKey =
    (supabaseNamespace as Record<string, any>).SUPABASE_AUTH_STORAGE_KEY ||
    DEFAULT_AUTH_STORAGE_KEY;
  if (typeof expoSecureStorage?.getItem !== 'function') return null;

  return withDeadline(
    async () => {
      const raw = await expoSecureStorage.getItem(storageKey);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        if (!isValidStoredSession(parsed)) return null;
        setCachedAuthSession(parsed);
        return parsed;
      } catch {
        return null;
      }
    },
    timeoutMs,
    signal,
    'auth.getStoredSession',
  );
}

/** Returns matching MMKV cached profile only when the stored session already covers screening state. */
export function getOptimisticStartupProfile(session: Session | null): CachedUserProfile | null {
  if (!session?.user?.id) return null;
  const cached = getCachedUserProfile(session.user.id);
  if (!cached) return null;
  if (cached.role !== 'ADMIN' && cached.verificationStatus == null) return null;
  return cached;
}

const DEFINITIVE_AUTH_CODES = new Set([
  'invalid_grant',
  'refresh_token_not_found',
  'invalid_refresh_token',
  'refresh_token_already_used',
  'session_not_found',
  'session_expired',
  'user_not_found',
  'user_banned',
  'bad_jwt',
]);

/** True only for non-retryable auth rejections; offline/network/timeout errors return false. */
export function isDefinitiveAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, any>;
  const name = String(record.name || '');
  const code = String(record.code || '').toLowerCase();
  const message = String(record.message || '').toLowerCase();

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    name === 'AuthRetryableFetchError' ||
    record.isAuthRetryableFetchError === true
  ) {
    return false;
  }

  if (
    message.includes('network request failed') ||
    message.includes('failed to fetch') ||
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('offline') ||
    message.includes('econn')
  ) {
    return false;
  }

  const status =
    typeof record.status === 'number'
      ? record.status
      : typeof record.statusCode === 'number'
        ? record.statusCode
        : undefined;
  if (status === 408 || status === 429 || (typeof status === 'number' && status >= 500)) {
    return false;
  }

  if (DEFINITIVE_AUTH_CODES.has(code)) return true;
  if (
    message.includes('invalid refresh token') ||
    message.includes('refresh token not found') ||
    message.includes('refresh_token_not_found') ||
    message.includes('invalid_grant') ||
    message.includes('session_not_found') ||
    message.includes('user not found') ||
    message.includes('user from sub claim in jwt does not exist')
  ) {
    return true;
  }

  // A bare 400/401/403 is not proof the session is gone (e.g. a concurrent refresh); keep the session.
  return false;
}

export type BackgroundSessionRefreshResult =
  | { status: 'refreshed'; session: Session }
  | { status: 'signed_out' }
  | { status: 'aborted' }
  | { status: 'auth_failed'; error: unknown }
  | { status: 'transient_error'; error: unknown };

/** Refreshes/verifies a stored session in background; signs out locally only on definitive auth failure. */
export async function verifyStoredSessionInBackground(
  signal?: AbortSignal,
  timeoutMs = 5000,
): Promise<BackgroundSessionRefreshResult> {
  try {
    const freshSession = await getSessionWithTimeout(timeoutMs, signal);
    if (signal?.aborted) return { status: 'aborted' };
    if (!freshSession) return { status: 'signed_out' };
    return { status: 'refreshed', session: freshSession };
  } catch (error: any) {
    if (signal?.aborted || error?.name === 'AbortError') {
      return { status: 'aborted' };
    }
    if (isDefinitiveAuthError(error)) {
      clearMemoryProfileCache();
      await supabase.auth.signOut?.({ scope: 'local' }).catch(() => {});
      return { status: 'auth_failed', error };
    }
    return { status: 'transient_error', error };
  }
}

export function getLinkedProfileForUser(
  user: Pick<User, 'id' | 'email'>,
  options?: { signal?: AbortSignal; force?: boolean },
): Promise<LinkedProfile | null> {
  if (options?.signal?.aborted) {
    return withDeadline(
      () => Promise.resolve(null),
      6000,
      options.signal,
      'authProfile.getLinkedProfileForUser',
    );
  }
  const key = JSON.stringify([user.id, user.email ?? null]);
  if (options?.force) {
    pendingProfiles.delete(key);
  }
  const pending = pendingProfiles.get(key);
  if (pending) {
    return options?.signal
      ? withDeadline(() => pending, Infinity, options.signal, 'authProfile.getLinkedProfileForUser')
      : pending;
  }
  const request = withDeadline(
    (deadlineSignal) => lookupLinkedProfile(user, deadlineSignal),
    6000,
    options?.signal,
    'authProfile.getLinkedProfileForUser',
  ).finally(() => {
    if (pendingProfiles.get(key) === request) pendingProfiles.delete(key);
  });
  pendingProfiles.set(key, request);
  return request;
}

async function lookupLinkedProfile(
  user: Pick<User, 'id' | 'email'>,
  signal?: AbortSignal,
): Promise<LinkedProfile | null> {
  const { data: linkedProfile, error: rpcError } = await withAbortSignal(
    supabase.rpc('get_current_linked_profile'),
    signal,
  ).maybeSingle();

  if (rpcError) {
    if (signal?.aborted) throw rpcError;
    console.warn('[AuthProfile] Linked profile RPC unavailable, falling back to direct profile lookup:', rpcError.message);
  } else if (linkedProfile) {
    return linkedProfile as LinkedProfile;
  }

  const byIdPromise = withAbortSignal(
    supabase
      .from('profiles')
      .select(PROFILE_SELECT)
      .eq('id', user.id),
    signal,
  ).maybeSingle();

  const byEmailPromise = user.email
    ? withAbortSignal(
        supabase
          .from('profiles')
          .select(PROFILE_SELECT)
          .ilike('email', user.email)
          .limit(1),
        signal,
      ).maybeSingle()
    : null;

  const [idRes, emailRes] = await Promise.all([
    byIdPromise,
    byEmailPromise ?? Promise.resolve(null),
  ]);

  if (idRes?.data) return idRes.data;
  if (idRes?.error) throw idRes.error;
  if (emailRes?.data) return emailRes.data;
  if (emailRes?.error) throw emailRes.error;
  return null;
}

let memoryProfileCache: { userId: string; profile: LinkedProfile | null; profileId: string; timestamp: number } | null = null;
let profileCacheGeneration = 0;

export function primeCurrentUserProfile(userId: string, profile: LinkedProfile | null): void {
  memoryProfileCache = { userId, profile, profileId: profile?.id || userId, timestamp: Date.now() };
}

export function clearMemoryProfileCache(): void {
  profileCacheGeneration += 1;
  pendingProfiles.clear();
  memoryProfileCache = null;
  cachedAuthSession = null;
}

export async function getLinkedProfileForCurrentUser() {
  try {
    const raw = await expoSecureStorage.getItem('impersonated_user');
    if (raw) {
      const imp = JSON.parse(raw);
      if (imp?.id) {
        const profile = await getLinkedProfileForUser({ id: imp.id, email: imp.email });
        return {
          user: {
            id: imp.id,
            email: imp.email,
            user_metadata: {
              full_name: imp.name,
              name: imp.name,
              avatar_url: imp.avatarUrl || null,
              picture: imp.avatarUrl || null,
            },
          } as any,
          profile: profile || {
            id: imp.id,
            email: imp.email,
            name: imp.name,
            role: 'CLIENT',
            mobile_number: null,
            avatar_url: imp.avatarUrl || null,
            avatarUrl: imp.avatarUrl || null,
          },
          profileId: imp.id,
        };
      }
    }
  } catch (e) {
    // Fall back to default session user
  }

  let session = await getSessionWithTimeout(5000);

  if (session && session.expires_at) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (session.expires_at <= nowSec) {
      try {
        const { data: { session: refreshed } } = await withDeadline(
          () => supabase.auth.refreshSession(),
          5000,
          undefined,
          'auth.refreshSession',
        );
        if (refreshed) {
          session = refreshed;
          setCachedAuthSession(refreshed);
        }
      } catch (refreshErr) {
        console.warn('[AuthProfile] Failed to refresh expired session:', refreshErr);
      }
    }
  }

  const user = session?.user || null;

  if (!user) {
    memoryProfileCache = null;
    return { user: null, profile: null, profileId: null };
  }

  if (memoryProfileCache && memoryProfileCache.userId === user.id && Date.now() - memoryProfileCache.timestamp < 5 * 60_000) {
    return {
      user,
      profile: memoryProfileCache.profile,
      profileId: memoryProfileCache.profileId,
    };
  }

  const generation = profileCacheGeneration;
  const profile = await getLinkedProfileForUser(user);
  const profileId = profile?.id || user.id;

  if (generation !== profileCacheGeneration) return { user: null, profile: null, profileId: null };
  primeCurrentUserProfile(user.id, profile);

  if (profile) {
    const existingCache = getCachedUserProfile(user.id);
    setCachedUserProfile({
      authUserId: user.id,
      role: profile.role || 'CLIENT',
      linkedProfileId: profileId,
      ...(existingCache?.theme ? { theme: existingCache.theme } : {}),
      name: profile.name ?? user.user_metadata?.full_name ?? user.user_metadata?.name ?? null,
      avatarUrl:
        profile.avatar_url ??
        profile.avatarUrl ??
        user.user_metadata?.avatar_url ??
        user.user_metadata?.picture ??
        null,
    });
  }

  return {
    user,
    profile,
    profileId,
  };
}
