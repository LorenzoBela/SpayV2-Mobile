import type { WidgetPayloadV2 } from './contract';

// Picker previews render these through the same parser as live data (W3.7).
// Sample values only: never copy real accounts, names or amounts here (R15).
const ts = Date.UTC(2026, 0, 15, 2);
const day = 86_400_000;
const userIdHash = '0'.repeat(64);
const prefs = { masked: false, style: 'frosted' } as const;

export const PREVIEW_CLIENT: WidgetPayloadV2 = {
  v: 2,
  ts,
  session: { state: 'signedIn', role: 'client', userIdHash },
  prefs,
  client: {
    nextDue: { dueAt: ts + 3 * day, amountMinor: 123456, orderId: 'sample-1', status: 'soon' },
    upcoming: [
      { dueAt: ts + 3 * day, amountMinor: 123456, orderId: 'sample-1' },
      { dueAt: ts + 33 * day, amountMinor: 123456, orderId: 'sample-1' },
      { dueAt: ts + 40 * day, amountMinor: 50000, orderId: 'sample-2' },
    ],
    credit: { availableMinor: 1250000, limitMinor: 2000000, platforms: [] },
    activity: [
      { id: 'sample-a1', title: 'Sample payment', at: ts - day, amountMinor: 123456, kind: 'credit' },
      { id: 'sample-a2', title: 'Sample order', at: ts - 2 * day, amountMinor: 370368, kind: 'debit' },
      { id: 'sample-a3', title: 'Receipt verified', at: ts - 3 * day, amountMinor: 0, kind: 'notice' },
    ],
    unread: 2,
  },
};

export const PREVIEW_ADMIN: WidgetPayloadV2 = {
  v: 2,
  ts,
  session: { state: 'signedIn', role: 'admin', userIdHash },
  prefs,
  admin: {
    pendingReceipts: 4,
    overdueAccounts: 2,
    dueToday: 7,
    exposure: {
      totalMinor: 48250000,
      weekDeltaMinor: 1250000,
      spark: [44000000, 45100000, 45800000, 46300000, 47000000, 47600000, 48250000],
    },
  },
};
