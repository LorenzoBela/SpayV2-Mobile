import { DeviceEventEmitter } from 'react-native';
import { keepPreviousData } from '@tanstack/react-query';
import { supabase } from '../utils/supabase';
import * as authProfileNamespace from '../utils/authProfile';
import { getTrpcHeaders, trpcVanillaClient } from '../utils/trpc';
import { posthog } from '../utils/posthog';
import { ensureUuid, generateIdempotencyKey } from '../core/network/idempotencyInterceptor';
import { offlineQueue, type FlushQueueResult } from '../core/network/offlineQueue';
import { SPLIT_READER_HEADERS } from '../utils/split-reader-contract';
import { isNetworkOnline, subscribeNetworkState, withDeadline } from '../utils/networkResilience';
import {
  fetchNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  clearNotification,
} from './notificationService';

const ADMIN_REST_TIMEOUT_MS = 8000;
const SCHEDULER_TIMEOUT_MS = 30000;
const BUSY_RETRY_MIN_MS = 150;
const BUSY_RETRY_JITTER_MS = 250;
export const BULK_MARK_PAID_CHUNK_SIZE = 25;
const READ_ONLY_ACTION_PREFIXES = ['fetch-', 'get-', 'preview-', 'export-'];
const ADMIN_QUERY_PROCEDURES: Record<string, string> = {
  'fetch-admin-dashboard': 'fetchDashboard',
  'fetch-admin-payments': 'fetchPayments',
  'fetch-admin-orders': 'fetchOrders',
  'fetch-admin-clients': 'fetchClients',
  'fetch-admin-reports': 'fetchReports',
  'fetch-admin-expenses': 'fetchExpenses',
  'fetch-admin-reminders': 'fetchReminders',
  'fetch-admin-requests': 'fetchRequests',
  'get-client-analytics': 'getClientAnalytics',
  'get-shopee-imports': 'getShopeeImports',
  'get-order-details': 'getOrderDetails',
  'get-shared-order-details': 'getSharedOrderDetails',
  'preview-receipt': 'previewReceipt',
  'preview-bulk-reminders': 'previewBulkReminders',
  'preview-order-split': 'previewOrderSplit',
};
const adminFailureCauses = new WeakMap<object, unknown>();

export class UncertainResultError extends Error {
  action: string;
  operationKey?: string;

  constructor(action: string, operationKey?: string, message?: string) {
    super(message || `Request for ${action} timed out; server state is uncertain.`);
    this.name = 'UncertainResultError';
    this.action = action;
    this.operationKey = operationKey;
  }
}

export function isUncertainResultError(err: unknown): err is UncertainResultError {
  return err instanceof UncertainResultError || (err instanceof Error && err.name === 'UncertainResultError');
}

const isWriteAdminAction = (action: string): boolean =>
  !READ_ONLY_ACTION_PREFIXES.some((prefix) => action.startsWith(prefix));

export const SAFE_QUEUEABLE_WRITE_ACTIONS = new Set([
  'mark-payment-paid',
  'approve-payment-proof',
  'reject-payment-proof',
  'mark-participant-paid',
  'revert-payment',
  'schedule-order',
  'edit-order',
  'update-client',
  'adjust-limit',
  'adjust-global-limit',
  'update-profile',
  'update-setting',
  'approve-buy-request',
  'decline-buy-request',
  'add-admin-expense',
  'update-expense',
  'update-cash-on-hand',
  'pay-atome-installment',
  'pay-spay-bill',
  'update-bill-card-config',
  'save-quick-shortcuts',
  'create-ipon-goal',
  'update-ipon-goal',
  'deposit-to-ipon-goal',
  'update-ipon-deposit',
]);

export function isQueueableAdminAction(action: string): boolean {
  return isWriteAdminAction(action) && SAFE_QUEUEABLE_WRITE_ACTIONS.has(action);
}

function isNetworkUnreachableError(err: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted || isTimeoutError(err, externalSignal)) return false;
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, any>;
  if (record.name === 'AbortError') return false;
  const status =
    record.data?.httpStatus ??
    record.status ??
    record.statusCode ??
    record.response?.status ??
    record.cause?.status;
  if (typeof status === 'number' && status > 0) return false;
  const trpcCode = record.data?.code ?? record.code;
  if (typeof trpcCode === 'string' && trpcCode.length > 0) return false;
  const msg = String(record.message || record.cause?.message || '').toLowerCase();
  return (
    msg.includes('network request failed') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network error') ||
    msg.includes('offline') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('enetunreach') ||
    msg.includes('ehostunreach') ||
    msg.includes('err_network') ||
    msg.includes('socket hang up')
  );
}

