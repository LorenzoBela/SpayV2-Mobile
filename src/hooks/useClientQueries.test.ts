import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  ordersUseQuery: vi.fn((input: unknown, opts: unknown) => ({ kind: 'orders.query', input, opts })),
  paymentsUseQuery: vi.fn((input: unknown, opts: unknown) => ({ kind: 'payments.query', input, opts })),
  ordersVanillaQuery: vi.fn(),
  paymentsVanillaQuery: vi.fn(),
  dashboardSummaryQuery: vi.fn(),
  fetchClientDashboard: vi.fn(),
  getSharedCreditLimits: vi.fn(),
  useQuery: vi.fn((opts: any) => opts),
  useInfiniteQuery: vi.fn((opts: any) => opts),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: state.useQuery,
  useInfiniteQuery: state.useInfiniteQuery,
}));

vi.mock('../utils/trpc', () => ({
  trpc: {
    orders: { list: { useQuery: state.ordersUseQuery } },
    payments: {
      listClient: { useQuery: state.paymentsUseQuery },
      requestReschedule: { useMutation: vi.fn() },
    },
    useUtils: vi.fn(),
  },
  trpcVanillaClient: {
    orders: { list: { query: state.ordersVanillaQuery } },
    payments: { listClient: { query: state.paymentsVanillaQuery } },
    dashboard: { summary: { query: state.dashboardSummaryQuery } },
  },
}));

vi.mock('../services/dashboardService', () => ({
  fetchClientDashboard: state.fetchClientDashboard,
}));

vi.mock('../services/sharedCreditService', () => ({
  getSharedCreditLimits: state.getSharedCreditLimits,
}));

import {
  useClientDashboardAggregatesQuery,
  useClientDashboardQuery,
  useClientOrdersQuery,
  useClientPaymentsQuery,
  useInfiniteClientOrdersQuery,
  useInfiniteClientPaymentsQuery,
} from './useClientQueries';

