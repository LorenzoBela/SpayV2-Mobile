import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { buildWidgetPayloadV2, toMinor, widgetPayloadV2Schema } from './contract';
import { PREVIEW_ADMIN, PREVIEW_CLIENT } from './previewSample';
import { collectContract, PREVIEW_SAMPLE_PATH, renderPreviewSampleKt, renderWidgetKeysKt, WIDGET_KEYS_PATH } from '../../scripts/gen-widget-keys.mjs';
import { checkContrast, parseColor, readTokens } from '../../scripts/widget-contrast.mjs';

const root = path.resolve(__dirname, '../..');
const kotlinDir = path.join(root, 'widgets', 'kotlin');
const read = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const { hideFromPicker, isLegacyRetired } = createRequire(__filename)('../../plugins/withSpayWidgets.js');

describe('widget payload v2', () => {
  const ts = Date.parse('2026-12-11T10:00:00Z');
  const userIdHash = 'a'.repeat(64);
  const signedIn = (role: 'client' | 'admin') => ({ state: 'signedIn' as const, role, userIdHash });

  it('converts decimal pesos into signed whole centavos', () => {
    expect([1234.56, 0.01, 1.005, -1.005, 0.1 + 0.2, 0, 19.99].map(toMinor)).toEqual([123456, 1, 101, -101, 30, 0, 1999]);
  });

  it('rejects amounts that cannot be exact centavos', () => {
    for (const bad of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER]) expect(() => toMinor(bad)).toThrow(RangeError);
  });

  it('round-trips pesos to minor units and back to the displayed text (R20)', () => {
    const format = (minor: number) => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(minor / 100);
    expect(format(toMinor(1234.56))).toBe('₱1,234.56');
    expect(format(toMinor(0.01))).toBe('₱0.01');
  });

  it('builds client, admin, and signed-out payloads', () => {
    const client = buildWidgetPayloadV2({
      ts, session: signedIn('client'),
      installments: [{ dueAt: ts + 1000, amount: 1234.56, orderId: 'fixture-order' }],
      limit: 2000, available: 1000, unread: 3,
    });
    expect(client.client?.nextDue).toMatchObject({ amountMinor: 123456, status: 'soon' });
    expect(client.prefs.masked).toBe(true);
    const admin = buildWidgetPayloadV2({
      ts, session: signedIn('admin'),
      admin: { pendingReceipts: 2, overdueAccounts: 3, dueToday: 4, exposure: { total: 100, weekDelta: -0.01, spark: [101, 100] } },
    });
    expect(admin.admin?.exposure).toEqual({ totalMinor: 10000, weekDeltaMinor: -1, spark: [10100, 10000] });
    const signedOut = buildWidgetPayloadV2({ ts, session: { state: 'signedOut' } });
    expect(signedOut).not.toHaveProperty('client');
    expect(widgetPayloadV2Schema.safeParse({ ...signedOut, admin: admin.admin }).success).toBe(false);
  });

  it('accepts and rejects each session state', () => {
    const header = { v: 2, ts, prefs: { masked: true, style: 'clear' } };
    const valid = (payload: object) => widgetPayloadV2Schema.safeParse({ ...header, ...payload }).success;
    expect(valid({ session: { state: 'signedOut' } })).toBe(true);
    expect(valid({ session: { state: 'signedOut' }, client: PREVIEW_CLIENT.client })).toBe(false);
    expect(valid({ session: signedIn('client'), client: PREVIEW_CLIENT.client })).toBe(true);
    expect(valid({ session: signedIn('client'), admin: PREVIEW_ADMIN.admin })).toBe(false);
    expect(valid({ session: signedIn('admin'), admin: PREVIEW_ADMIN.admin })).toBe(true);
    expect(valid({ session: { ...signedIn('client'), userIdHash: 'user-123' } })).toBe(false);
    expect(valid({ session: { state: 'signedOut' }, error: { code: 'offline', at: ts } })).toBe(true);
    expect(valid({ session: { state: 'signedOut' }, error: { code: 'crash', at: ts } })).toBe(false);
    expect(widgetPayloadV2Schema.safeParse({ ...header, v: 3, session: { state: 'signedOut' } }).success).toBe(false);
  });
});

describe('widget Kotlin contract (W3.8)', () => {
  it('keeps WidgetKeys.kt and WidgetPreviewSample.kt in sync with the schema (run npm run widgets:keys)', () => {
    expect(read(WIDGET_KEYS_PATH)).toBe(renderWidgetKeysKt());
    expect(read(PREVIEW_SAMPLE_PATH)).toBe(renderPreviewSampleKt());
  });

  it('uses no raw contract key strings in Kotlin outside the retiring widgets', () => {
    // The old 12 widgets read the v1 payload and are deleted after W3.9; never add files here.
    const legacy = /^(\w+WidgetProvider|SpayListWidgetService)\.kt$/;
    const generated = new Set(['WidgetKeys.kt', 'WidgetPreviewSample.kt']);
    const { keys, values } = collectContract();
    const contract = new Set<string>([...keys, ...values]);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(file); continue; }
        if (!entry.name.endsWith('.kt') || legacy.test(entry.name) || generated.has(entry.name)) continue;
        for (const [, literal] of read(file).matchAll(/"(\w+)"/g)) {
          if (contract.has(literal)) offenders.push(`${path.relative(root, file)}: "${literal}"`);
        }
      }
    };
    walk(kotlinDir);
    expect(offenders).toEqual([]);
  });

  it('keeps preview data to sample values that pass the schema (R15)', () => {
    for (const sample of [PREVIEW_CLIENT, PREVIEW_ADMIN]) {
      expect(widgetPayloadV2Schema.safeParse(sample).success).toBe(true);
      expect(sample.session).toMatchObject({ userIdHash: '0'.repeat(64) });
    }
    const ids = [...PREVIEW_CLIENT.client!.upcoming.map((item) => item.orderId), ...PREVIEW_CLIENT.client!.activity.map((item) => item.id)];
    expect(ids.every((id) => id.startsWith('sample-'))).toBe(true);
  });
});

describe('widget contrast (W3.1, R11)', () => {
  it('passes every enforced text rule in light and dark', () => {
    const failures = checkContrast().filter((r) => r.enforced && !r.pass);
    expect(failures).toEqual([]);
  });

  it('fails when a text token is too faint', () => {
    const light = { ...readTokens('widgets/values/widget_colors.xml'), text_secondary: parseColor('94A3B8') };
    const result = checkContrast({ light }).find((r) => r.text === 'text_secondary' && r.fill === 'fill');
    expect(result?.pass).toBe(false);
  });
});

describe('legacy widget retirement (W3.9)', () => {
  it('ships with the old widgets still active until the new ones exist', () => {
    expect(isLegacyRetired(read(path.join(root, 'widgets', 'values', 'widget_flags.xml')))).toBe(false);
    expect(isLegacyRetired('<bool name="widget_legacy_retired">true</bool>')).toBe(true);
  });

  it('adds hide_from_picker once, keeping existing features', () => {
    const info = read(path.join(root, 'widgets', 'xml', 'widget_info_credit_limit.xml'));
    const hidden = hideFromPicker(info);
    expect(hidden).toContain('android:widgetFeatures="reconfigurable|configuration_optional|hide_from_picker"');
    expect(hideFromPicker(hidden)).toBe(hidden);
    expect(hideFromPicker('<appwidget-provider\n    android:minWidth="40dp" />\n')).toContain('android:widgetFeatures="hide_from_picker" />');
  });
});