function trackAdminWriteFailed(action: string, reason: string): void {
  try {
    posthog.capture('admin_write_failed', { action, reason });
  } catch {
    // Telemetry must never block or mask write error handling.
  }
}

function isTimeoutError(err: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return false;
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, any>;
  const cause = record.cause as Record<string, any> | undefined;
  return (
    record.name === 'TimeoutError' ||
    cause?.name === 'TimeoutError' ||
    cause?.cause?.name === 'TimeoutError'
  );
}

function deriveWriteFailureReason(res: any, cause?: unknown): string {
  if (res?.code === 'BUSY_RETRY') return 'busy_retry';
  if (typeof res?.code === 'string' && res.code.length > 0) return res.code.toLowerCase();
  if (cause && typeof cause === 'object') {
    const record = cause as Record<string, any>;
    if (record.name === 'AbortError') return 'aborted';
    const status = record.data?.httpStatus ?? record.status ?? record.statusCode;
    if (typeof status === 'number') return `http_${status}`;
    if (typeof record.data?.code === 'string') return record.data.code.toLowerCase();
  }
  return 'action_failed';
}

function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(typeof signal.reason === 'string' ? signal.reason : undefined));
  }
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      reject(createAbortError(typeof signal?.reason === 'string' ? signal.reason : undefined));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function isRetryableBusyResult(res: any): boolean {
  return Boolean(
    res &&
      typeof res === 'object' &&
      res.success === false &&
      res.code === 'BUSY_RETRY' &&
      (!Array.isArray(res.paid) || res.paid.length === 0),
  );
}

function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function shouldSkipRestFallback(err: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, any>;
  const cause = record.cause as Record<string, any> | undefined;
  const name = record.name;
  const causeName = cause?.name;
  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    causeName === 'AbortError' ||
    causeName === 'TimeoutError'
  ) {
    return true;
  }
  const status =
    record.data?.httpStatus ??
    record.status ??
    record.statusCode ??
    record.response?.status ??
    cause?.status;
  if (status === 401 || status === 403 || status === 426) {
    return true;
  }
  const trpcCode = record.data?.code;
  if (trpcCode === 'UNAUTHORIZED' || trpcCode === 'FORBIDDEN') {
    return true;
  }
  const msg = typeof record.message === 'string' ? record.message : '';
  return msg.includes('SPLIT_READER_UPGRADE_REQUIRED');
}

function recordFailureCause<T extends { success: false; error: string; code?: string }>(
  payload: T,
  cause: unknown,
): T {
  if (cause !== undefined) {
    adminFailureCauses.set(payload, cause);
  }
  return payload;
}

const getApiUrl = () => {
  const url = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (url) return url.replace(/\/$/, '');
  return 'https://nootspaytracker.vercel.app';
};

export async function fetchOrderItemSuggestions(
  query: string, token: string, signal: AbortSignal,
): Promise<string[] | undefined> {
  const headers = await getTrpcHeaders();
  if (signal.aborted || headers.Authorization !== `Bearer ${token}`) return;

  const response = await fetch(`${getApiUrl()}/api/admin/orders/item-suggestions`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
    signal,
  });
  if (!response.ok) return;
  const { names } = await response.json() as { names: string[] };
  return names;
}

export const ADMIN_QUERY_OPTIONS = {
  staleTime: 5 * 60 * 1000,
  gcTime: 10 * 60 * 1000,
};

export const adminClientsQueryOptions = (
  filters: { page?: number; pageSize?: number; searchQuery?: string; status?: string } = {},
) => {
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 6;
  const searchQuery = filters.searchQuery ?? '';
  const status = filters.status ?? 'all';
  return {
    queryKey: ['admin-clients', page, searchQuery, status] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      fetchAdminActionOrThrow<Record<string, any>>(
        'fetch-admin-clients',
        { page, pageSize, searchQuery, status },
        signal,
      ),
    ...ADMIN_QUERY_OPTIONS,
    placeholderData: keepPreviousData,
  };
};

