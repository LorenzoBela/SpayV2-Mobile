import { NativeModules, Platform } from 'react-native';
import { supabase } from './supabase';
import NetInfo from '@react-native-community/netinfo';
import dayjs from 'dayjs';
import { getLinkedProfileForCurrentUser } from './authProfile';
import { callAdminApi } from '../services/adminService';
import { getSharedCreditLimits } from '../services/sharedCreditService';
import { queryClient } from './queryClient';
import { personalOrder } from './personal-liability';
import { throwIfSplitReaderUpgrade } from './split-reader-contract';
import { buildWidgetPayloadV2, type WidgetError } from '../widgets/contract';
import { withDeadline } from './networkResilience';

const { SpayWidgetModule } = NativeModules;

let lastSyncTimestamp = 0;
let widgetDataGeneration = 0;
const SYNC_THROTTLE_MS = 3000;
const widgetPayloadV2 = process.env.EXPO_PUBLIC_WIDGET_PAYLOAD_V2 !== 'false';
class WidgetOfflineError extends Error {}

export function clearWidgetData() {
  widgetDataGeneration++;
  lastSyncTimestamp = 0;
  if (Platform.OS !== 'android' || !SpayWidgetModule) return;
  if (typeof SpayWidgetModule.clear === 'function') {
    SpayWidgetModule.clear();
  } else {
    SpayWidgetModule.updateWidgetData(JSON.stringify({ isLoggedIn: false }));
  }
}

export async function syncWidgetData(force = false, externalSignal?: AbortSignal) {
  // Guard for platform and module existence
  if (Platform.OS !== 'android' || !SpayWidgetModule) {
    return;
  }

  // Throttle sync operations to prevent rapid redundant executions unless forced
  const now = Date.now();
  if (!force && now - lastSyncTimestamp < SYNC_THROTTLE_MS) {
    return;
  }
  lastSyncTimestamp = now;
  const generation = ++widgetDataGeneration;

  try {
    await withDeadline((signal) => fetchAndPublishWidgetData(force, generation, signal), 15_000, externalSignal, 'Widget sync');
  } catch (error) {
    if (generation !== widgetDataGeneration || (externalSignal?.aborted && externalSignal.reason?.name !== 'TimeoutError')) return;
    lastSyncTimestamp = 0;
    const code: WidgetError['code'] = error instanceof WidgetOfflineError ? 'offline'
      : ((error instanceof Error && error.name === 'TimeoutError') || externalSignal?.reason?.name === 'TimeoutError') ? 'timeout' : 'server';
    SpayWidgetModule.updateWidgetError?.(JSON.stringify({ code, at: Date.now() }));
  }
}

