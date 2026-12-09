import Module from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const moduleExtensions = (Module as unknown as { _extensions?: Record<string, any> })._extensions;
if (moduleExtensions && !moduleExtensions['.ttf']) {
  moduleExtensions['.ttf'] = () => {};
}

const state = vi.hoisted(() => ({
  getSession: vi.fn(),
  dispatch: vi.fn(),
  fetch: vi.fn(),
  capture: vi.fn(),
  emit: vi.fn(),
  invalidateQueries: vi.fn().mockResolvedValue(undefined),
  cachedProfileRaw: null as string | null,
  splashHide: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: { getSession: state.getSession },
    rpc: vi.fn(),
    from: vi.fn(),
  }),
}));

vi.mock('../utils/supabase', () => ({
  supabase: { auth: { getSession: state.getSession } },
  expoSecureStorage: { getItem: vi.fn().mockResolvedValue(null) },
}));

vi.mock('../utils/authProfile', () => ({
  getCachedAccessToken: () => 'test-token',
  getSessionWithTimeout: vi.fn().mockResolvedValue({ access_token: 'test-token' }),
  getCachedUserProfile: () =>
    state.cachedProfileRaw ? JSON.parse(state.cachedProfileRaw) : null,
}));

vi.mock('../utils/posthog', () => ({
  posthog: { capture: state.capture },
}));

vi.mock('../utils/trpc', () => ({
  trpc: {
    createClient: () => ({}),
    Provider: ({ children }: any) => children,
  },
  getTrpcHeaders: vi.fn().mockResolvedValue({ Authorization: 'Bearer test-token' }),
  fetchWithTimeout: vi.fn(),
  trpcVanillaClient: {
    admin: {
      dispatch: { mutate: state.dispatch },
      exportReport: { query: vi.fn() },
    },
  },
}));

vi.mock('../services/notificationService', () => ({
  fetchNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  clearNotification: vi.fn(),
}));

vi.mock('../utils/queryClient', () => ({
  queryClient: { invalidateQueries: state.invalidateQueries },
}));

vi.mock('react-native', () => ({
  DeviceEventEmitter: { emit: state.emit },
  View: 'View',
  StyleSheet: { absoluteFill: {} },
  Platform: { OS: 'android', select: (o: any) => o.android ?? o.default },
}));