export const adminOrdersQueryOptions = (
  filters: { page?: number; pageSize?: number; searchQuery?: string; status?: string; filterMonthKey?: string | null } = {},
) => {
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 6;
  const searchQuery = filters.searchQuery ?? '';
  const status = filters.status ?? 'all';
  const filterMonthKey = filters.filterMonthKey ?? null;
  return {
    queryKey: ['admin-orders', 'monthly-shares-v1', page, searchQuery, status, filterMonthKey] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      fetchAdminActionOrThrow<Record<string, any>>(
        'fetch-admin-orders',
        { page, pageSize, searchQuery, status, filterMonthKey: filterMonthKey || undefined },
        signal,
      ),
    ...ADMIN_QUERY_OPTIONS,
    placeholderData: keepPreviousData,
  };
};

export const adminPaymentsQueryOptions = (
  filters: { page?: number; pageSize?: number; searchQuery?: string; ledgerFilter?: string } = {},
) => {
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 8;
  const searchQuery = filters.searchQuery ?? '';
  const ledgerFilter = filters.ledgerFilter ?? 'all';
  return {
    queryKey: ['admin-payments', page, searchQuery, ledgerFilter] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      fetchAdminActionOrThrow<Record<string, any>>(
        'fetch-admin-payments',
        { page, pageSize, searchQuery, ledgerFilter },
        signal,
      ),
    ...ADMIN_QUERY_OPTIONS,
    placeholderData: keepPreviousData,
  };
};