async function fetchAndPublishWidgetData(force: boolean, generation: number, signal: AbortSignal) {
  // Check auth session
  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  if (generation !== widgetDataGeneration || signal.aborted) return;
  if (sessionError) throw sessionError;
  if (!session) {
    clearWidgetData();
    return;
  }

  const netState = await NetInfo.fetch();
  if (signal.aborted) return;
  if (netState.isConnected === false || netState.isInternetReachable === false) throw new WidgetOfflineError();

  // Resolve profile details securely using Google SSO or email identity
  const { profile, profileId } = await getLinkedProfileForCurrentUser();
  if (generation !== widgetDataGeneration || signal.aborted) return;
  const effectiveProfileId = profileId || session.user.id;
  if (!effectiveProfileId) {
    clearWidgetData();
    return;
  }

  const firstName = profile?.name || session.user.user_metadata?.full_name || session.user.email?.split('@')[0] || 'Premium Member';
  const role = (profile?.role || 'client').toLowerCase();

  const limits = await getSharedCreditLimits(force, signal);
  const globalLimit = limits.limit;
  const globalUnpaid = limits.unpaid;
  const globalAvailable = Math.max(0, globalLimit - globalUnpaid);

  // Initial base payload structure
  let payload: any = {
    isLoggedIn: true,
    isOffline: false,
    firstName,
    role,
    availableCredit: globalAvailable,
    baselineLimit: globalLimit,
  };
  let adminWidget: Parameters<typeof buildWidgetPayloadV2>[0]['admin'];

  // Read local TanStack Query cache via tuple keys without JSON.stringify allocations
  let cachedOrdersData: any = null;
  let cachedPaymentsData: any = null;
  try {
    const allQueries = queryClient.getQueryCache().getAll();
    for (const query of allQueries) {
      const key = query.queryKey;
      if (!Array.isArray(key) || key.length === 0) continue;
      const head = key[0];
      const group = Array.isArray(head) ? head[0] : head;
      const proc = Array.isArray(head) ? head[1] : key[1];
      if (group === 'dashboard' && proc === 'summary') {
        const summary = query.state.data as any;
        cachedOrdersData = summary?.orders;
        cachedPaymentsData = summary?.payments;
      } else if (group === 'orders' && proc === 'list') {
        cachedOrdersData = query.state.data;
      } else if (group === 'payments' && proc === 'listClient') {
        cachedPaymentsData = query.state.data;
      }
    }
  } catch (e) {
    console.warn('[widgetSync] Error reading queryCache:', e);
  }

  // Client specific queries (run for everyone, including admins)
  let dbOrders: any[] | null = null;
  if (cachedOrdersData?.orders) {
    dbOrders = cachedOrdersData.orders.map((o: any) => ({
      id: o.id,
      item_name: o.itemName || o.item_name,
      amount: o.amount,
      installment_months: o.installmentMonths || o.installment_months,
      order_date: o.orderDate || o.order_date,
      is_paid: o.isPaid ?? o.is_paid,
    }));
  } else {
    const { data: participations, error: participationError } = await supabase
      .from('order_participants')
      .select('id, order_id, split_amount, is_paid')
      .eq('user_id', effectiveProfileId).abortSignal(signal);
    throwIfSplitReaderUpgrade(participationError);
    if (participationError) throw participationError;

    const participantOrderIds = (participations || []).map((p: any) => p.order_id);
    const participantByOrderId = new Map<string, any>();
    (participations || []).forEach((p: any) => participantByOrderId.set(p.order_id, p));

    const { data: owned, error: ownedError } = await supabase
      .from('orders')
      .select('id, item_name, amount, installment_months, order_date, is_paid, is_shared, split_config')
      .eq('user_id', effectiveProfileId).abortSignal(signal);
    throwIfSplitReaderUpgrade(ownedError);
    if (ownedError) throw ownedError;

    let shared: any[] = [];
    if (participantOrderIds.length > 0) {
      const { data: fetchedShared, error: sharedError } = await supabase
        .from('orders')
        .select('id, item_name, amount, installment_months, order_date, is_paid, is_shared, split_config')
        .in('id', participantOrderIds).abortSignal(signal);
      throwIfSplitReaderUpgrade(sharedError);
      if (sharedError) throw sharedError;
      if (fetchedShared) shared = fetchedShared;
    }

    const combinedMap = new Map<string, any>();
    (owned || []).forEach((o: any) => combinedMap.set(o.id, o));
    shared.forEach((o: any) => {
      if (!combinedMap.has(o.id)) {
        const part = participantByOrderId.get(o.id);
        combinedMap.set(o.id, {
          ...o,
          orderTotal: o.amount,
          amount: part ? Number(part.split_amount ?? 0) : o.amount,
          is_paid: part ? part.is_paid : o.is_paid,
          is_participant: true,
          participant_id: part?.id,
        });
      }
    });

    dbOrders = Array.from(combinedMap.values(), order => personalOrder(order, participantByOrderId.get(order.id), effectiveProfileId));
  }

  let billingCycles: any[] = [];
  let upcomingInstallments: any[] = [];
  let recentTransactions: any[] = [];
  let repaymentStreak = 0;
  let creditHealthScore = 85;
  let healthTier = 'Bronze';

  if (dbOrders && dbOrders.length > 0) {
    const orderIds = dbOrders.map(o => o.id);
    let dbPayments: any[] | null = null;

    if (cachedPaymentsData?.payments) {
      dbPayments = cachedPaymentsData.payments.map((p: any) => ({
        id: p.id,
        order_id: p.orderId || p.order_id,
        due_date: p.rawDueDate || p.dueDate || p.due_date,
        amount_due: p.amountDue ?? p.amount_due,
        is_paid: p.isPaid ?? p.is_paid,
        payment_date: p.paymentDate || p.payment_date,
        month_number: p.monthNumber || p.month_number,
      }));
    } else {
      const { data, error: paymentsError } = await supabase
        .from('payments')
        .select('id, order_id, due_date, amount_due, is_paid, payment_date, month_number')
        .in('order_id', orderIds)
        .order('due_date', { ascending: true }).abortSignal(signal);
      throwIfSplitReaderUpgrade(paymentsError);
      if (paymentsError) throw paymentsError;

      const participantOrders = (dbOrders || []).filter((o: any) => o.is_participant && o.participant_id);
      const participantIds = participantOrders.map((o: any) => o.participant_id);
      let participantPaymentsMap = new Map<string, any>();
      if (participantIds.length > 0) {
        const { data: partPayments, error: participantPaymentsError } = await supabase
          .from('order_participant_payments')
          .select('id, participant_id, payment_id, amount_due, is_paid, paid_at')
          .in('participant_id', participantIds).abortSignal(signal);
        throwIfSplitReaderUpgrade(participantPaymentsError);
        if (participantPaymentsError) throw participantPaymentsError;
        (partPayments || []).forEach((pp: any) => {
          participantPaymentsMap.set(pp.payment_id, pp);
        });
      }

      dbPayments = (data || []).map((p: any) => {
        const pp = participantPaymentsMap.get(p.id);
        if (pp) {
          return {
            ...p,
            amount_due: pp.amount_due,
            is_paid: Number(pp.amount_due) === 0 || pp.is_paid,
            payment_date: pp.paid_at,
          };
        }
        return p;
      });
    }

    if (dbPayments && dbPayments.length > 0) {
      const ordersMap = new Map();
      dbOrders.forEach(o => ordersMap.set(o.id, o));

      // Group unpaid payments by billing month
      const unpaidGroups = new Map<string, any>();

      dbPayments.forEach(p => {
        if (!p.is_paid && Number(p.amount_due) > 0) {
          const date = new Date(p.due_date);
          const targetTimestamp = date.getTime();
          if (!Number.isFinite(targetTimestamp)) return;
          const monthKey = `${date.getFullYear()}-${date.getMonth()}`;
          const order = ordersMap.get(p.order_id);

          if (!unpaidGroups.has(monthKey)) {
            unpaidGroups.set(monthKey, {
              amountDue: 0.0,
              targetTimestamp,
              items: []
            });
          }

          const group = unpaidGroups.get(monthKey);
          group.amountDue += parseFloat(p.amount_due);
          group.targetTimestamp = Math.min(group.targetTimestamp, targetTimestamp);
          if (group.items.length < 3) {
            group.items.push({
              desc: order?.item_name || 'Installment Payment',
              amount: parseFloat(p.amount_due)
            });
          }
        }
      });

      billingCycles = Array.from(unpaidGroups.values()).sort((a, b) => a.targetTimestamp - b.targetTimestamp);

      // Map Upcoming Installments (up to 50 active installments)
      const unpaidList = dbPayments.filter(p => !p.is_paid && Number(p.amount_due) > 0).slice(0, 50);
      upcomingInstallments = unpaidList.map(inst => {
        const order = ordersMap.get(inst.order_id);
        return {
          desc: order?.item_name || 'Installment Payment',
          orderId: order?.id,
          paymentId: inst.id,
          dueAt: new Date(inst.due_date).getTime(),
          amount: parseFloat(inst.amount_due)
        };
      });

      // Map Recent Transactions (up to 50 paid repayments)
      const paidList = dbPayments
        .filter(p => p.is_paid && Number(p.amount_due) > 0)
        .sort((a, b) => new Date(b.payment_date || b.due_date).getTime() - new Date(a.payment_date || a.due_date).getTime())
        .slice(0, 50);

      recentTransactions = paidList.map(tx => {
        const order = ordersMap.get(tx.order_id);
        return {
          at: dayjs(tx.payment_date || tx.due_date).valueOf(),
          desc: order?.item_name || 'Repayment',
          orderId: order?.id,
          paymentId: tx.id,
          amount: parseFloat(tx.amount_due),
          status: 'Verified'
        };
      });

      // Compute Streak & On-Time Rate
      const allPaidPayments = dbPayments
        .filter(p => p.is_paid && Number(p.amount_due) > 0)
        .sort((a, b) => new Date(b.payment_date || b.due_date).getTime() - new Date(a.payment_date || a.due_date).getTime());

      for (const p of allPaidPayments) {
        if (p.payment_date && new Date(p.payment_date) <= new Date(p.due_date)) {
          repaymentStreak++;
        } else {
          break;
        }
      }

      const completedCount = allPaidPayments.length;
      const onTimeCount = allPaidPayments.filter(
        p => p.payment_date && new Date(p.payment_date) <= new Date(p.due_date)
      ).length;
      const onTimeRate = completedCount > 0 ? (onTimeCount / completedCount) * 100 : 100;

      creditHealthScore = Math.min(100, Math.round(50 + (onTimeRate * 0.4) + Math.min(repaymentStreak, 10)));

      if (creditHealthScore >= 95) healthTier = 'Diamond';
      else if (creditHealthScore >= 88) healthTier = 'Platinum';
      else if (creditHealthScore >= 75) healthTier = 'Gold';
      else if (creditHealthScore >= 60) healthTier = 'Silver';
      else healthTier = 'Bronze';
    }
  }

  // Fetch unread notifications for the client
  const [{ data: dbNotifications, error: notificationsError }, { count: unreadTotal, error: unreadError }] = await Promise.all([
    supabase.from('notifications').select('id, title, body, created_at, read_at').eq('user_id', effectiveProfileId)
      .order('created_at', { ascending: false }).limit(30).abortSignal(signal),
    supabase.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', effectiveProfileId)
      .is('read_at', null).abortSignal(signal),
  ]);
  if (notificationsError) throw notificationsError;
  if (unreadError) throw unreadError;

  const unreadCount = unreadTotal ?? (dbNotifications || []).filter(n => !n.read_at).length;
  const notifications = (dbNotifications || []).map(n => ({
    id: n.id,
    title: n.title || 'Notification',
    body: n.body || '',
    at: new Date(n.created_at).getTime()
  }));

  payload = {
    ...payload,
    billingCycles,
    recentTransactions,
    creditHealthScore,
    repaymentStreak,
    healthTier,
    upcomingInstallments,
    unreadCount,
    unreadNotificationsCount: unreadCount,
    notifications
  };

  if (role === 'admin') {
    // Fetch Admin Dashboard & Reminders via Next.js backend API
    const [dashboardRes, remindersRes] = await Promise.all([
      callAdminApi('fetch-admin-dashboard', widgetPayloadV2 ? { widgetPayloadV2: true } : {}, { signal }),
      callAdminApi('fetch-admin-reminders', {}, { signal }),
    ]);
    throwIfSplitReaderUpgrade(dashboardRes);
    throwIfSplitReaderUpgrade(remindersRes);
    if (dashboardRes?.success === false || remindersRes?.success === false) throw new Error('Admin widget request failed');
    adminWidget = dashboardRes?.widget;

    const outstandingCapital = dashboardRes?.stats?.outstandingBalance || 0.0;
    const collectionEfficiency = dashboardRes?.stats?.collectionEfficiency || 0.0;
    const totalExposureCap = dashboardRes?.stats?.activeLimitExposure || 0.0;
    const clientsCount = dashboardRes?.stats?.activeClientsCount || 0;

    // Get total orders count platform-wide
    const { count: ordersCount, error: ordersCountError } = await supabase
      .from('orders')
      .select('id', { count: 'exact', head: true }).abortSignal(signal);
    throwIfSplitReaderUpgrade(ordersCountError);
    if (ordersCountError) throw ordersCountError;

    // Map Admin Countdown timelines
    const adminCycles = (dashboardRes?.unpaidBillingSchedules || []).map((g: any) => {
      const now = new Date();
      const target = g.earliestDueDate ? new Date(g.earliestDueDate) : now;

      let pendingReceipts = 0;
      let overdueAccounts = 0;

      if (g.clients) {
        g.clients.forEach((c: any) => {
          if (c.payments) {
            c.payments.forEach((p: any) => {
              if (!p.isPaid) {
                if (p.proofOfPayment) pendingReceipts++;
                if (new Date(p.dueDate).getTime() < now.getTime()) overdueAccounts++;
              }
            });
          }
        });
      }

      return {
        amountDue: parseFloat(g.totalDue),
        targetTimestamp: target.getTime(),
        pendingReceipts,
        pendingApprovals: remindersRes?.stats?.total || 0,
        overdueAccounts
      };
    });

    // Map Admin Critical Reminders
    const adminReminders: any[] = [];
    const overdueCount = remindersRes?.stats?.overdue || 0;
    const dueSoonCount = remindersRes?.stats?.dueSoon || 0;

    if (overdueCount > 0) {
      adminReminders.push({
        title: 'Overdue Collections',
        body: `${overdueCount} client payments are overdue.`,
        priority: 'high'
      });
    }
    if (dueSoonCount > 0) {
      adminReminders.push({
        title: 'Dues Approaching',
        body: `${dueSoonCount} client payments due within 7 days.`,
        priority: 'medium'
      });
    }
    adminReminders.push({
      title: 'System Inflows Info',
      body: `Platform collection efficiency is currently at ${collectionEfficiency}%.`,
      priority: 'low'
    });

    // Map Admin Audit Logs (recent system activities - up to 30 items)
    const adminAuditLogs = (dashboardRes?.activities || []).slice(0, 30).map((act: any) => {
      const formattedAmount = `₱${parseFloat(act.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      return {
        message: act.type === 'order'
          ? `${act.name} ordered ${act.detail} (${formattedAmount})`
          : `${act.name} paid ${formattedAmount} for ${act.detail.replace('Payment for Order: ', '')}`,
        at: new Date(act.createdAt).getTime()
      };
    });

    const nextAdminCycle = adminCycles.find((c: any) => c.targetTimestamp > Date.now()) ?? adminCycles[0];
    const adminTargetTimestamp = nextAdminCycle?.targetTimestamp || 0;
    const pendingReceiptsCount = adminCycles.reduce((sum: number, c: any) => sum + (c.pendingReceipts || 0), 0);
    const overdueAccountsCount = adminCycles.reduce((sum: number, c: any) => sum + (c.overdueAccounts || 0), 0);

    payload = {
      ...payload,
      outstandingCapital,
      collectionEfficiency,
      totalExposureCap,
      clientsCount,
      ordersCount: ordersCount || 0,
      globalCollectionRate: collectionEfficiency,
      adminTargetTimestamp,
      pendingReceiptsCount,
      overdueAccountsCount,
      adminCycles,
      adminReminders,
      adminAuditLogs
    };
  }

  // Push JSON payload into native android widget module
  if (widgetPayloadV2 && typeof SpayWidgetModule.hashWidgetUserId === 'function') {
    const userIdHash = await SpayWidgetModule.hashWidgetUserId(session.user.id);
    const versioned = buildWidgetPayloadV2({
      ts: Date.now(), session: { state: 'signedIn', role: role === 'admin' ? 'admin' : 'client', userIdHash },
      installments: payload.upcomingInstallments, orders: dbOrders ?? [],
      transactions: payload.recentTransactions, notifications: payload.notifications,
      ...(Number.isFinite(globalAvailable) && Number.isFinite(globalLimit) ? { available: globalAvailable, limit: globalLimit } : {}),
      unread: payload.unreadCount, admin: adminWidget,
    });
    payload = { ...payload, ...versioned };
  }
  if (generation === widgetDataGeneration && !signal.aborted) {
    const json = JSON.stringify(payload);
    if (payload.v === 2 && typeof SpayWidgetModule.setPayload === 'function') SpayWidgetModule.setPayload(json);
    else SpayWidgetModule.updateWidgetData(json);
  }
}
