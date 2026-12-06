import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const queryProcs = [
    'fetchDashboard',
    'fetchPayments',
    'fetchOrders',
    'fetchClients',
    'fetchReports',
    'fetchExpenses',
    'fetchReminders',
    'fetchRequests',
    'getClientAnalytics',
    'getShopeeImports',
    'getOrderDetails',
    'getSharedOrderDetails',
    'previewReceipt',
    'previewBulkReminders',
    'previewOrderSplit',
  ] as const;

  const adminQueries: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const proc of queryProcs) {
    adminQueries[proc] = vi.fn();
  }

  return {
    queryProcs,
    getSession: vi.fn(),
    dispatchMutate: vi.fn(),
    adminQueries,
    fetch: vi.fn(),
    capture: vi.fn(),
    progress: vi.fn(),
  };
});

vi.mock('../utils/supabase', () => ({
  supabase: { auth: { getSession: state.getSession } },
  expoSecureStorage: { getItem: vi.fn().mockResolvedValue(null) },
}));

vi.mock('../utils/authProfile', () => ({
  getCachedAccessToken: () => 'test-token',
  getSessionWithTimeout: vi.fn().mockResolvedValue({ access_token: 'test-token' }),
}));

vi.mock('../utils/posthog', () => ({
  posthog: { capture: state.capture },
}));

vi.mock('../utils/trpc', () => {
  const admin: Record<string, any> = {
    dispatch: { mutate: state.dispatchMutate },
    exportReport: { query: vi.fn() },
  };
  for (const proc of state.queryProcs) {
    admin[proc] = { query: state.adminQueries[proc] };
  }
  return {
    getTrpcHeaders: vi.fn().mockResolvedValue({ Authorization: 'Bearer test-token' }),
    trpcVanillaClient: { admin },
  };
});

vi.mock('../services/notificationService', () => ({
  fetchNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  clearNotification: vi.fn(),
}));

vi.mock('react-native', () => ({
  DeviceEventEmitter: { emit: state.progress },
}));

