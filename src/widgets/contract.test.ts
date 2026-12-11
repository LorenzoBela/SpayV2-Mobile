import { describe, expect, it } from 'vitest';
import { buildWidgetPayloadV2, toMinor, widgetPayloadV2Schema } from './contract';

describe('widget payload v2', () => {
  const ts = Date.parse('2026-12-11T10:00:00Z');
  const userIdHash = 'a'.repeat(64);

  it('converts decimal pesos into signed whole centavos', () => {
    expect([1234.56, 0.01, 1.005, -1.005].map(toMinor)).toEqual([123456, 1, 101, -101]);
  });

  it('builds client, admin, and signed-out payloads', () => {
    const client = buildWidgetPayloadV2({
      ts, session: { state: 'signedIn', role: 'client', userIdHash },
      installments: [{ dueAt: ts + 1000, amount: 1234.56, orderId: 'fixture-order' }],
      limit: 2000, available: 1000, unread: 3,
    });
    expect(client.client?.nextDue).toMatchObject({ amountMinor: 123456, status: 'soon' });
    expect(client.prefs.masked).toBe(true);
    const admin = buildWidgetPayloadV2({
      ts, session: { state: 'signedIn', role: 'admin', userIdHash },
      admin: { pendingReceipts: 2, overdueAccounts: 3, dueToday: 4, exposure: { total: 100, weekDelta: -0.01, spark: [101, 100] } },
    });
    expect(admin.admin?.exposure).toEqual({ totalMinor: 10000, weekDeltaMinor: -1, spark: [10100, 10000] });
    const signedOut = buildWidgetPayloadV2({ ts, session: { state: 'signedOut' } });
    expect(signedOut).not.toHaveProperty('client');
    expect(widgetPayloadV2Schema.safeParse({ ...signedOut, admin: admin.admin }).success).toBe(false);
  });
});
