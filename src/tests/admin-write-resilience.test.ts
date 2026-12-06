import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  getSession: vi.fn(),
  dispatch: vi.fn(),
  fetch: vi.fn(),
  capture: vi.fn(),
  progress: vi.fn(),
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

vi.mock('../utils/posthog', () => ({
  posthog: { capture: state.capture },
}));

vi.mock('../utils/trpc', () => ({
  getTrpcHeaders: vi.fn().mockResolvedValue({ Authorization: 'Bearer test-token' }),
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

vi.mock('react-native', () => ({
  DeviceEventEmitter: { emit: state.progress },
}));

import { TimeoutError } from '../utils/networkResilience';
import {
  UncertainResultError,
  bulkMarkPaidInChunks,
  callAdminApi,
  runOptimisticMarkPaidAction,
  triggerNotificationScheduler,
} from '../services/adminService';

describe('admin write resilience (P1-4, P1-5, P1-6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', state.fetch);
    state.getSession.mockResolvedValue({ data: { session: { access_token: 'test-token' } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('throws UncertainResultError on write timeout (including wrapped tRPC cause) and tracks admin_write_failed', async () => {
    state.dispatch.mockRejectedValueOnce(new TimeoutError('trpc.fetch timed out after 18000ms'));
    await expect(callAdminApi('mark-payment-paid', { id: 'pay-1' })).rejects.toBeInstanceOf(
      UncertainResultError,
    );
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.capture).toHaveBeenCalledWith('admin_write_failed', {
      action: 'mark-payment-paid',
      reason: 'timeout',
    });

    vi.clearAllMocks();
    const wrappedErr = Object.assign(new Error('TRPCClientError'), {
      cause: new TimeoutError('trpc.fetch timed out after 25000ms'),
    });
    state.dispatch.mockRejectedValueOnce(wrappedErr);
    await expect(
      callAdminApi('bulk-mark-paid', { ids: ['p1'] }, { timeoutMs: 25000 }),
    ).rejects.toBeInstanceOf(UncertainResultError);
    expect(state.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'bulk-mark-paid', ids: ['p1'], operationKey: expect.any(String) }),
      { context: { timeoutMs: 25000 } },
    );
    expect(state.capture).toHaveBeenCalledWith('admin_write_failed', {
      action: 'bulk-mark-paid',
      reason: 'timeout',
    });
  });

  it('retries BUSY_RETRY once with jitter and recovers, or surfaces busy message + PostHog when exhausted', async () => {
    vi.useFakeTimers();
    state.dispatch
      .mockResolvedValueOnce({ success: false, code: 'BUSY_RETRY', error: 'Another update is in progress' })
      .mockResolvedValueOnce({ success: true, id: 'pay-1' });

    const recoverPromise = callAdminApi('mark-payment-paid', { id: 'pay-1' });
    await vi.runAllTimersAsync();
    await expect(recoverPromise).resolves.toEqual({ success: true, id: 'pay-1' });
    expect(state.dispatch).toHaveBeenCalledTimes(2);
    expect(state.capture).not.toHaveBeenCalled();

    vi.clearAllMocks();
    state.dispatch.mockResolvedValue({ success: false, code: 'BUSY_RETRY' });
    const exhaustedPromise = callAdminApi('mark-payment-paid', { id: 'pay-1' });
    await vi.runAllTimersAsync();
    await expect(exhaustedPromise).resolves.toEqual({
      success: false,
      code: 'BUSY_RETRY',
      error: 'Another update is in progress',
    });
    expect(state.dispatch).toHaveBeenCalledTimes(2);
    expect(state.capture).toHaveBeenCalledWith('admin_write_failed', {
      action: 'mark-payment-paid',
      reason: 'busy_retry',
    });
  });

  it('applies 30s timeout to triggerNotificationScheduler', async () => {
    vi.useFakeTimers();
    state.fetch.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      });
    });

    const promise = triggerNotificationScheduler();
    await vi.advanceTimersByTimeAsync(30000);
    const result = await promise;
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/timed out after 30000ms/i);
    expect(state.capture).toHaveBeenCalledWith('admin_write_failed', {
      action: 'trigger-notification-scheduler',
      reason: 'timeout',
    });
  });

  it('chunks bulk-mark-paid into 25-item batches with progress, stops on failed chunk, and returns remainingIds', async () => {
    const ids = Array.from({ length: 60 }, (_, idx) => `pay-${idx + 1}`);
    const progressEvents: Array<{ currentChunk: number; totalChunks: number }> = [];

    state.dispatch
      .mockResolvedValueOnce({
        success: true,
        count: 24,
        paid: ids.slice(0, 24),
        skipped: [ids[24]],
        failed: [],
      })
      .mockResolvedValueOnce({
        success: false,
        count: 1,
        paid: [ids[25]],
        skipped: [],
        failed: ids.slice(26, 50),
        code: 'BUSY_RETRY',
        error: 'Another update is in progress',
      });

    const result = await bulkMarkPaidInChunks(ids, {
      onProgress: ({ currentChunk, totalChunks }) => {
        progressEvents.push({ currentChunk, totalChunks });
      },
    });

    expect(progressEvents).toEqual([
      { currentChunk: 1, totalChunks: 3 },
      { currentChunk: 2, totalChunks: 3 },
    ]);
    expect(state.dispatch).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
    expect(result.paid).toHaveLength(25);
    expect(result.skipped).toEqual(['pay-25']);
    expect(result.failed).toEqual(ids.slice(26, 50));
    expect(result.remainingIds).toEqual(ids.slice(26, 60));
  });

  it('keeps optimistic state and invalidates queries on UncertainResultError in runOptimisticMarkPaidAction, while rolling back explicit failures', async () => {
    const rollback = vi.fn();
    const invalidate = vi.fn();

    state.dispatch.mockRejectedValueOnce(new TimeoutError('trpc.fetch timed out after 18000ms'));
    const uncertainOutcome = await runOptimisticMarkPaidAction({
      action: 'mark-payment-paid',
      paymentId: 'pay-1',
      applyOptimistic: async () => rollback,
      invalidate,
      successMessage: 'Payment marked as cleared.',
      failureMessage: 'Failed to mark payment as paid.',
    });

    expect(uncertainOutcome.status).toBe('uncertain');
    expect(rollback).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    state.dispatch.mockResolvedValueOnce({ success: false, error: 'Already voided' });
    const failedOutcome = await runOptimisticMarkPaidAction({
      action: 'mark-payment-paid',
      paymentId: 'pay-1',
      applyOptimistic: async () => rollback,
      invalidate,
      successMessage: 'Payment marked as cleared.',
      failureMessage: 'Failed to mark payment as paid.',
    });

    expect(failedOutcome).toEqual({
      status: 'error',
      title: 'Error',
      message: 'Already voided',
    });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
