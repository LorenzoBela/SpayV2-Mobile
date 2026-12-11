import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  clientOptions: null as any,
  getSession: vi.fn(),
  storageGet: vi.fn(),
  dispatch: vi.fn(),
  queryDispatch: vi.fn(),
  exportReport: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  fetch: vi.fn(),
  widgetUpdate: vi.fn(),
  progress: vi.fn(),
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: (_url: string, _key: string, options: unknown) => {
    state.clientOptions = options;
    return { auth: { getSession: state.getSession }, rpc: (...args: any[]) => {
      const result = state.rpc(...args);
      result.abortSignal = () => result;
      return result;
    }, from: state.from };
  },
}));
vi.mock('expo-secure-store', () => ({ getItemAsync: state.storageGet }));
vi.mock('@trpc/react-query', () => ({ createTRPCReact: () => ({}) }));
vi.mock('@trpc/client', () => ({
  httpBatchLink: (options: unknown) => options,
  httpLink: (options: unknown) => options,
  splitLink: (options: unknown) => options,
  createTRPCClient: () => ({ admin: {
    dispatch: { query: state.queryDispatch, mutate: state.dispatch },
    exportReport: { query: state.exportReport },
  } }),
}));
vi.mock('../utils/posthog', () => ({
  posthog: { capture: vi.fn() },
}));
vi.mock('../services/notificationService', () => ({
  fetchNotifications: vi.fn(), markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(), clearNotification: vi.fn(),
}));
vi.mock('../utils/queryPersister', () => ({ storage: { getString: () => null, set: vi.fn() } }));
vi.mock('../utils/queryClient', () => ({ queryClient: { fetchQuery: (options: any) => options.queryFn(), getQueryCache: () => ({ getAll: () => [] }) } }));
vi.mock('../utils/authProfile', () => ({
  getLinkedProfileForCurrentUser: async () => ({ user: { id: 'client-1' }, profileId: 'client-1', profile: { name: 'Client', role: 'client' } }),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { SpayWidgetModule: { updateWidgetData: state.widgetUpdate } },
  DeviceEventEmitter: { emit: state.progress },
}));
vi.mock('@react-native-community/netinfo', () => ({ default: { fetch: async () => ({ isConnected: true }) } }));

import { getTrpcHeaders, setCachedImpersonatedUserId } from '../utils/trpc';
import {
  callAdminApi,
  fetchAdminActionOrThrow,
  fetchAdminClients,
  fetchAdminDashboardOrThrow,
  fetchOrderItemSuggestions,
  getExportLedgerCsv,
} from '../services/adminService';
import { getAdminIponData } from '../services/iponService';
import { syncWidgetData } from '../utils/widgetSync';
import { SPLIT_READER_UPGRADE_CODE } from '../utils/split-reader-contract';