export const callAdminApi = async (
  action: string,
  bodyData: any = {},
  opts?: { signal?: AbortSignal; timeoutMs?: number; skipOfflineQueue?: boolean; queueOffline?: boolean },
) => {
  const signal = opts?.signal;
  const restTimeoutMs = opts?.timeoutMs ?? ADMIN_REST_TIMEOUT_MS;
  const isWrite = isWriteAdminAction(action);
  const operationKey: string | undefined = isWrite
    ? ensureUuid(bodyData?.operationKey)
    : undefined;
  const canQueueOffline =
    isWrite &&
    opts?.queueOffline !== false &&
    !opts?.skipOfflineQueue &&
    isQueueableAdminAction(action);

  const enqueueOfflineWrite = async (opKey: string) => {
    const cleanBody = bodyData && typeof bodyData === 'object' ? { ...bodyData } : {};
    delete cleanBody.operationKey;
    const queuedItem = await offlineQueue.enqueueAdminAction(action, {
      ...cleanBody,
      operationKey: opKey,
    });
    return {
      success: true,
      queued: true,
      offline: true,
      operationKey: queuedItem.body.operationKey,
      queueId: queuedItem.id,
      message: 'Saved offline. Will sync automatically when back online.',
    };
  };

  if (signal?.aborted) {
    if (isWrite) trackAdminWriteFailed(action, 'aborted');
    return recordFailureCause(
      { success: false, error: 'Request aborted.' },
      createAbortError(
        typeof signal.reason === 'string' ? signal.reason : undefined,
      ),
    );
  }

  if (canQueueOffline && (!isNetworkOnline() || offlineQueue.getStatus().isOffline)) {
    return enqueueOfflineWrite(operationKey!);
  }

  const executeAttempt = async () => {
    // dispatch is a mutation on the server, including its read-only actions.
    const input = isWrite
      ? { action, ...bodyData, operationKey }
      : { action, ...bodyData };
    const trpcOptions: Record<string, any> = {};
    if (signal) trpcOptions.signal = signal;
    if (opts?.timeoutMs !== undefined) {
      trpcOptions.context = { timeoutMs: opts.timeoutMs };
    }

    try {
      const adminClient = trpcVanillaClient.admin as Record<string, any>;
      const invokeDispatchMutate = () => {
        const dispatchMutate = adminClient.dispatch.mutate;
        return Object.keys(trpcOptions).length > 0
          ? dispatchMutate(input, trpcOptions)
          : dispatchMutate(input);
      };

      const queryProcName = !isWrite ? ADMIN_QUERY_PROCEDURES[action] : undefined;
      const queryProc = queryProcName ? adminClient?.[queryProcName] : undefined;
      if (typeof queryProc?.query === 'function') {
        const queryInput =
          bodyData && typeof bodyData === 'object' && Object.keys(bodyData).length > 0
            ? bodyData
            : undefined;
        try {
          return Object.keys(trpcOptions).length > 0
            ? await queryProc.query(queryInput, trpcOptions)
            : queryInput !== undefined
              ? await queryProc.query(queryInput)
              : await queryProc.query();
        } catch (queryError: any) {
          if (queryError?.data?.code === 'NOT_FOUND') {
            return await invokeDispatchMutate();
          }
          throw queryError;
        }
      }

      return await invokeDispatchMutate();
    } catch (trpcError: any) {
      if (isWrite && isTimeoutError(trpcError, signal)) {
        trackAdminWriteFailed(action, 'timeout');
        throw new UncertainResultError(action, operationKey, trpcError?.message);
      }

      if (shouldSkipRestFallback(trpcError, signal)) {
        return recordFailureCause(
          { success: false, error: trpcError?.message || 'Network error executing request.' },
          signal?.aborted ? createAbortError() : trpcError,
        );
      }

      console.warn(`[adminService] tRPC failed for action ${action}, falling back to REST:`, trpcError);

      // 2. Fallback to original REST logic (bounded by restTimeoutMs + caller signal)
      try {
        return await withDeadline(
          async (attemptSignal) => {
            let token: string | null = null;
            try {
              const authMod = authProfileNamespace as Record<string, any>;
              if (typeof authMod.getCachedAccessToken === 'function') {
                token = authMod.getCachedAccessToken();
              }
              if (!token && typeof authMod.getSessionWithTimeout === 'function') {
                const session = await authMod.getSessionWithTimeout(3000, attemptSignal);
                token = session?.access_token ?? null;
              }
            } catch {
              // Partial Vitest mocks of authProfile may omit helpers.
            }
            if (!token) {
              const { data: { session } } = await supabase.auth.getSession();
              token = session?.access_token ?? null;
            }
            if (attemptSignal.aborted) {
              throw attemptSignal.reason ?? createAbortError();
            }
            const apiUrl = getApiUrl();

            const response = await fetch(`${apiUrl}/api/admin/actions`, {
              method: 'POST',
              headers: {
                ...SPLIT_READER_HEADERS,
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
              },
              body: JSON.stringify(input),
              signal: attemptSignal,
            });

            if (!response.ok) {
              const errText = await response.text();
              let errMsg = 'Failed to execute admin action.';
              let errorCode: string | undefined;
              try {
                const parsed = JSON.parse(errText);
                errMsg = parsed.error || parsed.message || errMsg;
                errorCode = typeof parsed.code === 'string' ? parsed.code : undefined;
              } catch {
                if (errText && !/^\s*</.test(errText)) {
                  errMsg = errText.slice(0, 100);
                }
              }
              return recordFailureCause(
                { success: false, error: errMsg, ...(errorCode ? { code: errorCode } : {}) },
                { status: response.status, code: errorCode },
              );
            }

            return await response.json();
          },
          restTimeoutMs,
          signal,
          `Admin action ${action}`,
        );
      } catch (error: any) {
        if (isWrite && isTimeoutError(error, signal)) {
          trackAdminWriteFailed(action, 'timeout');
          throw new UncertainResultError(action, operationKey, error?.message);
        }
        if (canQueueOffline && isNetworkUnreachableError(error, signal)) {
          return enqueueOfflineWrite(operationKey!);
        }
        console.error(`[adminService] REST fallback error running action ${action}:`, error);
        return recordFailureCause(
          { success: false, error: error?.message || 'Network error executing request.' },
          error,
        );
      }
    }
  };

  DeviceEventEmitter.emit('progress-start', action);
  try {
    let result = await executeAttempt();

    if (isRetryableBusyResult(result)) {
      const jitterDelay = BUSY_RETRY_MIN_MS + Math.floor(Math.random() * BUSY_RETRY_JITTER_MS);
      try {
        await waitWithAbort(jitterDelay, signal);
        result = await executeAttempt();
      } catch (retryErr: any) {
        if (isUncertainResultError(retryErr)) throw retryErr;
        if (isWrite) trackAdminWriteFailed(action, 'aborted');
        return recordFailureCause(
          { success: false, error: retryErr?.message || 'Request aborted.' },
          retryErr,
        );
      }
    }

    if (result && typeof result === 'object' && result.success === false && result.code === 'BUSY_RETRY') {
      result = {
        ...result,
        error: result.error || 'Another update is in progress',
      };
    }

    if (isWrite && (!result || result.success === false)) {
      trackAdminWriteFailed(action, deriveWriteFailureReason(result, adminFailureCauses.get(result as object)));
    }

    return result;
  } finally {
    DeviceEventEmitter.emit('progress-finish', action);
  }
};

