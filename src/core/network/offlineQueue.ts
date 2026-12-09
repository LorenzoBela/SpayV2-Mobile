import NetInfo, { NetInfoState } from '@react-native-community/netinfo';
import { storage } from '../../utils/queryPersister';
import {
  extractErrorCode,
  extractErrorHttpStatus,
  isRetryableNetworkError,
  PERMANENT_NETWORK_ERROR_CODES,
} from '../../utils/networkResilience';
import { attachIdempotencyKey, ensureUuid, generateIdempotencyKey } from './idempotencyInterceptor';

export type HttpMutationMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type QueuedMutationKind = 'http' | 'admin-action';

export type AdminActionBody = Record<string, any> & { operationKey: string };

export interface AdminActionPayload {
  action: string;
  body: AdminActionBody;
}

export type DropReason =
  | 'permanent_error'
  | 'conflict'
  | 'unauthorized'
  | 'expired'
  | 'capacity'
  | 'max_retries';

export interface DroppedMutationInfo {
  id: string;
  kind: QueuedMutationKind;
  action?: string;
  url?: string;
  operationKey?: string;
  idempotencyKey: string;
  reason: DropReason;
  error: string;
  code?: string;
  status?: number;
  droppedAt: number;
}

export interface QueuedMutation {
  id: string;
  kind?: QueuedMutationKind;
  url?: string;
  method?: HttpMutationMethod;
  action?: string;
  body?: any;
  headers?: Record<string, string>;
  idempotencyKey: string;
  createdAt: number;
  retryCount: number;
  maxRetries?: number;
  lastError?: string;
  lastErrorCode?: string;
  metadata?: Record<string, any>;
}

export interface QueuedAdminActionMutation extends QueuedMutation {
  kind: 'admin-action';
  action: string;
  body: AdminActionBody;
}

export interface QueueStatus {
  pendingCount: number;
  isSyncing: boolean;
  isOffline: boolean;
  lastSyncedAt?: number;
  droppedCount?: number;
  lastDropped?: DroppedMutationInfo;
}

export interface FlushQueueResult {
  success: number;
  failed: number;
  dropped: number;
  remaining: number;
  droppedItems: DroppedMutationInfo[];
}

export type MutationExecutor = (item: QueuedMutation) => Promise<any>;
export type AdminActionExecutor = (action: string, body: AdminActionBody) => Promise<any>;

export interface OfflineQueueOptions {
  maxQueueSize?: number;
  maxItemAgeMs?: number;
  adminExecutor?: AdminActionExecutor;
  failureCauseResolver?: (result: unknown) => unknown;
  onDrop?: (dropped: DroppedMutationInfo) => void;
}

const QUEUE_STORAGE_KEY = 'SPAY_OFFLINE_MUTATION_QUEUE';
const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_MAX_QUEUE_SIZE = 50;
export const DEFAULT_MAX_ITEM_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_DROPPED_HISTORY = 20;

const TRANSIENT_ERROR_CODES = new Set([
  'BUSY_RETRY',
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
  'INTERNAL_SERVER_ERROR',
  'SERVICE_UNAVAILABLE',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
]);

const CONFLICT_CODES = new Set([
  'CONFLICT',
  'STALE_REVISION',
  'REVISION_MISMATCH',
  'SPLIT_REVISION_CONFLICT',
]);

const UNAUTHORIZED_CODES = new Set(['UNAUTHORIZED', 'FORBIDDEN']);

function extractMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (value && typeof value === 'object') {
    const record = value as Record<string, any>;
    const msg = record.error ?? record.message;
    if (typeof msg === 'string' && msg.trim().length > 0) return msg.trim();
  }
  return fallback;
}

function permanentDropReason(status?: number, code?: string): DropReason {
  if (status === 401 || status === 403 || (code && UNAUTHORIZED_CODES.has(code))) {
    return 'unauthorized';
  }
  if (status === 409 || (code && CONFLICT_CODES.has(code))) {
    return 'conflict';
  }
  return 'permanent_error';
}

interface FailureClassification {
  retryable: boolean;
  reason?: DropReason;
  error: string;
  code?: string;
  status?: number;
}

