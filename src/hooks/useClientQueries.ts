import type { InstallmentShare } from '../utils/installment-shares';
import { trpc, trpcVanillaClient } from '../utils/trpc';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { fetchClientDashboard } from '../services/dashboardService';
import { getSharedCreditLimits } from '../services/sharedCreditService';

// --- ORDERS HOOK INTERFACES ---
export interface OrderPaymentItem {
  participantShares?: InstallmentShare[];
  groupAmountDue?: number;
  groupIsPaid?: boolean;
  id: string;
  monthNumber: number;
  amountDue: number;
  dueDate: string;
  isPaid: boolean;
  paymentDate: string | null;
  participantPaidCount?: number;
  participantTotalCount?: number;
}

export interface OrderItem {
  id: string;
  itemName: string;
  amount: number;
  installmentMonths: number;
  orderDate: string;
  remarks: string | null;
  isPaid: boolean;
  paidInstallments: number;
  progressPercent: number;
  payments: OrderPaymentItem[];
  isShared?: boolean;
  splitConfig?: import('../utils/split-allocation').SplitConfiguration | null;
  splitRevision?: number;
  orderTotal?: number;
  splitPercentageLabel?: string;
  splitMode?: string;
  splitAmount?: number;
  participants?: {
    id: string;
    userId: string;
    name: string;
    email: string;
    splitAmount: number;
    splitPercentageLabel?: string;
    splitMode?: string;
    isPaid: boolean;
  }[];
  userId?: string;
}

export interface OrdersData {
  orders: OrderItem[];
  analytics: {
    totalOrders: number;
    totalSpent: number;
    paymentStreak: number;
    onTimeRate: number;
  };
  profileId?: string;
}

// --- PAYMENTS HOOK INTERFACES ---
export interface PaymentReschedule {
  id: string;
  old_due_date: string;
  new_due_date: string;
  reason: string | null;
  admin_approved: boolean;
  created_at: string;
}

export interface ClientPaymentItem {
  id: string;
  orderId: string;
  itemName: string;
  installmentMonths: number;
  monthNumber: number;
  amountDue: number;
  dueDate: string;
  rawDueDate: string;
  isPaid: boolean;
  paymentDate: string | null;
  proofOfPayment: string | null;
  status: 'paid' | 'overdue' | 'pending';
  rescheduleHistory: PaymentReschedule[];
  isShared?: boolean;
  splitConfig?: import('../utils/split-allocation').SplitConfiguration | null;
  splitRevision?: number;
  orderTotal?: number;
  splitPercentageLabel?: string;
  splitMode?: string;
  sharingProgress?: Array<{
    name: string;
    email: string;
    splitAmount?: number;
    amountDue: number;
    userId?: string;
    splitPercentageLabel?: string;
    splitMode?: string;
    isPaid: boolean;
  }>;
}

export interface OrdersCursor {
  orderDate: string;
  id: string;
}

export interface ClientOrdersPageInput {
  cursor?: OrdersCursor | null;
  limit?: number;
}

export interface ClientOrdersPageResponse extends OrdersData {
  profileExists?: boolean;
  nextCursor?: OrdersCursor | null;
  hasMore?: boolean;
}

export interface PaymentsCursor {
  dueDate: string;
  id: string;
}

export interface ClientPaymentsPageInput {
  cursor?: PaymentsCursor | null;
  limit?: number;
}

export interface DashboardAggregates {
  totalOrders: number;
  totalSpent: number;
  paymentStreak: number;
  onTimeRate: number;
  totalPayments: number;
  paidCount: number;
  pendingCount: number;
  overdueCount: number;
  paidAmount: number;
  pendingAmount: number;
  totalDebt: number;
  healthScore: number;
  currentStreak: number;
  maxStreak: number;
  budgetSuggestion: number;
  achievements: unknown[];
  nextPaymentCountdown: unknown;
  spendingCategories: unknown[];
  monthlyTrends: unknown[];
}

export interface DashboardSummaryOptions {
  aggregatesOnly?: boolean;
}

export function useClientOrdersQuery(input?: ClientOrdersPageInput) {
  return trpc.orders.list.useQuery(input, { refetchOnMount: true, staleTime: 2 * 60_000 });
}

export function useInfiniteClientOrdersQuery(opts?: { limit?: number }) {
  const limit = opts?.limit ?? 20;
  return useInfiniteQuery({
    queryKey: [['orders', 'list'], { input: { limit }, type: 'infinite' }],
    initialPageParam: null as OrdersCursor | null,
    queryFn: ({ pageParam, signal }) => {
      const proc = (trpcVanillaClient as any).orders.list;
      const input = { cursor: pageParam ?? null, limit };
      return signal ? proc.query(input, { signal }) : proc.query(input);
    },
    getNextPageParam: (lastPage: any) =>
      lastPage?.hasMore && lastPage?.nextCursor ? lastPage.nextCursor : undefined,
    staleTime: 2 * 60_000,
  });
}

export function useSharedCreditLimitsQuery(enabled = true) {
  return useQuery({
    queryKey: ['shared-credit-limits'],
    queryFn: () => getSharedCreditLimits(),
    staleTime: 5 * 60_000,
    enabled,
  });
}

