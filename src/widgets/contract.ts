import { z } from 'zod';

const timestamp = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const amount = z.number().int();
const installment = z.object({ dueAt: timestamp, amountMinor: amount, orderId: z.string().min(1) });

export const widgetErrorSchema = z.object({ code: z.enum(['offline', 'timeout', 'server']), at: timestamp });

export const widgetPayloadV2Schema = z.object({
  v: z.literal(2),
  ts: timestamp,
  session: z.discriminatedUnion('state', [
    z.object({ state: z.literal('signedOut') }),
    z.object({ state: z.literal('signedIn'), role: z.enum(['client', 'admin']), userIdHash: z.string().regex(/^[a-f0-9]{64}$/) }),
  ]),
  prefs: z.object({ masked: z.boolean(), style: z.enum(['frosted', 'clear']) }),
  client: z.object({
    nextDue: installment.extend({ status: z.enum(['due', 'soon', 'overdue', 'paid']) }).optional(),
    upcoming: z.array(installment).max(3),
    credit: z.object({
      availableMinor: amount, limitMinor: amount,
      platforms: z.array(z.object({ name: z.string(), availableMinor: amount })),
    }).optional(),
    activity: z.array(z.object({
      id: z.string().min(1), title: z.string(), at: timestamp, amountMinor: amount, kind: z.enum(['debit', 'credit', 'notice']),
    })).max(6),
    unread: count,
  }).optional(),
  admin: z.object({
    pendingReceipts: count, overdueAccounts: count, dueToday: count,
    exposure: z.object({ totalMinor: amount, weekDeltaMinor: amount, spark: z.array(amount).max(7) }),
  }).optional(),
  error: widgetErrorSchema.optional(),
}).refine(({ session, client, admin }) => {
  if (session.state === 'signedOut') return !client && !admin;
  return session.role === 'admin' || !admin;
}, 'Widget data must match the session audience');

export type WidgetPayloadV2 = z.infer<typeof widgetPayloadV2Schema>;
export type WidgetError = z.infer<typeof widgetErrorSchema>;

export function toMinor(pesos: number): number {
  const [coefficient, exponent = '0'] = Math.abs(pesos).toString().split('e');
  const minor = Math.round(Number(`${coefficient}e${Number(exponent) + 2}`));
  if (!Number.isSafeInteger(minor)) throw new RangeError('Widget amount is outside the supported minor-unit range');
  return pesos < 0 ? -minor : minor;
}

type Sources = {
  ts: number;
  session: WidgetPayloadV2['session'];
  installments?: { dueAt: number; orderId?: string; amount: number }[];
  orders?: { id: string; item_name: string; order_date: string; amount: number | string }[];
  transactions?: { paymentId?: string; desc: string; at: number; amount: number }[];
  notifications?: { id?: string; title: string; at: number }[];
  available?: number;
  limit?: number;
  unread?: number;
  admin?: {
    pendingReceipts: number; overdueAccounts: number; dueToday: number;
    exposure: { total: number; weekDelta: number; spark: number[] };
  };
};

export function buildWidgetPayloadV2(source: Sources): WidgetPayloadV2 {
  const { ts, session } = source;
  const header = { v: 2, ts, session, prefs: { masked: true, style: 'frosted' } };
  if (session.state === 'signedOut') return widgetPayloadV2Schema.parse(header);

  const upcoming = (source.installments ?? [])
    .filter((item): item is typeof item & { orderId: string } => Boolean(item.orderId) && Number.isFinite(item.dueAt))
    .sort((first, second) => first.dueAt - second.dueAt)
    .slice(0, 3)
    .map(({ dueAt, orderId, amount }) => ({ dueAt, orderId, amountMinor: toMinor(amount) }));
  const next = upcoming[0];
  const activity = [
    ...(source.orders ?? []).map(({ id, item_name, order_date, amount }) => ({
      id, title: item_name || 'Order', at: new Date(order_date).getTime(), pesos: Number(amount), kind: 'debit' as const,
    })),
    ...(source.transactions ?? []).map(({ paymentId, desc, at, amount }) => ({
      id: paymentId, title: desc, at, pesos: amount, kind: 'credit' as const,
    })),
    ...(source.notifications ?? []).map(({ id, title, at }) => ({ id, title, at, pesos: 0, kind: 'notice' as const })),
  ].filter((item) => item.id && Number.isFinite(item.at) && Number.isFinite(item.pesos))
    .sort((first, second) => second.at - first.at).slice(0, 6)
    .map(({ pesos, ...item }) => ({ ...item, amountMinor: toMinor(pesos) }));

  const admin = session.role === 'admin' ? source.admin : undefined;
  return widgetPayloadV2Schema.parse({
    ...header,
    client: {
      nextDue: next && { ...next, status: next.dueAt < ts ? 'overdue' : next.dueAt - ts <= 3 * 86_400_000 ? 'soon' : 'due' },
      upcoming,
      credit: source.available !== undefined && source.limit !== undefined
        ? { availableMinor: toMinor(source.available), limitMinor: toMinor(source.limit), platforms: [] }
        : undefined,
      activity,
      unread: source.unread ?? 0,
    },
    admin: admin && {
      pendingReceipts: admin.pendingReceipts,
      overdueAccounts: admin.overdueAccounts,
      dueToday: admin.dueToday,
      exposure: {
        totalMinor: toMinor(admin.exposure.total),
        weekDeltaMinor: toMinor(admin.exposure.weekDelta),
        spark: admin.exposure.spark.map(toMinor),
      },
    },
  });
}
