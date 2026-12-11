import { beforeEach, describe, expect, it, vi } from 'vitest';

const updateWidgetDataMock = vi.fn();
const clearWidgetDataMock = vi.fn();
const updateWidgetErrorMock = vi.fn();
const callAdminApiMock = vi.fn();

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: {
    SpayWidgetModule: {
      updateWidgetData: updateWidgetDataMock,
      clear: clearWidgetDataMock,
      updateWidgetError: updateWidgetErrorMock,
      hashWidgetUserId: vi.fn().mockResolvedValue('a'.repeat(64)),
    },
  },
}));

vi.mock('@react-native-community/netinfo', () => ({
  default: {
    fetch: vi.fn().mockResolvedValue({ isConnected: true }),
  },
}));

vi.mock('../authProfile', () => ({
  getLinkedProfileForCurrentUser: vi.fn().mockResolvedValue({
    profile: { name: 'Admin User', role: 'admin' },
    profileId: 'admin-1',
  }),
}));

vi.mock('../../services/sharedCreditService', () => ({
  getSharedCreditLimits: vi.fn().mockResolvedValue({
    limit: 50000,
    unpaid: 10000,
  }),
}));

vi.mock('../../services/adminService', () => ({
  callAdminApi: callAdminApiMock,
}));

vi.mock('../queryClient', () => ({
  queryClient: {
    getQueryCache: () => ({ getAll: () => [] }),
  },
}));

vi.mock('../supabase', () => {
  const notifications = [
    { title: 'N1', body: 'B1', created_at: '2026-12-10T00:00:00Z', read_at: null },
    { title: 'N2', body: 'B2', created_at: '2026-12-10T01:00:00Z', read_at: null },
    { title: 'N3', body: 'B3', created_at: '2026-12-10T02:00:00Z', read_at: '2026-12-10T03:00:00Z' },
  ];

  const makeChain = (result: any) => {
    const chain: any = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      is: vi.fn(() => chain),
      in: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      abortSignal: vi.fn(() => chain),
      then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
    };
    return chain;
  };

  return {
    supabase: {
      auth: {
        getSession: vi.fn().mockResolvedValue({
          data: { session: { user: { id: 'admin-1', email: 'admin@spay.test' } } },
        }),
      },
      from: vi.fn((table: string) => {
        if (table === 'notifications') {
          return makeChain({ data: notifications, error: null });
        }
        if (table === 'orders') {
          return makeChain({ data: [{ id: 'order-1', item_name: 'Test order' }], count: 4, error: null });
        }
        if (table === 'payments') {
          return makeChain({ data: [
            { id: 'payment-1', order_id: 'order-1', due_date: '2026-12-14T12:00:00Z', amount_due: 100, is_paid: false },
            { order_id: 'order-1', due_date: '2026-12-01T12:00:00Z', amount_due: 100, is_paid: true,
              payment_date: '2026-12-02T12:00:00Z' },
          ], error: null });
        }
        return makeChain({ data: [], error: null });
      }),
    },
  };
});