export interface BulkMarkPaidProgress {
  completedChunks: number;
  currentChunk: number;
  totalChunks: number;
  paidCount: number;
  skippedCount: number;
}

export interface BulkMarkPaidResult {
  success: boolean;
  paid: string[];
  skipped: string[];
  failed: string[];
  remainingIds: string[];
  error?: string;
  code?: string;
  timedOut?: boolean;
}

export async function bulkMarkPaidInChunks(
  ids: string[],
  opts?: {
    chunkSize?: number;
    timeoutMs?: number;
    operationKey?: string;
    onProgress?: (progress: BulkMarkPaidProgress) => void;
  },
): Promise<BulkMarkPaidResult> {
  const chunkSize = Math.max(1, opts?.chunkSize ?? BULK_MARK_PAID_CHUNK_SIZE);
  const timeoutMs = opts?.timeoutMs ?? 25000;

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    chunks.push(ids.slice(i, i + chunkSize));
  }
  if (chunks.length === 0) {
    return { success: true, paid: [], skipped: [], failed: [], remainingIds: [] };
  }

  const paid: string[] = [];
  const skipped: string[] = [];

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const chunkOperationKey = i === 0 && opts?.operationKey ? opts.operationKey : generateIdempotencyKey();
    opts?.onProgress?.({
      completedChunks: i,
      currentChunk: i + 1,
      totalChunks: chunks.length,
      paidCount: paid.length,
      skippedCount: skipped.length,
    });

    let res: any;
    try {
      res = await callAdminApi(
        'bulk-mark-paid',
        { ids: chunk, operationKey: chunkOperationKey, chunkIndex: i, totalChunks: chunks.length },
        { timeoutMs },
      );
    } catch (err: any) {
      const remainingIds = chunks.slice(i).flat();
      return {
        success: false,
        paid,
        skipped,
        failed: chunk,
        remainingIds,
        error: err?.message || 'Request timed out.',
        timedOut: isUncertainResultError(err),
      };
    }

    const hasArrays = Array.isArray(res?.paid) || Array.isArray(res?.skipped);
    if (res && res.success) {
      if (hasArrays) {
        if (Array.isArray(res.paid)) paid.push(...res.paid);
        if (Array.isArray(res.skipped)) skipped.push(...res.skipped);
      } else if (res.count === 0) {
        skipped.push(...chunk);
      } else {
        paid.push(...chunk);
      }
      continue;
    }

    const chunkPaid: string[] = Array.isArray(res?.paid) ? res.paid : [];
    const chunkSkipped: string[] = Array.isArray(res?.skipped) ? res.skipped : [];
    paid.push(...chunkPaid);
    skipped.push(...chunkSkipped);
    const settledSet = new Set([...chunkPaid, ...chunkSkipped]);
    const chunkFailed: string[] =
      Array.isArray(res?.failed) && res.failed.length > 0
        ? res.failed
        : chunk.filter((id) => !settledSet.has(id));
    const remainingIds = [...chunkFailed, ...chunks.slice(i + 1).flat()];

    return {
      success: false,
      paid,
      skipped,
      failed: chunkFailed,
      remainingIds,
      error: res?.error || 'Failed bulk marks.',
      code: res?.code,
      timedOut: false,
    };
  }

  return { success: true, paid, skipped, failed: [], remainingIds: [] };
}

export interface OptimisticMarkPaidOutcome {
  status: 'success' | 'uncertain' | 'error';
  title: string;
  message: string;
  queued?: boolean;
}