describe('P2-6 useClientQueries cursor pagination and dashboard aggregates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preserves 0-arg legacy calls and accepts optional cursor/limit on useClientOrdersQuery & useClientPaymentsQuery', () => {
    useClientOrdersQuery();
    expect(state.ordersUseQuery).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ refetchOnMount: true }),
    );

    const cursor = { orderDate: '2026-12-01T00:00:00.000Z', id: 'ord-1' };
    useClientOrdersQuery({ cursor, limit: 20 });
    expect(state.ordersUseQuery).toHaveBeenLastCalledWith(
      { cursor, limit: 20 },
      expect.objectContaining({ refetchOnMount: true }),
    );

    useClientPaymentsQuery();
    expect(state.paymentsUseQuery).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ refetchOnMount: true }),
    );

    const payCursor = { dueDate: '2026-12-15T00:00:00.000Z', id: 'pay-1' };
    useClientPaymentsQuery({ cursor: payCursor, limit: 25 });
    expect(state.paymentsUseQuery).toHaveBeenLastCalledWith(
      { cursor: payCursor, limit: 25 },
      expect.objectContaining({ refetchOnMount: true }),
    );
  });

  it('wires cursor pagination in useInfiniteClientOrdersQuery', async () => {
    const hookOpts = useInfiniteClientOrdersQuery({ limit: 15 }) as any;
    expect(hookOpts.initialPageParam).toBeNull();

    const controller = new AbortController();
    const nextCursor = { orderDate: '2026-11-01T00:00:00.000Z', id: 'ord-15' };
    state.ordersVanillaQuery.mockResolvedValueOnce({
      profileExists: true,
      orders: [{ id: 'ord-1' }],
      nextCursor,
      hasMore: true,
    });

    const page1 = await hookOpts.queryFn({ pageParam: null, signal: controller.signal });
    expect(state.ordersVanillaQuery).toHaveBeenCalledWith(
      { cursor: null, limit: 15 },
      { signal: controller.signal },
    );
    expect(hookOpts.getNextPageParam(page1)).toEqual(nextCursor);
    expect(hookOpts.getNextPageParam({ orders: [], nextCursor: null, hasMore: false })).toBeUndefined();

    state.ordersVanillaQuery.mockResolvedValueOnce({ orders: [], nextCursor: null, hasMore: false });
    await hookOpts.queryFn({ pageParam: nextCursor });
    expect(state.ordersVanillaQuery).toHaveBeenLastCalledWith({ cursor: nextCursor, limit: 15 });
  });

  it('wires cursor pagination and maps payment items in useInfiniteClientPaymentsQuery', async () => {
    const hookOpts = useInfiniteClientPaymentsQuery({ limit: 10 }) as any;
    expect(hookOpts.initialPageParam).toBeNull();

    const rawPage = {
      profileExists: true,
      payments: [
        {
          id: 'pay-1',
          orderId: 'ord-1',
          itemName: 'Laptop',
          installmentMonths: 3,
          monthNumber: 1,
          amountDue: 1000,
          dueDate: '2026-12-15T00:00:00.000Z',
          isPaid: false,
          paymentDate: null,
          status: 'pending',
          rescheduleHistory: [],
        },
      ],
      nextCursor: { dueDate: '2026-12-15T00:00:00.000Z', id: 'pay-1' },
      hasMore: true,
    };
    state.paymentsVanillaQuery.mockResolvedValueOnce(rawPage);

    const fetched = await hookOpts.queryFn({ pageParam: null });
    expect(state.paymentsVanillaQuery).toHaveBeenCalledWith({ cursor: null, limit: 10 });
    expect(hookOpts.getNextPageParam(fetched)).toEqual(rawPage.nextCursor);

    const selected = hookOpts.select({ pages: [fetched], pageParams: [null] });
    expect(selected.pages[0].payments[0]).toMatchObject({
      id: 'pay-1',
      rawDueDate: '2026-12-15T00:00:00.000Z',
      amountDue: 1000,
    });
  });

  it('supports backward-compatible dashboard summary and aggregatesOnly mode', async () => {
    const compatOpts = useClientDashboardQuery() as any;
    const compatPayload = {
      aggregates: { totalOrders: 3, totalDebt: 4500 },
      orders: { orders: [{ id: 'ord-1' }], analytics: { totalOrders: 3 } },
      payments: { payments: [{ id: 'pay-1', dueDate: '2026-12-15T00:00:00.000Z', amountDue: 1500, isPaid: false, status: 'pending' }] },
      globalLimits: { limit: 10000, unpaid: 4500 },
      timing: { serverMs: 14 },
    };
    state.fetchClientDashboard.mockResolvedValueOnce(compatPayload);

    const raw = await compatOpts.queryFn({ signal: undefined });
    const mapped = compatOpts.select(raw);
    expect(mapped.orders).toEqual(compatPayload.orders);
    expect(mapped.payments).toHaveLength(1);
    expect(mapped.aggregates).toEqual(compatPayload.aggregates);
    expect(mapped.globalLimits).toEqual(compatPayload.globalLimits);
    expect(mapped.timing).toEqual({ serverMs: 14 });

    const aggOpts = useClientDashboardAggregatesQuery() as any;
    expect(aggOpts.queryKey).toEqual([['dashboard', 'summary'], { input: { aggregatesOnly: true }, type: 'query' }]);
    const aggPayload = {
      aggregates: { totalOrders: 12, totalDebt: 8000 },
      orders: { analytics: {}, orders: [], totalCount: 12, hasMore: true },
      payments: { payments: [], totalCount: 36, hasMore: true },
      timing: { serverMs: 9 },
    };
    state.dashboardSummaryQuery.mockResolvedValueOnce(aggPayload);
    const aggRaw = await aggOpts.queryFn({});
    expect(state.dashboardSummaryQuery).toHaveBeenCalledWith({ aggregatesOnly: true });
    const aggSelected = aggOpts.select(aggRaw);
    expect(aggSelected.aggregates).toEqual(aggPayload.aggregates);
    expect(aggSelected.payments).toEqual([]);
  });
});