describe('syncWidgetData', () => {
  beforeEach(() => {
    updateWidgetDataMock.mockClear();
    clearWidgetDataMock.mockClear();
    updateWidgetErrorMock.mockClear();
    callAdminApiMock.mockReset();
  });

  it('emits unreadNotificationsCount and top-level admin countdown counts matching Kotlin providers', async () => {
    const futureDue = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const pastDue = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    callAdminApiMock.mockImplementation(async (action: string) => {
      if (action === 'fetch-admin-dashboard') {
        return {
          stats: {
            outstandingBalance: 25000,
            collectionEfficiency: 92,
            activeLimitExposure: 40000,
            activeClientsCount: 5,
          },
          unpaidBillingSchedules: [
            {
              monthName: 'December 2026',
              totalDue: '15000',
              earliestDueDate: futureDue,
              clients: [
                {
                  payments: [
                    { isPaid: false, proofOfPayment: 'proof-1.jpg', dueDate: pastDue },
                    { isPaid: false, proofOfPayment: 'proof-2.jpg', dueDate: futureDue },
                    { isPaid: false, proofOfPayment: null, dueDate: pastDue },
                  ],
                },
              ],
            },
          ],
          activities: [],
        };
      }
      return { stats: { total: 3, overdue: 2, dueSoon: 1 } };
    });

    const { syncWidgetData } = await import('../widgetSync');
    await syncWidgetData(true);

    expect(updateWidgetDataMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(updateWidgetDataMock.mock.calls[0][0]);

    // ClientInboxWidgetProvider.kt reads unreadNotificationsCount
    expect(payload.unreadCount).toBe(2);
    expect(payload.unreadNotificationsCount).toBe(2);

    // AdminCountdownWidgetProvider.kt reads adminTargetTimestamp, pendingReceiptsCount, overdueAccountsCount
    expect(payload.adminTargetTimestamp).toBe(new Date(futureDue).getTime());
    expect(payload.pendingReceiptsCount).toBe(2);
    expect(payload.overdueAccountsCount).toBe(2);
  });

  it('emits epoch timestamps for widget time labels', async () => {
    const dueAt = Date.parse('2026-12-14T12:00:00Z');
    callAdminApiMock.mockResolvedValue({
      unpaidBillingSchedules: [{ earliestDueDate: new Date(dueAt).toISOString(), totalDue: '100' }],
      activities: [{ type: 'order', name: 'Test user', detail: 'Test order', amount: 100, createdAt: '2026-12-09T12:00:00Z' }],
    });

    const { syncWidgetData } = await import('../widgetSync');
    await syncWidgetData(true);

    const payload = JSON.parse(updateWidgetDataMock.mock.lastCall![0]);
    expect(payload.billingCycles[0]).toMatchObject({ targetTimestamp: dueAt });
    expect(payload.billingCycles[0]).not.toHaveProperty('monthName');
    expect(payload.billingCycles[0]).not.toHaveProperty('days');
    expect(payload.adminCycles[0]).toMatchObject({ targetTimestamp: dueAt });
    expect(payload.adminCycles[0]).not.toHaveProperty('days');
    expect(payload.upcomingInstallments).toEqual([{ desc: 'Test order', orderId: 'order-1', paymentId: 'payment-1', dueAt, amount: 100 }]);
    expect(payload.recentTransactions[0]).toMatchObject({ at: Date.parse('2026-12-02T12:00:00Z') });
    expect(payload.recentTransactions[0]).not.toHaveProperty('date');
    expect(payload.notifications[0]).toEqual({ title: 'N1', body: 'B1', at: Date.parse('2026-12-10T00:00:00Z') });
    expect(payload.adminAuditLogs[0]).toMatchObject({ at: Date.parse('2026-12-09T12:00:00Z') });
    expect(payload.adminAuditLogs[0]).not.toHaveProperty('time');
    expect(payload).not.toHaveProperty('nootPrompt');
  });

  it('clears native preferences when there is no session', async () => {
    const { supabase } = await import('../supabase');
    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({ data: { session: null }, error: null });
    const { syncWidgetData } = await import('../widgetSync');

    await syncWidgetData(true);

    expect(clearWidgetDataMock).toHaveBeenCalledOnce();
    expect(updateWidgetDataMock).not.toHaveBeenCalled();
  });

  it('discards an authenticated sync invalidated by logout', async () => {
    const { getSharedCreditLimits } = await import('../../services/sharedCreditService');
    const { clearWidgetData, syncWidgetData } = await import('../widgetSync');
    let resume!: () => void;
    const fetching = new Promise<void>((resolve) => {
      vi.mocked(getSharedCreditLimits).mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((resolveCredit) => { resume = resolveCredit; });
        return { limit: 50000, unpaid: 10000 } as Awaited<ReturnType<typeof getSharedCreditLimits>>;
      });
    });
    const syncing = syncWidgetData(true);
    await fetching;
    clearWidgetData();
    resume();
    await syncing;

    expect(clearWidgetDataMock).toHaveBeenCalledOnce();
    expect(updateWidgetDataMock).not.toHaveBeenCalled();
  });

  it('publishes an offline error without overwriting the cached payload', async () => {
    const { default: netInfo } = await import('@react-native-community/netinfo');
    vi.mocked(netInfo.fetch).mockResolvedValueOnce({ isConnected: false } as Awaited<ReturnType<typeof netInfo.fetch>>);
    const { syncWidgetData } = await import('../widgetSync');
    await syncWidgetData(true);
    expect(updateWidgetDataMock).not.toHaveBeenCalled();
    expect(JSON.parse(updateWidgetErrorMock.mock.lastCall![0])).toMatchObject({ code: 'offline' });
  });

  it('bounds a hung dependency and leaves the cached payload intact', async () => {
    const { default: netInfo } = await import('@react-native-community/netinfo');
    const { syncWidgetData } = await import('../widgetSync');
    vi.mocked(netInfo.fetch).mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const syncing = syncWidgetData(true);
      await vi.advanceTimersByTimeAsync(15_000);
      await syncing;
      expect(updateWidgetDataMock).not.toHaveBeenCalled();
      expect(JSON.parse(updateWidgetErrorMock.mock.lastCall![0])).toMatchObject({ code: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });
});