import NetInfo from '@react-native-community/netinfo';
import { onlineManager } from '@tanstack/react-query';
import { offlineQueue } from '../core/network/offlineQueue';
import {
  initNetworkMonitor,
  isRetryableNetworkError,
  TimeoutError,
} from '../utils/networkResilience';
import {
  callAdminApi,
  flushOfflineAdminQueue,
  isQueueableAdminAction,
  runOptimisticMarkPaidAction,
} from '../services/adminService';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('P3-4 adminService offline queue & reconnect flush', () => {
  let stopNetMonitor: (() => void) | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', state.fetch);
    state.getSession.mockResolvedValue({ data: { session: { access_token: 'test-token' } } });
    onlineManager.setOnline(true);
    offlineQueue.setOfflineState(false);
    offlineQueue.clearDroppedItems();
    await offlineQueue.clearQueue();
  });

  afterEach(() => {
    stopNetMonitor?.();
    stopNetMonitor = undefined;
    onlineManager.setOnline(true);
    offlineQueue.setOfflineState(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('enqueues safe queueable writes with UUID operationKey when NetInfo is offline without network calls', async () => {
    vi.spyOn(NetInfo, 'fetch').mockResolvedValueOnce({
      isConnected: false,
      isInternetReachable: false,
    } as any);
    stopNetMonitor = initNetworkMonitor();
    await Promise.resolve();
    await Promise.resolve();

    const res = await callAdminApi('mark-payment-paid', { id: 'pay-offline-1' });
    expect(res).toMatchObject({
      success: true,
      queued: true,
      offline: true,
    });
    expect(res.operationKey).toMatch(UUID_RE);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.fetch).not.toHaveBeenCalled();

    const queued = offlineQueue.getQueueSync();
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe('admin-action');
    expect(queued[0].action).toBe('mark-payment-paid');
    expect(queued[0].body).toEqual({
      id: 'pay-offline-1',
      operationKey: res.operationKey,
    });
  });

  it('enqueues safe write on Network request failed unreachable error preserving exact operationKey', async () => {
    state.dispatch.mockRejectedValueOnce(new TypeError('Network request failed'));
    state.fetch.mockRejectedValueOnce(new TypeError('Network request failed'));

    const res = await callAdminApi('edit-order', {
      orderId: 'ord-9',
      itemName: 'Monitor',
      expectedRevision: 3,
    });

    expect(res).toMatchObject({ success: true, queued: true, offline: true });
    expect(res.operationKey).toMatch(UUID_RE);

    const dispatchedKey = state.dispatch.mock.calls[0][0].operationKey;
    expect(res.operationKey).toBe(dispatchedKey);
    expect(offlineQueue.getQueueSync()[0].body.operationKey).toBe(dispatchedKey);
  });

  it('does not enqueue reads or unsafe/bulk writes offline', async () => {
    expect(isQueueableAdminAction('fetch-admin-dashboard')).toBe(false);
    expect(isQueueableAdminAction('delete-client')).toBe(false);
    expect(isQueueableAdminAction('bulk-mark-paid')).toBe(false);
    expect(isQueueableAdminAction('mark-payment-paid')).toBe(true);

    offlineQueue.setOfflineState(true);
    state.dispatch.mockRejectedValueOnce(new TypeError('Network request failed'));
    state.fetch.mockRejectedValueOnce(new TypeError('Network request failed'));

    const unsafeRes = await callAdminApi('delete-client', { id: 'c-1' });
    expect(unsafeRes.success).toBe(false);
    expect(offlineQueue.getQueueSync()).toHaveLength(0);
  });

  it('keeps optimistic UI state in runOptimisticMarkPaidAction when queued offline', async () => {
    offlineQueue.setOfflineState(true);
    const rollback = vi.fn();
    const invalidate = vi.fn();

    const outcome = await runOptimisticMarkPaidAction({
      action: 'mark-payment-paid',
      paymentId: 'pay-opt-1',
      applyOptimistic: async () => rollback,
      invalidate,
      successMessage: 'Payment marked as cleared.',
      failureMessage: 'Failed.',
    });

    expect(outcome).toMatchObject({
      status: 'success',
      queued: true,
      title: 'Queued Offline',
    });
    expect(rollback).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(offlineQueue.getQueueSync()).toHaveLength(1);
  });

  it('auto-flushes on NetInfo reconnect, preserves UUID operationKey across retries, and invalidates admin queries', async () => {
    vi.spyOn(NetInfo, 'fetch').mockResolvedValueOnce({
      isConnected: false,
      isInternetReachable: false,
    } as any);
    stopNetMonitor = initNetworkMonitor();
    await Promise.resolve();
    await Promise.resolve();

    const callerUuid = '11111111-2222-4333-8444-555555555555';
    await callAdminApi('mark-payment-paid', { id: 'pay-1', operationKey: callerUuid });
    expect(offlineQueue.getQueueSync()).toHaveLength(1);

    // First reconnect attempt hits TimeoutError (UncertainResultError) -> retained with same key
    state.dispatch.mockRejectedValueOnce(new TimeoutError('trpc.fetch timed out after 18000ms'));
    (NetInfo as any).__triggerChange({ isConnected: true, isInternetReachable: true });
    await vi.waitFor(() => expect(state.dispatch).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(offlineQueue.getStatus().isSyncing).toBe(false));

    expect(offlineQueue.getQueueSync()).toHaveLength(1);
    expect(offlineQueue.getQueueSync()[0].body.operationKey).toBe(callerUuid);
    expect(offlineQueue.getQueueSync()[0].retryCount).toBe(1);

    // Subsequent reconnect succeeds with the exact same operationKey
    (NetInfo as any).__triggerChange({ isConnected: false, isInternetReachable: false });
    state.dispatch.mockResolvedValueOnce({ success: true });
    (NetInfo as any).__triggerChange({ isConnected: true, isInternetReachable: true });
    await vi.waitFor(() => expect(offlineQueue.getQueueSync()).toHaveLength(0));

    expect(state.dispatch).toHaveBeenCalledTimes(2);
    expect(state.dispatch.mock.calls[0][0].operationKey).toBe(callerUuid);
    expect(state.dispatch.mock.calls[1][0].operationKey).toBe(callerUuid);
    expect(state.invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it('drops & surfaces permanent 4xx / CONFLICT / UNAUTHORIZED errors instead of retrying endlessly', async () => {
    const conflictKey = '22222222-3333-4444-8555-666666666666';
    const unauthKey = '33333333-4444-4555-8666-777777777777';

    await offlineQueue.enqueueAdminAction('edit-order', {
      orderId: 'ord-1',
      operationKey: conflictKey,
    });
    await offlineQueue.enqueueAdminAction('mark-payment-paid', {
      id: 'pay-2',
      operationKey: unauthKey,
    });

    // 1st fails with HTTP 409 CONFLICT via REST fallback; 2nd fails with tRPC UNAUTHORIZED
    state.dispatch
      .mockRejectedValueOnce(new Error('Transport unavailable'))
      .mockRejectedValueOnce({ data: { httpStatus: 401, code: 'UNAUTHORIZED' }, message: 'Unauthorized' });
    state.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'CONFLICT', error: 'Stale revision' }), { status: 409 }),
    );

    const flushRes = await flushOfflineAdminQueue();
    expect(flushRes.dropped).toBe(2);
    expect(flushRes.remaining).toBe(0);
    expect(offlineQueue.getQueueSync()).toHaveLength(0);
    expect(flushRes.droppedItems.map((d) => d.reason)).toEqual(['conflict', 'unauthorized']);

    expect(state.capture).toHaveBeenCalledWith('admin_write_failed', {
      action: 'edit-order',
      reason: 'offline_conflict',
    });
    expect(state.capture).toHaveBeenCalledWith('admin_write_failed', {
      action: 'mark-payment-paid',
      reason: 'offline_unauthorized',
    });
    expect(state.emit).toHaveBeenCalledWith(
      'SHOW_PREMIUM_ALERT',
      expect.objectContaining({ title: 'Offline Sync Needs Attention' }),
    );
  });

  it('classifies CONFLICT and wrapped 4xx causes as non-retryable in networkResilience', () => {
    expect(isRetryableNetworkError({ code: 'CONFLICT' })).toBe(false);
    expect(isRetryableNetworkError({ data: { code: 'CONFLICT' } })).toBe(false);
    expect(isRetryableNetworkError({ cause: { status: 409 } })).toBe(false);
    expect(isRetryableNetworkError({ code: 'BUSY_RETRY' })).toBe(true);
  });
});