describe('split reader transport integration', () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', state.fetch);
    state.getSession.mockResolvedValue({ data: { session: { access_token: 'test-token', user: { id: 'client-1', user_metadata: {} } } } });
    state.storageGet.mockResolvedValue(null);
    state.dispatch.mockRejectedValue(new Error('Transport unavailable'));
    state.exportReport.mockRejectedValue(new Error('Transport unavailable'));
    setCachedImpersonatedUserId(null);
    state.rpc.mockResolvedValue({ data: [{ credit_limit_total: 9000, unpaid_amount_total: 3000 }], error: null });
    state.from.mockImplementation(() => {
      const response = { data: [], error: null };
      const query: any = { then: (resolve: any) => Promise.resolve(response).then(resolve) };
      for (const method of ['select', 'eq', 'in', 'is', 'order', 'limit', 'abortSignal']) query[method] = () => query;
      return query;
    });
  });

  it('declares compatibility for direct Supabase while preserving native auth options', () => {
    expect(state.clientOptions.global.headers['x-spay-split-reader']).toBe('1');
    expect(state.clientOptions.auth.persistSession).toBe(true);
    expect(state.clientOptions.auth.storage).toBeDefined();
  });

  it('sends admin reads through the mutation procedure without a failed GET or REST retry', async () => {
    state.dispatch.mockResolvedValueOnce({ success: true });
    expect(await callAdminApi('fetch-admin-dashboard')).toEqual({ success: true });
    expect(state.dispatch).toHaveBeenCalledWith({ action: 'fetch-admin-dashboard' });
    expect(state.queryDispatch).not.toHaveBeenCalled();
    expect(state.fetch).not.toHaveBeenCalled();
  });

  it('preserves authenticated and impersonation headers alongside compatibility', async () => {
    setCachedImpersonatedUserId('target-client');
    expect(await getTrpcHeaders()).toEqual({
      Authorization: 'Bearer test-token', 'x-impersonate-user-id': 'target-client', 'x-spay-split-reader': '1',
    });
    state.getSession.mockResolvedValue({ data: { session: null } });
    setCachedImpersonatedUserId(null);
    expect(await getTrpcHeaders()).toEqual({ Authorization: '', 'x-spay-split-reader': '1' });
  });

  it('uses a quiet, cancellable suggestions request without fallback on denial', async () => {
    setCachedImpersonatedUserId('target-client');
    state.fetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    const { signal } = new AbortController();

    expect(await fetchOrderItemSuggestions('phone', 'test-token', signal)).toBeUndefined();
    expect(state.fetch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/admin\/orders\/item-suggestions$/), {
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer test-token',
        'x-impersonate-user-id': 'target-client',
      }),
      body: JSON.stringify({ query: 'phone' }),
      signal,
    });
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.progress).not.toHaveBeenCalled();
  });

  it('declares compatibility on admin REST fallback and retains upgrade failures', async () => {
    state.fetch.mockResolvedValue(new Response(JSON.stringify({ code: SPLIT_READER_UPGRADE_CODE, error: 'Update Spay' }), { status: 426 }));
    expect(await callAdminApi('fetch-admin-dashboard')).toEqual({ success: false, error: 'Update Spay', code: SPLIT_READER_UPGRADE_CODE });
    expect(state.fetch.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer test-token', 'x-spay-split-reader': '1' });
  });

  it('declares compatibility on ledger export fallback', async () => {
    state.fetch.mockResolvedValue(new Response('item,amount\nOrder,3000', { status: 200 }));
    expect(await getExportLedgerCsv({ allTime: true })).toMatchObject({ success: true });
    expect(state.fetch.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer test-token', 'x-spay-split-reader': '1' });
  });

  it('declares compatibility on the secondary Ipon REST fallback', async () => {
    state.fetch.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    state.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ summary: {}, goals: [] }), { status: 200 }));
    await getAdminIponData(true);
    expect(state.fetch).toHaveBeenCalledTimes(2);
    expect(state.fetch.mock.calls[1][1].headers).toMatchObject({ Authorization: 'Bearer test-token', 'x-spay-split-reader': '1' });
  });

  it('keeps the prior widget snapshot when the aggregate RPC requires an update', async () => {
    state.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: `${SPLIT_READER_UPGRADE_CODE}: Update` } });
    await syncWidgetData(true);
    expect(state.widgetUpdate).not.toHaveBeenCalled();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('continues publishing widget data after successful compatible reads', async () => {
    await syncWidgetData(true);
    expect(state.widgetUpdate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(state.widgetUpdate.mock.calls[0][0])).toMatchObject({
      isLoggedIn: true, availableCredit: 6000, baselineLimit: 9000,
    });
  });

  it('keeps the prior widget snapshot on a protected direct-read upgrade failure', async () => {
    state.from.mockImplementation(() => {
      const query: any = { then: (resolve: any) => Promise.resolve({ data: null, error: { code: 'P0001', message: `${SPLIT_READER_UPGRADE_CODE}: Update` } }).then(resolve) };
      query.select = query.eq = () => query;
      return query;
    });
    await syncWidgetData(true);
    expect(state.widgetUpdate).not.toHaveBeenCalled();
  });

  it('skips admin REST fallback on AbortError, TimeoutError, 401, and 403 while forwarding signal', async () => {
    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    state.dispatch.mockRejectedValueOnce(abortErr);
    expect(await callAdminApi('fetch-admin-dashboard')).toEqual({ success: false, error: 'Aborted' });
    expect(state.fetch).not.toHaveBeenCalled();

    const timeoutErr = Object.assign(new Error('Timed out'), { name: 'TimeoutError' });
    state.dispatch.mockRejectedValueOnce(timeoutErr);
    expect(await callAdminApi('fetch-admin-dashboard')).toEqual({ success: false, error: 'Timed out' });
    expect(state.fetch).not.toHaveBeenCalled();

    state.dispatch.mockRejectedValueOnce({ data: { httpStatus: 401, code: 'UNAUTHORIZED' }, message: 'Unauthorized' });
    expect(await callAdminApi('fetch-admin-dashboard')).toEqual({ success: false, error: 'Unauthorized' });
    expect(state.fetch).not.toHaveBeenCalled();

    state.exportReport.mockRejectedValueOnce({ data: { httpStatus: 403, code: 'FORBIDDEN' }, message: 'Forbidden' });
    expect(await getExportLedgerCsv({ allTime: true })).toEqual({ success: false, error: 'Forbidden' });
    expect(state.fetch).not.toHaveBeenCalled();

    const controller = new AbortController();
    state.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }));
    expect(await callAdminApi('fetch-admin-dashboard', {}, { signal: controller.signal })).toEqual({ success: true });
    expect(state.dispatch).toHaveBeenLastCalledWith({ action: 'fetch-admin-dashboard' }, { signal: controller.signal });
    expect(state.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('throws from fetchAdminDashboardOrThrow on failure and preserves abort/auth metadata', async () => {
    state.dispatch.mockResolvedValueOnce({ success: true, stats: { totalOrdersCount: 2 } });
    await expect(fetchAdminDashboardOrThrow()).resolves.toMatchObject({ success: true, stats: { totalOrdersCount: 2 } });

    state.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }));
    await expect(fetchAdminDashboardOrThrow()).rejects.toMatchObject({ message: 'Unauthorized', status: 401 });

    const controller = new AbortController();
    controller.abort();
    await expect(fetchAdminDashboardOrThrow(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('throws from fetchAdminActionOrThrow with preserved metadata and signal while keeping fetchAdminClients legacy contract', async () => {
    const controller = new AbortController();
    state.dispatch.mockResolvedValueOnce({ success: true, clients: [{ id: 'c1' }] });
    await expect(
      fetchAdminActionOrThrow('fetch-admin-clients', { page: 2, status: 'active' }, controller.signal),
    ).resolves.toMatchObject({ success: true, clients: [{ id: 'c1' }] });
    expect(state.dispatch).toHaveBeenLastCalledWith(
      { action: 'fetch-admin-clients', page: 2, status: 'active' },
      { signal: controller.signal },
    );

    state.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: SPLIT_READER_UPGRADE_CODE, error: 'Update Spay' }), { status: 426 }),
    );
    await expect(
      fetchAdminActionOrThrow('fetch-admin-orders', { page: 1 }, controller.signal),
    ).rejects.toMatchObject({ message: 'Update Spay', status: 426, code: SPLIT_READER_UPGRADE_CODE });
    expect(state.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);

    const aborted = new AbortController();
    aborted.abort();
    const callsBeforeAbort = state.dispatch.mock.calls.length;
    await expect(fetchAdminActionOrThrow('fetch-admin-payments', { page: 1 }, aborted.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(state.dispatch).toHaveBeenCalledTimes(callsBeforeAbort);

    state.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: SPLIT_READER_UPGRADE_CODE, error: 'Update Spay' }), { status: 426 }),
    );
    await expect(fetchAdminClients({ page: 1, pageSize: 10 })).resolves.toEqual({
      success: false,
      error: 'Update Spay',
      code: SPLIT_READER_UPGRADE_CODE,
    });
  });
});