export function useClientPaymentsQuery(input?: ClientPaymentsPageInput) {
  return trpc.payments.listClient.useQuery(input, {
    refetchOnMount: true,
    select: mapClientPayments,
  });
}

export function useInfiniteClientPaymentsQuery(opts?: { limit?: number }) {
  const limit = opts?.limit ?? 20;
  return useInfiniteQuery({
    queryKey: [['payments', 'listClient'], { input: { limit }, type: 'infinite' }],
    initialPageParam: null as PaymentsCursor | null,
    queryFn: ({ pageParam, signal }) => {
      const proc = (trpcVanillaClient as any).payments.listClient;
      const input = { cursor: pageParam ?? null, limit };
      return signal ? proc.query(input, { signal }) : proc.query(input);
    },
    getNextPageParam: (lastPage: any) =>
      lastPage?.hasMore && lastPage?.nextCursor ? lastPage.nextCursor : undefined,
    select: (data: any) => ({
      ...data,
      pages: (data?.pages || []).map((page: any) => ({
        ...page,
        payments: mapClientPayments(page),
      })),
    }),
  });
}

export function useClientDashboardQuery(opts?: DashboardSummaryOptions) {
  const aggregatesOnly = opts?.aggregatesOnly === true;
  return useQuery({
    queryKey: aggregatesOnly
      ? [['dashboard', 'summary'], { input: { aggregatesOnly: true }, type: 'query' }]
      : [['dashboard', 'summary'], { type: 'query' }],
    queryFn: ({ signal }) => {
      if (!aggregatesOnly) return fetchClientDashboard(signal);
      const proc = (trpcVanillaClient as any).dashboard.summary;
      return signal
        ? proc.query({ aggregatesOnly: true }, { signal })
        : proc.query({ aggregatesOnly: true });
    },
    staleTime: 30_000,
    refetchOnMount: true,
    select: (data: any) => ({
      orders: data?.orders,
      payments: mapClientPayments(data?.payments),
      ...(data?.aggregates !== undefined ? { aggregates: data.aggregates as DashboardAggregates } : {}),
      ...(data?.globalLimits !== undefined ? { globalLimits: data.globalLimits } : {}),
      ...(data?.timing !== undefined ? { timing: data.timing } : {}),
    }),
  });
}

export function useClientDashboardAggregatesQuery() {
  return useClientDashboardQuery({ aggregatesOnly: true });
}

export function mapClientPayments(data: any): ClientPaymentItem[] {
  return (data?.payments || []).map((p: any) => ({
    id: p.id,
    orderId: p.orderId,
    itemName: p.itemName,
    installmentMonths: p.installmentMonths,
    monthNumber: p.monthNumber,
    amountDue: p.amountDue,
    dueDate: new Date(p.dueDate).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'Asia/Manila',
    }),
    rawDueDate: p.dueDate,
    isPaid: p.isPaid,
    paymentDate: p.paymentDate,
    proofOfPayment: p.proofOfPayment || null,
    status: p.status,
    rescheduleHistory: (p.rescheduleHistory || []).map((r: any) => ({
      id: r.id,
      old_due_date: r.oldDueDate,
      new_due_date: r.newDueDate,
      reason: r.reason,
      admin_approved: r.adminApproved,
      created_at: r.createdAt,
    })),
    isShared: p.isShared,
    splitConfig: p.splitConfig,
    orderTotal: p.orderTotal,
    splitPercentageLabel: p.splitPercentageLabel,
    splitMode: p.splitMode,
    sharingProgress: p.sharingProgress,
  }));
}


/**
 * Optimistic Payment Reschedule Mutation Hook (0ms UI feedback)
 */
export function useOptimisticRescheduleMutation() {
  const utils = trpc.useUtils();

  return trpc.payments.requestReschedule.useMutation({
    onMutate: async (newReschedule: { paymentId: string; requestedDueDate: string; reason?: string }) => {
      await utils.payments.listClient.cancel();
      const previousPayments = utils.payments.listClient.getData();

      utils.payments.listClient.setData(undefined, (old: any) => {
        if (!old?.payments) return old;
        return {
          ...old,
          payments: old.payments.map((p: any) => {
            if (p.id === newReschedule.paymentId) {
              return {
                ...p,
                rescheduleHistory: [
                  ...(p.rescheduleHistory || []),
                  {
                    id: `temp_${Date.now()}`,
                    oldDueDate: p.dueDate,
                    newDueDate: newReschedule.requestedDueDate,
                    reason: newReschedule.reason || null,
                    adminApproved: false,
                    createdAt: new Date().toISOString(),
                  },
                ],
              };
            }
            return p;
          }),
        };
      });

      return { previousPayments };
    },
    onError: (_err: unknown, _newReschedule: unknown, context: { previousPayments?: any } | undefined) => {
      if (context?.previousPayments) {
        utils.payments.listClient.setData(undefined, context.previousPayments);
      }
    },
    onSettled: () => {
      utils.payments.listClient.invalidate();
    },
  });
}

export function prefetchClientQueries(trpcUtils: any) {
  try {
    trpcUtils.orders.list.prefetch();
    trpcUtils.payments.listClient.prefetch();
  } catch (e) {
    console.warn('[Prefetch] Background prefetch deferred:', e);
  }
}