function classifyResultOrError(
  errOrResult: unknown,
  isResultPayload: boolean,
  cause?: unknown,
): FailureClassification {
  const status = extractErrorHttpStatus(errOrResult) ?? extractErrorHttpStatus(cause);
  const code = extractErrorCode(errOrResult) ?? extractErrorCode(cause);
  const error = extractMessage(
    errOrResult,
    extractMessage(cause, 'Mutation failed during sync.'),
  );

  if (code && TRANSIENT_ERROR_CODES.has(code)) {
    return { retryable: true, error, code, status };
  }
  if (status !== undefined) {
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return {
        retryable: false,
        reason: permanentDropReason(status, code),
        error,
        code,
        status,
      };
    }
    if (status >= 500 || status === 408 || status === 429) {
      return { retryable: true, error, code, status };
    }
  }
  if (code && PERMANENT_NETWORK_ERROR_CODES.has(code)) {
    return {
      retryable: false,
      reason: permanentDropReason(status, code),
      error,
      code,
      status,
    };
  }

  if (isResultPayload) {
    // An admin result `{ success: false }` with an attached transient transport cause retries;
    // a clean HTTP-200 business-rule rejection without transient code/cause is permanent.
    const retryable = cause !== undefined && isRetryableNetworkError(cause);
    return retryable
      ? { retryable: true, error, code, status }
      : { retryable: false, reason: permanentDropReason(status, code), error, code, status };
  }

  if (!isRetryableNetworkError(errOrResult) || (cause !== undefined && !isRetryableNetworkError(cause))) {
    return {
      retryable: false,
      reason: permanentDropReason(status, code),
      error,
      code,
      status,
    };
  }

  return { retryable: true, error, code, status };
}

export type EnqueueMutationInput =
  | {
      kind?: 'http';
      url: string;
      method: HttpMutationMethod;
      body?: any;
      headers?: Record<string, string>;
      idempotencyKey?: string;
      maxRetries?: number;
      metadata?: Record<string, any>;
    }
  | {
      kind?: 'admin-action';
      action: string;
      body?: Record<string, any>;
      idempotencyKey?: string;
      maxRetries?: number;
      metadata?: Record<string, any>;
    };

export class OfflineQueueManager {
  private queue: QueuedMutation[] = [];
  private droppedItems: DroppedMutationInfo[] = [];
  private isSyncing = false;
  private isOffline = false;
  private lastSyncedAt?: number;
  private listeners: Set<(status: QueueStatus) => void> = new Set();
  private droppedListeners: Set<(dropped: DroppedMutationInfo) => void> = new Set();
  private netInfoUnsubscribe?: () => void;
  private inMemoryFallback: QueuedMutation[] = [];
  private isInitialized = false;
  private readonly maxQueueSize: number;
  private readonly maxItemAgeMs: number;
  private adminExecutor?: AdminActionExecutor;
  private failureCauseResolver?: (result: unknown) => unknown;
  private onDropCallback?: (dropped: DroppedMutationInfo) => void;