export async function runOptimisticMarkPaidAction(opts: {
  action: 'mark-payment-paid' | 'approve-payment-proof';
  paymentId: string;
  applyOptimistic: (paymentId: string) => Promise<() => void>;
  invalidate: () => void | Promise<void>;
  successMessage: string;
  failureMessage: string;
}): Promise<OptimisticMarkPaidOutcome> {
  const rollback = await opts.applyOptimistic(opts.paymentId);
  try {
    const response = await callAdminApi(opts.action, { id: opts.paymentId });
    if (response?.queued) {
      return {
        status: 'success',
        queued: true,
        title: 'Queued Offline',
        message: 'Saved offline. Payment will sync automatically when connected.',
      };
    }
    if (response?.success) {
      await opts.invalidate();
      return { status: 'success', title: 'Success', message: opts.successMessage };
    }
    rollback();
    return {
      status: 'error',
      title: 'Error',
      message: response?.error || opts.failureMessage,
    };
  } catch (e: any) {
    if (isUncertainResultError(e)) {
      // Keep optimistic state on client timeout and let refetch confirm server truth.
      await opts.invalidate();
      return {
        status: 'uncertain',
        title: 'Checking Status',
        message: 'Request timed out. Refreshing payment status to verify with the server.',
      };
    }
    rollback();
    await opts.invalidate();
    return {
      status: 'error',
      title: 'Network Error',
      message: e?.message || 'Server did not respond.',
    };
  }
}

export async function flushOfflineAdminQueue(): Promise<FlushQueueResult> {
  const result = await offlineQueue.flushQueue();
  const surfacedDrops = result.droppedItems.filter(
    (d) => d.reason !== 'capacity',
  );

  for (const dropped of surfacedDrops) {
    if (dropped.action) {
      trackAdminWriteFailed(dropped.action, `offline_${dropped.reason}`);
    }
    try {
      DeviceEventEmitter.emit('offline-queue-dropped', dropped);
    } catch {}
  }

  if (surfacedDrops.length > 0) {
    const first = surfacedDrops[0];
    const label = first.action ? first.action.replace(/-/g, ' ') : 'queued action';
    const message =
      surfacedDrops.length === 1
        ? `Could not sync "${label}": ${first.error}`
        : `${surfacedDrops.length} offline actions could not sync (first: ${label} — ${first.error}).`;
    try {
      DeviceEventEmitter.emit('SHOW_PREMIUM_ALERT', {
        title: 'Offline Sync Needs Attention',
        message,
      });
    } catch {}
  }

  if (result.success > 0) {
    try {
      const { queryClient } = await import('../utils/queryClient');
      void queryClient.invalidateQueries({
        predicate: (query) =>
          Array.isArray(query.queryKey) &&
          typeof query.queryKey[0] === 'string' &&
          query.queryKey[0].startsWith('admin-'),
      });
    } catch {}
  }

  return result;
}

offlineQueue.setAdminExecutor((action, body) =>
  callAdminApi(action, body, { skipOfflineQueue: true }),
);
offlineQueue.setFailureCauseResolver((payload) =>
  payload && typeof payload === 'object' ? adminFailureCauses.get(payload) : undefined,
);
offlineQueue.setOfflineState(!isNetworkOnline());
subscribeNetworkState((isOnline) => {
  offlineQueue.setOfflineState(!isOnline);
  if (isOnline && offlineQueue.getQueueSync().length > 0) {
    void flushOfflineAdminQueue();
  }
});
if (isNetworkOnline() && offlineQueue.getQueueSync().length > 0) {
  queueMicrotask(() => {
    void flushOfflineAdminQueue();
  });
}