describe('P3-6 mobile cold-start telemetry (App.tsx)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T09:00:00.000Z'));

    vi.doMock('react-native-gesture-handler', () => ({ GestureHandlerRootView: 'GestureHandlerRootView' }));
    vi.doMock('react-native-safe-area-context', () => ({ SafeAreaProvider: 'SafeAreaProvider' }));
    vi.doMock('react-native-paper', () => ({ PaperProvider: 'PaperProvider', MD3DarkTheme: { colors: {} } }));
    vi.doMock('@tanstack/react-query-persist-client', () => ({ PersistQueryClientProvider: 'PersistQueryClientProvider' }));
    vi.doMock('posthog-react-native', () => ({ PostHogProvider: 'PostHogProvider' }));
    vi.doMock('expo-splash-screen', () => ({
      preventAutoHideAsync: vi.fn().mockResolvedValue(undefined),
      hideAsync: state.splashHide,
    }));
    vi.doMock('expo-font', () => ({ isLoaded: () => true, loadAsync: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('react-native-screens', () => ({ enableFreeze: vi.fn() }));
    vi.doMock('@expo-google-fonts/outfit/400Regular/Outfit_400Regular.ttf', () => ({}));
    vi.doMock('@expo-google-fonts/outfit/600SemiBold/Outfit_600SemiBold.ttf', () => ({}));
    vi.doMock('@expo-google-fonts/outfit/700Bold/Outfit_700Bold.ttf', () => ({}));
    vi.doMock('@expo-google-fonts/plus-jakarta-sans/400Regular/PlusJakartaSans_400Regular.ttf', () => ({}));
    vi.doMock('@expo-google-fonts/plus-jakarta-sans/600SemiBold/PlusJakartaSans_600SemiBold.ttf', () => ({}));
    vi.doMock('@expo-google-fonts/plus-jakarta-sans/700Bold/PlusJakartaSans_700Bold.ttf', () => ({}));
    vi.doMock('../utils/queryPersister', () => ({
      clientPersister: {},
      getQueryCacheBuster: () => '1.0.0',
      shouldDehydrateQuery: () => false,
    }));
    vi.doMock('../context/ProgressContext', () => ({ ProgressProvider: 'ProgressProvider' }));
    vi.doMock('../context/ImpersonationContext', () => ({ ImpersonationProvider: 'ImpersonationProvider' }));
    vi.doMock('../navigation/AppNavigator', () => ({ default: 'AppNavigator' }));
    vi.doMock('../components/AppUpdateGate', () => ({ default: 'AppUpdateGate' }));
    vi.doMock('../components/GlobalPremiumAlert', () => ({ default: 'GlobalPremiumAlert' }));
    vi.doMock('../components/GlobalProgressBar', () => ({ default: 'GlobalProgressBar' }));
    vi.doMock('../components/NetworkStatusBanner', () => ({ default: 'NetworkStatusBanner' }));
    vi.doMock('../components/RootErrorBoundary', () => ({ default: 'RootErrorBoundary' }));
    vi.doMock('../components/PrivacyCurtain', () => ({ default: 'PrivacyCurtain' }));
    vi.doMock('../components/AnimatedSplashScreen', () => ({ default: 'AnimatedSplashScreen' }));
    vi.doMock('../hooks/useNetworkReconciliation', () => ({ useNetworkReconciliation: vi.fn() }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits app_cold_start_ms once per launch when interactive layout is ready and ignores PostHog errors', async () => {
    const appMod = await import('../../App');

    // Before interactive layout renders (e.g. splash still covering UI), do not emit
    expect(appMod.reportColdStartIfReady(false, false)).toBeNull();
    expect(state.capture).not.toHaveBeenCalled();

    vi.advanceTimersByTime(420);
    const measured = appMod.reportColdStartIfReady(true, true);
    expect(measured).toBe(420);
    expect(state.capture).toHaveBeenCalledTimes(1);
    expect(state.capture).toHaveBeenCalledWith('app_cold_start_ms', {
      duration_ms: 420,
      cached: true,
    });

    // Subsequent triggers are strictly no-ops (once per launch)
    vi.advanceTimersByTime(500);
    expect(appMod.reportColdStartIfReady(true, true)).toBeNull();
    expect(state.capture).toHaveBeenCalledTimes(1);
  });

  it('is fail-safe when posthog.capture throws', async () => {
    state.capture.mockImplementationOnce(() => {
      throw new Error('PostHog unavailable');
    });
    const appMod = await import('../../App');
    vi.advanceTimersByTime(250);
    expect(() => appMod.reportColdStartIfReady(true, false)).not.toThrow();
    expect(state.capture).toHaveBeenCalledWith('app_cold_start_ms', {
      duration_ms: 250,
      cached: false,
    });
  });
});