  constructor(options?: OfflineQueueOptions) {
    this.maxQueueSize = Math.max(1, options?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.maxItemAgeMs = Math.max(1, options?.maxItemAgeMs ?? DEFAULT_MAX_ITEM_AGE_MS);
    this.adminExecutor = options?.adminExecutor;
    this.failureCauseResolver = options?.failureCauseResolver;
    this.onDropCallback = options?.onDrop;
    this.loadFromStorage();
  }

  public setAdminExecutor(executor?: AdminActionExecutor): void {
    this.adminExecutor = executor;
  }

  public setFailureCauseResolver(resolver?: (result: unknown) => unknown): void {
    this.failureCauseResolver = resolver;
  }

  private isAdminActionItem(item: Partial<QueuedMutation>): boolean {
    return item.kind === 'admin-action' || (!item.url && typeof item.action === 'string' && item.action.length > 0);
  }

  private normalizeLoadedItem(raw: QueuedMutation): QueuedMutation {
    if (this.isAdminActionItem(raw)) {
      const operationKey = ensureUuid(raw.body?.operationKey ?? raw.idempotencyKey);
      return {
        ...raw,
        kind: 'admin-action',
        body: { ...(raw.body && typeof raw.body === 'object' ? raw.body : {}), operationKey },
        idempotencyKey: operationKey,
        createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
        retryCount: typeof raw.retryCount === 'number' && raw.retryCount >= 0 ? raw.retryCount : 0,
      };
    }
    return {
      ...raw,
      kind: raw.kind ?? 'http',
      createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
      retryCount: typeof raw.retryCount === 'number' && raw.retryCount >= 0 ? raw.retryCount : 0,
    };
  }

  private recordDropped(
    item: QueuedMutation,
    reason: DropReason,
    error: string,
    code?: string,
    status?: number,
  ): DroppedMutationInfo {
    const kind: QueuedMutationKind = this.isAdminActionItem(item) ? 'admin-action' : 'http';
    const info: DroppedMutationInfo = {
      id: item.id,
      kind,
      action: item.action,
      url: item.url,
      operationKey: kind === 'admin-action' ? item.body?.operationKey ?? item.idempotencyKey : undefined,
      idempotencyKey: item.idempotencyKey,
      reason,
      error,
      ...(code ? { code } : {}),
      ...(status !== undefined ? { status } : {}),
      droppedAt: Date.now(),
    };
    this.droppedItems.push(info);
    if (this.droppedItems.length > MAX_DROPPED_HISTORY) {
      this.droppedItems = this.droppedItems.slice(-MAX_DROPPED_HISTORY);
    }
    try {
      this.onDropCallback?.(info);
    } catch {}
    for (const listener of [...this.droppedListeners]) {
      try {
        listener(info);
      } catch {}
    }
    return info;
  }

  private pruneExpiredItems(now = Date.now(), persist = true): DroppedMutationInfo[] {
    if (this.queue.length === 0) return [];
    const kept: QueuedMutation[] = [];
    const expiredDrops: DroppedMutationInfo[] = [];

    for (const item of this.queue) {
      if (now - item.createdAt > this.maxItemAgeMs) {
        expiredDrops.push(
          this.recordDropped(
            item,
            'expired',
            `Queued ${item.action ?? item.url ?? 'mutation'} expired after ${Math.round(this.maxItemAgeMs / 3600000)}h.`,
          ),
        );
      } else {
        kept.push(item);
      }
    }

    if (expiredDrops.length > 0) {
      this.queue = kept;
      if (persist) {
        this.saveToStorage();
      }
    }
    return expiredDrops;
  }

  /**
   * Loads saved queue from MMKV / Storage into memory cache.
   */
  public loadFromStorage(): QueuedMutation[] {
    let loadedChanged = false;
    try {
      const raw = storage.getString ? storage.getString(QUEUE_STORAGE_KEY) : null;
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.queue = parsed.map((item) => this.normalizeLoadedItem(item));
        } else {
          this.queue = [...this.inMemoryFallback];
        }
      } else {
        this.queue = [...this.inMemoryFallback];
      }
    } catch {
      this.queue = [...this.inMemoryFallback];
    }
    this.isInitialized = true;

    const expired = this.pruneExpiredItems(Date.now(), false);
    if (expired.length > 0) loadedChanged = true;

    while (this.queue.length > this.maxQueueSize) {
      const evicted = this.queue.shift();
      if (evicted) {
        this.recordDropped(evicted, 'capacity', 'Offline queue size cap exceeded; oldest item dropped.');
        loadedChanged = true;
      }
    }