import { bulkMarkPaidInChunks, callAdminApi } from '../services/adminService';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('P2-1 & P2-9 adminService idempotency + query routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', state.fetch);
    state.getSession.mockResolvedValue({ data: { session: { access_token: 'test-token' } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('attaches a UUID operationKey on mutating calls, reuses caller operationKey, and omits it on reads', async () => {
    state.dispatchMutate.mockResolvedValue({ success: true });

    await callAdminApi('edit-order', { id: 'ord-1', itemName: 'Desk' });
    expect(state.dispatchMutate).toHaveBeenCalledTimes(1);
    const autoInput = state.dispatchMutate.mock.calls[0][0];
    expect(autoInput.action).toBe('edit-order');
    expect(autoInput.operationKey).toMatch(UUID_V4_RE);

    const callerUuid = '11111111-2222-4333-8444-555555555555';
    await callAdminApi('delete-order', { id: 'ord-1', operationKey: callerUuid });
    expect(state.dispatchMutate.mock.calls[1][0]).toEqual({
      action: 'delete-order',
      id: 'ord-1',
      operationKey: callerUuid,
    });

    await callAdminApi('update-setting', { key: 'x', operationKey: '   ' });
    expect(state.dispatchMutate.mock.calls[2][0].operationKey).toMatch(UUID_V4_RE);

    // Unmapped read action uses dispatch.mutate without operationKey
    await callAdminApi('get-system-metrics');
    expect(state.dispatchMutate.mock.calls[3][0]).toEqual({ action: 'get-system-metrics' });
    expect(state.dispatchMutate.mock.calls[3][0]).not.toHaveProperty('operationKey');
  });

  it('reuses the exact same operationKey across BUSY_RETRY', async () => {
    vi.useFakeTimers();
    state.dispatchMutate
      .mockResolvedValueOnce({ success: false, code: 'BUSY_RETRY' })
      .mockResolvedValueOnce({ success: true });

    const promise = callAdminApi('schedule-order', { itemName: 'Phone' });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toEqual({ success: true });

    expect(state.dispatchMutate).toHaveBeenCalledTimes(2);
    const firstKey = state.dispatchMutate.mock.calls[0][0].operationKey;
    const secondKey = state.dispatchMutate.mock.calls[1][0].operationKey;
    expect(firstKey).toMatch(UUID_V4_RE);
    expect(secondKey).toBe(firstKey);
  });

  it('sends a distinct UUID operationKey per chunk in bulkMarkPaidInChunks', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `pay-${i + 1}`);
    state.dispatchMutate.mockResolvedValue({ success: true, paid: [], skipped: [], failed: [] });

    const callerKey = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await bulkMarkPaidInChunks(ids, { chunkSize: 2, operationKey: callerKey });

    expect(state.dispatchMutate).toHaveBeenCalledTimes(3);
    const keys = state.dispatchMutate.mock.calls.map((c) => c[0].operationKey);
    expect(keys[0]).toBe(callerKey);
    expect(keys[1]).toMatch(UUID_V4_RE);
    expect(keys[2]).toMatch(UUID_V4_RE);
    expect(new Set(keys).size).toBe(3);
    expect(state.dispatchMutate.mock.calls.map((c) => c[0].chunkIndex)).toEqual([0, 1, 2]);
  });

  it.each([
    ['fetch-admin-dashboard', 'fetchDashboard', undefined],
    ['fetch-admin-payments', 'fetchPayments', { page: 2, pageSize: 8, ledgerFilter: 'unpaid' }],
    ['fetch-admin-orders', 'fetchOrders', { page: 1, status: 'active' }],
    ['fetch-admin-clients', 'fetchClients', { page: 1, searchQuery: 'ana' }],
    ['fetch-admin-reports', 'fetchReports', { allTime: true }],
    ['fetch-admin-expenses', 'fetchExpenses', undefined],
    ['fetch-admin-reminders', 'fetchReminders', undefined],
    ['fetch-admin-requests', 'fetchRequests', { status: 'PENDING' }],
    ['get-client-analytics', 'getClientAnalytics', { clientId: 'c-1' }],
    ['get-shopee-imports', 'getShopeeImports', undefined],
    ['get-order-details', 'getOrderDetails', { id: 'o-1' }],
    ['get-shared-order-details', 'getSharedOrderDetails', { id: 'o-2' }],
    ['preview-receipt', 'previewReceipt', { clientId: 'c-1', year: 2026, month: 12 }],
    ['preview-bulk-reminders', 'previewBulkReminders', { type: 'overdue' }],
    ['preview-order-split', 'previewOrderSplit', { orderId: 'o-1', participantUserIds: ['u-1'] }],
  ] as const)(
    'routes %s to trpcVanillaClient.admin.%s.query without dispatch.mutate',
    async (action, procName, payload) => {
      state.adminQueries[procName].mockResolvedValueOnce({ success: true, procName });

      const result = await callAdminApi(action, payload ?? {});
      expect(result).toEqual({ success: true, procName });
      expect(state.dispatchMutate).not.toHaveBeenCalled();

      if (payload === undefined) {
        expect(state.adminQueries[procName]).toHaveBeenCalledWith();
      } else {
        expect(state.adminQueries[procName]).toHaveBeenCalledWith(payload);
      }
    },
  );

  it('forwards AbortSignal to query procedures and falls back to dispatch.mutate on NOT_FOUND', async () => {
    const controller = new AbortController();
    state.adminQueries.fetchClients.mockRejectedValueOnce({ data: { code: 'NOT_FOUND' } });
    state.dispatchMutate.mockResolvedValueOnce({ success: true, clients: [] });

    const res = await callAdminApi('fetch-admin-clients', { page: 1 }, { signal: controller.signal });
    expect(res).toEqual({ success: true, clients: [] });
    expect(state.adminQueries.fetchClients).toHaveBeenCalledWith({ page: 1 }, { signal: controller.signal });
    expect(state.dispatchMutate).toHaveBeenCalledWith(
      { action: 'fetch-admin-clients', page: 1 },
      { signal: controller.signal },
    );
    expect(state.fetch).not.toHaveBeenCalled();
  });

  it('skips REST fallback when query procedure fails with UNAUTHORIZED or AbortError', async () => {
    state.adminQueries.fetchOrders.mockRejectedValueOnce({
      data: { httpStatus: 401, code: 'UNAUTHORIZED' },
      message: 'Unauthorized',
    });
    expect(await callAdminApi('fetch-admin-orders', { page: 1 })).toEqual({
      success: false,
      error: 'Unauthorized',
    });
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.dispatchMutate).not.toHaveBeenCalled();
  });
});
