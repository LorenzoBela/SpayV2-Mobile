import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';
import NetInfo from '@react-native-community/netinfo';
import {
  DEFAULT_MAX_ITEM_AGE_MS,
  DEFAULT_MAX_QUEUE_SIZE,
  offlineQueue,
  OfflineQueueManager,
  QueuedMutation,
} from '../offlineQueue';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('Offline Mutation Queue Module', () => {
  let queueInstance: OfflineQueueManager;

  beforeEach(async () => {
    queueInstance = new OfflineQueueManager();
    await queueInstance.clearQueue();
  });

  describe('Enqueue & Storage Persistence', () => {
    it('enqueues a new mutation with generated idempotency key and default retry count', async () => {
      const item = await queueInstance.enqueue({
        url: 'https://api.spay.com/v1/orders',
        method: 'POST',
        body: { amount: 500, currency: 'PHP' },
      });

      expect(item).toBeDefined();
      expect(item.id).toMatch(/^queue_/);
      expect(item.url).toBe('https://api.spay.com/v1/orders');
      expect(item.method).toBe('POST');
      expect(item.idempotencyKey).toBeDefined();
      expect(item.retryCount).toBe(0);
      expect(item.maxRetries).toBe(5);

      const queue = await queueInstance.getQueue();
      expect(queue.length).toBe(1);
      expect(queue[0].id).toBe(item.id);
    });

    it('preserves an existing idempotency key when provided', async () => {
      const customKey = 'pre-existing-idempotency-key-777';
      const item = await queueInstance.enqueue({
        url: 'https://api.spay.com/v1/transfers',
        method: 'PUT',
        idempotencyKey: customKey,
      });

      expect(item.idempotencyKey).toBe(customKey);
    });

    it('returns synchronous queue items via getQueueSync', async () => {
      await queueInstance.enqueue({
        url: 'https://api.spay.com/v1/user/settings',
        method: 'PATCH',
        body: { theme: 'dark' },
      });

      const syncQueue = queueInstance.getQueueSync();
      expect(syncQueue.length).toBe(1);
      expect(syncQueue[0].method).toBe('PATCH');
    });
  });

  describe('Dequeue & Clear Queue', () => {
    it('dequeues an item by ID', async () => {
      const item1 = await queueInstance.enqueue({ url: '/url1', method: 'POST' });
      const item2 = await queueInstance.enqueue({ url: '/url2', method: 'POST' });

      expect((await queueInstance.getQueue()).length).toBe(2);

      const removed = await queueInstance.dequeue(item1.id);
      expect(removed).toBe(true);

      const remaining = await queueInstance.getQueue();
      expect(remaining.length).toBe(1);
      expect(remaining[0].id).toBe(item2.id);
    });

    it('clears all items in the queue', async () => {
      await queueInstance.enqueue({ url: '/url1', method: 'POST' });
      await queueInstance.enqueue({ url: '/url2', method: 'POST' });

      await queueInstance.clearQueue();
      expect((await queueInstance.getQueue()).length).toBe(0);
    });
  });

  describe('flushQueue Execution Flow', () => {
    it('processes queued mutations sequentially in FIFO order using custom executor', async () => {
      const item1 = await queueInstance.enqueue({ url: '/action1', method: 'POST' });
      const item2 = await queueInstance.enqueue({ url: '/action2', method: 'PUT' });

      const executedIds: string[] = [];
      const mockExecutor = vi.fn(async (item: QueuedMutation) => {
        executedIds.push(item.id);
        return { success: true };
      });

      const result = await queueInstance.flushQueue(mockExecutor);

      expect(result.success).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.remaining).toBe(0);
      expect(executedIds).toEqual([item1.id, item2.id]);
      expect((await queueInstance.getQueue()).length).toBe(0);
    });

    it('increments retryCount on failure and retains item if below maxRetries', async () => {
      const item = await queueInstance.enqueue({
        url: '/flaky-endpoint',
        method: 'POST',
        maxRetries: 3,
      });

      const failingExecutor = vi.fn(async () => {
        throw new Error('Network timeout');
      });

      const result = await queueInstance.flushQueue(failingExecutor);

      expect(result.success).toBe(0);
      expect(result.failed).toBe(1);

      const queue = await queueInstance.getQueue();
      expect(queue.length).toBe(1);
      expect(queue[0].id).toBe(item.id);
      expect(queue[0].retryCount).toBe(1);
    });

    it('dequeues item when retryCount reaches maxRetries', async () => {
      const item = await queueInstance.enqueue({
        url: '/dead-endpoint',
        method: 'POST',
        maxRetries: 1,
      });

      const failingExecutor = vi.fn(async () => {
        throw new Error('Permanent 500 server error');
      });

      const result = await queueInstance.flushQueue(failingExecutor);

      expect(result.failed).toBe(1);
      expect(result.remaining).toBe(0);
      expect((await queueInstance.getQueue()).length).toBe(0);
    });
  });

  describe('Status Subscription & Offline State', () => {
    it('notifies status subscribers on queue changes', async () => {
      const statusHistory: number[] = [];
      const unsubscribe = queueInstance.subscribeStatus((status) => {
        statusHistory.push(status.pendingCount);
      });

      await queueInstance.enqueue({ url: '/test1', method: 'POST' });
      await queueInstance.enqueue({ url: '/test2', method: 'POST' });
      await queueInstance.clearQueue();

      unsubscribe();

      expect(statusHistory.length).toBeGreaterThanOrEqual(3);
      expect(statusHistory[statusHistory.length - 1]).toBe(0);
    });
  });

  describe('P3-4 Typed Admin Actions, Staleness & Conflict Policy', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('enqueues typed admin action with guaranteed UUID operationKey and deduplicates identical keys', async () => {
      const validUuid = '11111111-2222-4333-8444-555555555555';
      const first = await queueInstance.enqueueAdminAction('mark-payment-paid', {
        id: 'pay-1',
        operationKey: validUuid,
      });
      expect(first.kind).toBe('admin-action');
      expect(first.action).toBe('mark-payment-paid');
      expect(first.body).toEqual({ id: 'pay-1', operationKey: validUuid });
      expect(first.idempotencyKey).toBe(validUuid);

      // Duplicate operationKey is ignored
      const dup = await queueInstance.enqueueAdminAction('mark-payment-paid', {
        id: 'pay-1',
        operationKey: validUuid,
      });
      expect(dup.id).toBe(first.id);
      expect(queueInstance.getQueueSync()).toHaveLength(1);

      // Invalid/non-UUID operationKey is replaced with a valid UUID
      const invalidReplaced = await queueInstance.enqueue({
        kind: 'admin-action',
        action: 'edit-order',
        body: { orderId: 'ord-1', operationKey: 'not-a-uuid' },
      });
      expect(invalidReplaced.body.operationKey).toMatch(UUID_RE);
      expect(invalidReplaced.idempotencyKey).toBe(invalidReplaced.body.operationKey);
      expect(queueInstance.getQueueSync()).toHaveLength(2);
    });

    it('preserves the exact UUID operationKey across transient BUSY_RETRY / 5xx retries until success', async () => {
      const callerUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const seenKeys: string[] = [];
      let attempts = 0;

      const mgr = new OfflineQueueManager({
        adminExecutor: async (_action, body) => {
          seenKeys.push(body.operationKey);
          attempts += 1;
          if (attempts === 1) {
            return { success: false, code: 'BUSY_RETRY', error: 'Another update is in progress' };
          }
          if (attempts === 2) {
            throw Object.assign(new Error('Service Unavailable'), { status: 503 });
          }
          return { success: true };
        },
      });
      await mgr.clearQueue();

      await mgr.enqueueAdminAction('edit-order', {
        orderId: 'ord-42',
        itemName: 'Keyboard',
        operationKey: callerUuid,
      });

      const flush1 = await mgr.flushQueue();
      expect(flush1.success).toBe(0);
      expect(flush1.failed).toBe(1);
      expect(flush1.dropped).toBe(0);
      expect(flush1.remaining).toBe(1);
      expect(mgr.getQueueSync()[0].retryCount).toBe(1);

      const flush2 = await mgr.flushQueue();
      expect(flush2.success).toBe(0);
      expect(flush2.remaining).toBe(1);
      expect(mgr.getQueueSync()[0].retryCount).toBe(2);

      const flush3 = await mgr.flushQueue();
      expect(flush3.success).toBe(1);
      expect(flush3.remaining).toBe(0);
      expect(seenKeys).toEqual([callerUuid, callerUuid, callerUuid]);
    });

    it('drops & surfaces permanent 4xx, CONFLICT, UNAUTHORIZED, and business errors immediately while continuing flush', async () => {
      const droppedEvents: any[] = [];
      const executed: string[] = [];

      const mgr = new OfflineQueueManager({
        onDrop: (info) => droppedEvents.push(info),
        adminExecutor: async (action, body) => {
          executed.push(`${action}:${body.id}`);
          if (body.id === 'conflict-item') {
            return { success: false, code: 'CONFLICT', error: 'Order revision mismatch' };
          }
          if (body.id === 'unauth-item') {
            throw { data: { httpStatus: 401, code: 'UNAUTHORIZED' }, message: 'Unauthorized' };
          }
          if (body.id === 'bad-400') {
            throw Object.assign(new Error('Invalid amount'), { status: 400 });
          }
          return { success: true };
        },
      });
      await mgr.clearQueue();

      await mgr.enqueueAdminAction('edit-order', { id: 'conflict-item' });
      await mgr.enqueueAdminAction('mark-payment-paid', { id: 'unauth-item' });
      await mgr.enqueueAdminAction('update-setting', { id: 'bad-400' });
      await mgr.enqueueAdminAction('mark-payment-paid', { id: 'good-item' });

      const result = await mgr.flushQueue();
      expect(executed).toEqual([
        'edit-order:conflict-item',
        'mark-payment-paid:unauth-item',
        'update-setting:bad-400',
        'mark-payment-paid:good-item',
      ]);
      expect(result.success).toBe(1);
      expect(result.dropped).toBe(3);
      expect(result.remaining).toBe(0);
      expect(droppedEvents.map((d) => d.reason)).toEqual([
        'conflict',
        'unauthorized',
        'permanent_error',
      ]);
      expect(mgr.getDroppedItems()).toHaveLength(3);
      expect(mgr.getStatus().droppedCount).toBe(3);
    });

    it('enforces 50-item queue cap by dropping oldest item and surfacing capacity drop', async () => {
      expect(DEFAULT_MAX_QUEUE_SIZE).toBe(50);
      const mgr = new OfflineQueueManager();
      await mgr.clearQueue();

      for (let i = 0; i < 53; i += 1) {
        await mgr.enqueueAdminAction('mark-payment-paid', { id: `pay-${i}` });
      }

      const items = mgr.getQueueSync();
      expect(items).toHaveLength(50);
      expect(items[0].body.id).toBe('pay-3');
      expect(items[49].body.id).toBe('pay-52');
      expect(mgr.getDroppedItems().map((d) => d.reason)).toEqual([
        'capacity',
        'capacity',
        'capacity',
      ]);
    });

    it('enforces 24h max age staleness policy by pruning & surfacing expired items before flush', async () => {
      expect(DEFAULT_MAX_ITEM_AGE_MS).toBe(24 * 60 * 60 * 1000);
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-09T00:00:00Z'));

      const execSpy = vi.fn(async () => ({ success: true }));
      const mgr = new OfflineQueueManager({ adminExecutor: execSpy });
      await mgr.clearQueue();

      await mgr.enqueueAdminAction('mark-payment-paid', { id: 'stale-pay' });
      vi.advanceTimersByTime(23 * 60 * 60 * 1000);
      await mgr.enqueueAdminAction('mark-payment-paid', { id: 'fresh-pay' });
      vi.advanceTimersByTime(2 * 60 * 60 * 1000); // stale-pay is now 25h old; fresh-pay is 2h old

      const result = await mgr.flushQueue();
      expect(execSpy).toHaveBeenCalledTimes(1);
      expect(execSpy).toHaveBeenCalledWith('mark-payment-paid', expect.objectContaining({ id: 'fresh-pay' }));
      expect(result.success).toBe(1);
      expect(result.dropped).toBe(1);
      expect(result.droppedItems[0].reason).toBe('expired');
      expect(result.remaining).toBe(0);
    });

    it('auto-flushes queued admin actions when NetInfo reconnects', async () => {
      const execSpy = vi.fn(async () => ({ success: true }));
      const stopAutoFlush = offlineQueue.initAutoFlush(execSpy);

      (NetInfo as any).__triggerChange({ isConnected: false, isInternetReachable: false });
      expect(offlineQueue.getStatus().isOffline).toBe(true);

      const queued = await offlineQueue.enqueueAdminAction('mark-payment-paid', { id: 'pay-reconnect' });
      expect(queued.body.operationKey).toMatch(UUID_RE);
      expect(execSpy).not.toHaveBeenCalled();

      (NetInfo as any).__triggerChange({ isConnected: true, isInternetReachable: true });
      await new Promise((r) => setTimeout(r, 10));

      expect(offlineQueue.getStatus().isOffline).toBe(false);
      expect(execSpy).toHaveBeenCalledTimes(1);
      expect(execSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'admin-action',
          action: 'mark-payment-paid',
          body: expect.objectContaining({ id: 'pay-reconnect', operationKey: queued.body.operationKey }),
        }),
      );
      expect(offlineQueue.getQueueSync()).toHaveLength(0);
      stopAutoFlush();
    });
  });
});