export const getExportLedgerCsv = async (
  filters: {
    allTime: boolean;
    startYear?: number;
    startMonth?: number;
    endYear?: number;
    endMonth?: number;
  },
  signal?: AbortSignal,
) => {
  if (signal?.aborted) {
    return { success: false, error: 'Request aborted.' };
  }

  try {
    // 1. Try tRPC query
    const input = {
      allTime: filters.allTime,
      startYear: filters.startYear,
      startMonth: filters.startMonth,
      endYear: filters.endYear,
      endMonth: filters.endMonth,
    };
    const csvContent = signal
      ? await (trpcVanillaClient.admin as any).exportReport.query(input, { signal })
      : await (trpcVanillaClient.admin as any).exportReport.query(input);
    return { success: true, csv: csvContent };
  } catch (trpcError: any) {
    if (shouldSkipRestFallback(trpcError, signal)) {
      return { success: false, error: trpcError?.message || 'Failed to download report ledger CSV.' };
    }

    console.warn('[adminService] tRPC ledger export failed, falling back to REST:', trpcError);

    // 2. Fallback to REST (bounded by 8s deadline + caller signal)
    try {
      return await withDeadline(
        async (attemptSignal) => {
          let token: string | null = null;
          try {
            const authMod = authProfileNamespace as Record<string, any>;
            if (typeof authMod.getCachedAccessToken === 'function') {
              token = authMod.getCachedAccessToken();
            }
            if (!token && typeof authMod.getSessionWithTimeout === 'function') {
              const session = await authMod.getSessionWithTimeout(3000, attemptSignal);
              token = session?.access_token ?? null;
            }
          } catch {
            // Partial Vitest mocks of authProfile may omit helpers.
          }
          if (!token) {
            const { data: { session } } = await supabase.auth.getSession();
            token = session?.access_token ?? null;
          }
          if (attemptSignal.aborted) {
            throw attemptSignal.reason ?? createAbortError();
          }
          const apiUrl = getApiUrl();

          let queryParams = `?allTime=${filters.allTime}`;
          if (!filters.allTime && filters.startYear) {
            queryParams += `&startYear=${filters.startYear}&startMonth=${filters.startMonth}&endYear=${filters.endYear}&endMonth=${filters.endMonth}`;
          }

          const response = await fetch(`${apiUrl}/api/admin/reports/export${queryParams}`, {
            method: 'GET',
            headers: {
              ...SPLIT_READER_HEADERS,
              'Authorization': `Bearer ${token}`,
            },
            signal: attemptSignal,
          });

          if (!response.ok) {
            throw new Error(`Server returned status ${response.status}`);
          }

          const csvContent = await response.text();
          return { success: true, csv: csvContent };
        },
        ADMIN_REST_TIMEOUT_MS,
        signal,
        'Admin ledger export',
      );
    } catch (error: any) {
      console.error('[adminService] Error fetching ledger CSV:', error);
      return { success: false, error: error?.message || 'Failed to download report ledger CSV.' };
    }
  }
};


export const fetchAdminDashboardData = async (signal?: AbortSignal) => {
  try {
    const response = await callAdminApi('fetch-admin-dashboard', {}, signal ? { signal } : undefined);
    return response;
  } catch (error: any) {
    console.error('[adminService] Error in fetchAdminDashboardData:', error);
    return { success: false, error: error?.message || 'Network error.' };
  }
};

export async function fetchAdminActionOrThrow<T = any>(
  action: string,
  bodyData: Record<string, any> = {},
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError(typeof signal.reason === 'string' ? signal.reason : undefined);
  }
  const res = await callAdminApi(action, bodyData, signal ? { signal } : undefined);
  if (signal?.aborted) {
    throw createAbortError(typeof signal.reason === 'string' ? signal.reason : undefined);
  }
  if (!res || !res.success) {
    const cause = res && typeof res === 'object' ? adminFailureCauses.get(res) : undefined;
    if (cause instanceof Error && cause.name === 'AbortError') {
      throw cause;
    }
    const err = new Error(res?.error || `Failed to execute ${action}.`) as Error & {
      code?: string;
      status?: number;
      cause?: unknown;
    };
    if (res?.code) err.code = res.code;
    if (cause && typeof cause === 'object') {
      err.cause = cause;
      const causeRecord = cause as Record<string, any>;
      const status = causeRecord.data?.httpStatus ?? causeRecord.status ?? causeRecord.statusCode;
      if (typeof status === 'number') err.status = status;
    }
    throw err;
  }
  return res as T;
}

export const fetchAdminDashboardOrThrow = (signal?: AbortSignal) =>
  fetchAdminActionOrThrow('fetch-admin-dashboard', {}, signal);

export const fetchAdminPayments = async (filters: { page?: number; pageSize?: number; searchQuery?: string; ledgerFilter?: string }) => {
  try {
    const response = await callAdminApi('fetch-admin-payments', filters);
    return response;
  } catch (error: any) {
    console.error('[adminService] Error in fetchAdminPayments:', error);
    return { success: false, error: error?.message || 'Network error.' };
  }
};

export const fetchAdminOrders = async (filters: { page?: number; pageSize?: number; searchQuery?: string; status?: string; filterMonthKey?: string }) => {
  try {
    const response = await callAdminApi('fetch-admin-orders', filters);
    return response;
  } catch (error: any) {
    console.error('[adminService] Error in fetchAdminOrders:', error);
    return { success: false, error: error?.message || 'Network error.' };
  }
};