    if (loadedChanged) {
      this.saveToStorage();
    }
    return this.queue;
  }

  /**
   * Persists current memory queue to MMKV / Storage.
   */
  private saveToStorage(): void {
    try {
      this.inMemoryFallback = [...this.queue];
      if (storage.set) {
        storage.set(QUEUE_STORAGE_KEY, JSON.stringify(this.queue));
      }
    } catch (e) {
      console.warn('[OfflineQueue] Failed to persist queue to storage:', e);
      this.inMemoryFallback = [...this.queue];
    }
    this.notifyListeners();
  }

  private enforceQueueCapacity(): void {
    while (this.queue.length >= this.maxQueueSize) {
      const evicted = this.queue.shift();
      if (evicted) {
        this.recordDropped(
          evicted,
          'capacity',
          `Offline queue full (max ${this.maxQueueSize}); oldest action dropped.`,
        );
      }
    }
  }

  /**
   * Enqueues a typed admin action mutation (`{ action, body: { ...body, operationKey: UUID } }`)
   * ensuring `operationKey` is always a valid UUID.
   */
  public async enqueueAdminAction(
    action: string,
    body: Record<string, any> = {},
    opts?: {
      operationKey?: string;
      maxRetries?: number;
      metadata?: Record<string, any>;
    },
  ): Promise<QueuedAdminActionMutation> {
    return (await this.enqueue({
      kind: 'admin-action',
      action,
      body: {
        ...body,
        ...(opts?.operationKey ? { operationKey: opts.operationKey } : {}),
      },
      idempotencyKey: opts?.operationKey,
      maxRetries: opts?.maxRetries,
      metadata: opts?.metadata,
    })) as QueuedAdminActionMutation;
  }

  /**
   * Adds a mutation request (HTTP or typed admin action) to the offline queue.
   * Generates or preserves idempotency key (enforcing UUID for admin actions).
   */
  public async enqueue(mutation: EnqueueMutationInput): Promise<QueuedMutation> {
    if (!this.isInitialized) {
      this.loadFromStorage();
    }

    this.pruneExpiredItems();

    if ('action' in mutation && typeof mutation.action === 'string' && mutation.action.length > 0) {
      const operationKey = ensureUuid(mutation.body?.operationKey ?? mutation.idempotencyKey);
      const existing = this.queue.find(
        (item) => this.isAdminActionItem(item) && item.idempotencyKey === operationKey,
      );
      if (existing) {
        return existing;
      }

      this.enforceQueueCapacity();

      const queuedAdminItem: QueuedAdminActionMutation = {
        id: `queue_${Date.now()}_${generateIdempotencyKey().slice(0, 8)}`,
        kind: 'admin-action',
        action: mutation.action,
        body: {
          ...(mutation.body && typeof mutation.body === 'object' ? mutation.body : {}),
          operationKey,
        },
        idempotencyKey: operationKey,
        createdAt: Date.now(),
        retryCount: 0,
        maxRetries: mutation.maxRetries ?? DEFAULT_MAX_RETRIES,
        metadata: mutation.metadata,
      };

      this.queue.push(queuedAdminItem);
      this.saveToStorage();
      return queuedAdminItem;
    }

    const httpMutation = mutation as Extract<EnqueueMutationInput, { url: string; method: HttpMutationMethod }>;
    this.enforceQueueCapacity();

    const { headers, idempotencyKey } = attachIdempotencyKey(
      httpMutation.headers,
      httpMutation.idempotencyKey,
    );

    const queuedItem: QueuedMutation = {
      id: `queue_${Date.now()}_${generateIdempotencyKey().slice(0, 8)}`,
      kind: 'http',
      url: httpMutation.url,
      method: httpMutation.method,
      body: httpMutation.body,
      headers,
      idempotencyKey,
      createdAt: Date.now(),
      retryCount: 0,
      maxRetries: httpMutation.maxRetries ?? DEFAULT_MAX_RETRIES,
      metadata: httpMutation.metadata,
    };

    this.queue.push(queuedItem);
    this.saveToStorage();
    return queuedItem;
  }

  /**
   * Removes a specific item from the queue by ID.
   */
  public async dequeue(id: string): Promise<boolean> {
    const initialLength = this.queue.length;
    this.queue = this.queue.filter((item) => item.id !== id);
    if (this.queue.length !== initialLength) {
      this.saveToStorage();
      return true;
    }
    return false;
  }

  /**
   * Returns a copy of all pending non-expired queued mutations.
   */
  public async getQueue(): Promise<QueuedMutation[]> {
    if (!this.isInitialized) {
      this.loadFromStorage();
    }
    this.pruneExpiredItems();
    return [...this.queue];
  }

  /**
   * Synchronous getter for pending non-expired queue items.
   */
  public getQueueSync(): QueuedMutation[] {
    if (!this.isInitialized) {
      this.loadFromStorage();
    }
    this.pruneExpiredItems();
    return [...this.queue];
  }

  public getDroppedItems(): DroppedMutationInfo[] {
    return [...this.droppedItems];
  }

  public clearDroppedItems(): void {
    this.droppedItems = [];
    this.notifyListeners();
  }

  public subscribeDropped(listener: (dropped: DroppedMutationInfo) => void): () => void {
    this.droppedListeners.add(listener);
    return () => {
      this.droppedListeners.delete(listener);
    };
  }

  /**
   * Clears all items in the queue.
   */
  public async clearQueue(): Promise<void> {
    this.queue = [];
    this.saveToStorage();
  }

  /**
   * Returns current status snapshot.
   */
  public getStatus(): QueueStatus {
    return {
      pendingCount: this.queue.length,
      isSyncing: this.isSyncing,
      isOffline: this.isOffline,
      lastSyncedAt: this.lastSyncedAt,
      droppedCount: this.droppedItems.length,
      lastDropped: this.droppedItems[this.droppedItems.length - 1],
    };
  }

  /**
   * Subscribes a listener to queue status updates.
   */
  public subscribeStatus(listener: (status: QueueStatus) => void): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    const status = this.getStatus();
    this.listeners.forEach((listener) => listener(status));
  }

  /**
   * Updates offline state flag.
   */
  public setOfflineState(offline: boolean): void {
    if (this.isOffline === offline) return;
    this.isOffline = offline;
    this.notifyListeners();
  }

  private async executeAdminAction(item: QueuedMutation): Promise<any> {
    const action = item.action;
    if (!action) {
      throw Object.assign(new Error('Missing admin action name in queued mutation.'), { status: 400 });
    }
    const operationKey = ensureUuid(item.body?.operationKey ?? item.idempotencyKey);
    const body: AdminActionBody = {
      ...(item.body && typeof item.body === 'object' ? item.body : {}),
      operationKey,
    };

    if (this.adminExecutor) {
      return this.adminExecutor(action, body);
    }
    const adminService = require('../../services/adminService') as {
      callAdminApi: (
        action: string,
        body?: any,
        opts?: { skipOfflineQueue?: boolean },
      ) => Promise<any>;
    };
    return adminService.callAdminApi(action, body, { skipOfflineQueue: true });
  }

  /**
   * Default mutation executor using standard fetch.
   */
  private async defaultExecutor(item: QueuedMutation): Promise<any> {
    if (!item.url || !item.method) {
      throw Object.assign(new Error('Missing HTTP url/method in queued mutation.'), { status: 400 });
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...item.headers,
      'X-Idempotency-Key': item.idempotencyKey,
    };

    const res = await fetch(item.url, {
      method: item.method,
      headers,
      body: item.body ? JSON.stringify(item.body) : undefined,
    });

    if (!res.ok) {
      let errorCode: string | undefined;
      let errorMessage = `HTTP error ${res.status}: ${res.statusText}`;
      try {
        const parsed = await res.json();
        errorMessage = parsed?.error || parsed?.message || errorMessage;
        errorCode = typeof parsed?.code === 'string' ? parsed.code : undefined;
      } catch {}
      throw Object.assign(new Error(errorMessage), {
        status: res.status,
        ...(errorCode ? { code: errorCode } : {}),
      });
    }

    try {
      return await res.json();
    } catch {
      return null;
    }
  }

  /**
   * Flushes all queued mutations sequentially in FIFO order.
   */
  public async flushQueue(executor?: MutationExecutor): Promise<FlushQueueResult> {
    if (!this.isInitialized) {
      this.loadFromStorage();
    }

    const preExpired = this.pruneExpiredItems();
    const droppedInFlush: DroppedMutationInfo[] = [...preExpired];

    if (this.isSyncing || this.queue.length === 0) {
      return {
        success: 0,
        failed: preExpired.length,
        dropped: preExpired.length,
        remaining: this.queue.length,
        droppedItems: droppedInFlush,
      };
    }

    this.isSyncing = true;
    this.notifyListeners();

    let success = 0;
    let failed = preExpired.length;
    const exec: MutationExecutor = executor
      ? executor
      : (item) =>
          this.isAdminActionItem(item)
            ? this.executeAdminAction(item)
            : this.defaultExecutor(item);

    try {
      // Process FIFO copy of current items
      const itemsToProcess = [...this.queue];

      for (const item of itemsToProcess) {
        if (Date.now() - item.createdAt > this.maxItemAgeMs) {
          failed++;
          const drop = this.recordDropped(
            item,
            'expired',
            `Queued ${item.action ?? item.url ?? 'mutation'} expired before sync.`,
          );
          droppedInFlush.push(drop);
          await this.dequeue(item.id);
          continue;
        }

        try {
          const result = await exec(item);
          if (result && typeof result === 'object' && result.success === false) {
            failed++;
            const classification = classifyResultOrError(
              result,
              true,
              this.failureCauseResolver?.(result),
            );
            if (!(await this.settleFailedAttempt(item, classification, droppedInFlush))) break;
            continue;
          }

          await this.dequeue(item.id);
          success++;
        } catch (err: any) {
          failed++;
          const classification = classifyResultOrError(
            err,
            false,
            this.failureCauseResolver?.(err),
          );
          if (!(await this.settleFailedAttempt(item, classification, droppedInFlush))) break;
        }
      }
    } finally {
      this.isSyncing = false;
      this.lastSyncedAt = Date.now();
      this.notifyListeners();
    }

    return {
      success,
      failed,
      dropped: droppedInFlush.length,
      remaining: this.queue.length,
      droppedItems: droppedInFlush,
    };
  }

  private async settleFailedAttempt(
    item: QueuedMutation,
    classification: FailureClassification,
    droppedInFlush: DroppedMutationInfo[],
  ): Promise<boolean> {
    if (!classification.retryable) {
      droppedInFlush.push(
        this.recordDropped(
          item,
          classification.reason ?? 'permanent_error',
          classification.error,
          classification.code,
          classification.status,
        ),
      );
      await this.dequeue(item.id);
      return true;
    }

    item.retryCount += 1;
    item.lastError = classification.error;
    item.lastErrorCode = classification.code;

    const maxRetries = item.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (item.retryCount >= maxRetries) {
      console.warn(`[OfflineQueue] Item ${item.id} reached max retries (${maxRetries}). Dequeuing.`);
      droppedInFlush.push(
        this.recordDropped(item, 'max_retries', classification.error, classification.code),
      );
      await this.dequeue(item.id);
      return true;
    }

    const idx = this.queue.findIndex((q) => q.id === item.id);
    if (idx !== -1) {
      this.queue[idx] = { ...item };
      this.saveToStorage();
    }
    // Stop sequential flush on transient failure to preserve FIFO ordering and avoid offline hammering.
    return false;
  }

  /**
   * Starts listening to NetInfo status.
   * Auto-flushes when connection is restored (offline -> online transition).
   */
  public initAutoFlush(executor?: MutationExecutor): () => void {
    if (this.netInfoUnsubscribe) {
      return this.netInfoUnsubscribe;
    }
    if (typeof NetInfo?.addEventListener !== 'function') {
      return () => {};
    }

    let wasOffline = false;

    this.netInfoUnsubscribe = NetInfo.addEventListener((state: NetInfoState) => {
      const isConnected = Boolean(state?.isConnected && state?.isInternetReachable !== false);
      this.setOfflineState(!isConnected);

      if (!isConnected) {
        wasOffline = true;
      } else if (wasOffline || this.queue.length > 0) {
        wasOffline = false;
        console.log('[OfflineQueue] NetInfo reconnected. Triggering auto-flush of queued mutations...');
        void this.flushQueue(executor);
      }
    });

    return () => {
      if (this.netInfoUnsubscribe) {
        this.netInfoUnsubscribe();
        this.netInfoUnsubscribe = undefined;
      }
    };
  }
}

export const offlineQueue = new OfflineQueueManager();