export const fetchAdminClients = async (filters: { page?: number; pageSize?: number; searchQuery?: string; status?: string }) => {
  try {
    const response = await callAdminApi('fetch-admin-clients', filters);
    return response;
  } catch (error: any) {
    console.error('[adminService] Error in fetchAdminClients:', error);
    return { success: false, error: error?.message || 'Network error.' };
  }
};

export const fetchAdminReports = async (filters: { startYear?: number; startMonth?: number; endYear?: number; endMonth?: number; allTime?: boolean }) => {
  try {
    const response = await callAdminApi('fetch-admin-reports', filters);
    return response;
  } catch (error: any) {
    console.error('[adminService] Error in fetchAdminReports:', error);
    return { success: false, error: error?.message || 'Network error.' };
  }
};

export const fetchAdminReminders = async () => {
  try {
    const response = await callAdminApi('fetch-admin-reminders');
    return response;
  } catch (error: any) {
    console.error('[adminService] Error in fetchAdminReminders:', error);
    return { success: false, error: error?.message || 'Network error.' };
  }
};

export const getNotifications = async (limit = 100) => {
  try {
    const notifications = await fetchNotifications(limit);
    return {
      notifications: notifications.map((notification) => ({
        id: notification.id,
        title: notification.title,
        body: notification.body,
        type: notification.type,
        category: notification.category,
        priority: notification.priority,
        data: notification.data,
        read: Boolean(notification.read_at),
        readAt: notification.read_at,
        createdAt: notification.created_at,
      })),
      unreadCount: notifications.filter((notification) => !notification.read_at).length,
    };
  } catch (error: any) {
    console.error('[adminService] Error fetching notifications:', error);
    return { success: false, error: error?.message || 'Failed to fetch notifications.' };
  }
};

export const markNotificationsRead = async (notificationId?: string, all = false) => {
  try {
    if (all) {
      await markAllNotificationsRead();
      return { success: true };
    }

    if (!notificationId) {
      throw new Error('notificationId is required');
    }

    await markNotificationRead(notificationId);
    return { success: true };
  } catch (error: any) {
    console.error('[adminService] Error marking notifications read:', error);
    return { success: false, error: error?.message || 'Failed to mark notifications read.' };
  }
};

export const clearNotifications = async (notificationId?: string, all = false) => {
  try {
    if (all) {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return { success: true, deletedCount: 0 };

      const { count, error } = await supabase
        .from('notifications')
        .delete({ count: 'exact' })
        .eq('user_id', user.id);

      if (error) throw error;
      return { success: true, deletedCount: count || 0 };
    }

    if (!notificationId) {
      throw new Error('notificationId is required');
    }

    await clearNotification(notificationId);
    return { success: true };
  } catch (error: any) {
    console.error('[adminService] Error clearing notifications:', error);
    return { success: false, error: error?.message || 'Failed to clear notifications.' };
  }
};

export const sendAdminAnnouncement = async (title: string, body: string, target: string, category: string) => {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    const apiUrl = getApiUrl();

    const response = await fetch(`${apiUrl}/api/notifications/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        source: 'admin-announcement',
        idempotencyKey: `announcement:${Date.now()}`,
        eventType: category === 'ADS' ? 'AD_ANNOUNCEMENT' : 'CUSTOM_ANNOUNCEMENT',
        payload: {
          title,
          body,
          target,
        },
      }),
    });

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(result?.error || `Server returned status ${response.status}`);
    }

    return result;
  } catch (error: any) {
    console.error('[adminService] Error sending announcement:', error);
    return { success: false, error: error?.message || 'Failed to send announcement.' };
  }
};

export const triggerNotificationScheduler = async () => {
  try {
    return await withDeadline(
      async (signal) => {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        const apiUrl = getApiUrl();

        const response = await fetch(`${apiUrl}/api/notifications/scheduler`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
          },
          signal,
        });

        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(result?.error || `Server returned status ${response.status}`);
        }
        return result;
      },
      SCHEDULER_TIMEOUT_MS,
      undefined,
      'triggerNotificationScheduler',
    );
  } catch (error: any) {
    trackAdminWriteFailed('trigger-notification-scheduler', isTimeoutError(error) ? 'timeout' : 'scheduler_error');
    console.error('[adminService] Error triggering notification scheduler:', error);
    return { success: false, error: error?.message || 'Failed to trigger scheduler.' };
  }
};
