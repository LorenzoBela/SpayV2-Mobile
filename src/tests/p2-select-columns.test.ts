import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  selectCalls: [] as string[],
  notifsList: vi.fn(),
  fromResult: { data: [] as any[], error: null as any },
}));

function makeQueryChain() {
  const chain: any = {
    then: (resolve: any) => Promise.resolve(state.fromResult).then(resolve),
  };
  chain.select = vi.fn((cols?: string) => {
    state.selectCalls.push(String(cols ?? ''));
    return chain;
  });
  chain.insert = vi.fn(() => chain);
  chain.update = vi.fn(() => chain);
  chain.delete = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.in = vi.fn(() => chain);
  chain.order = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.single = vi.fn().mockResolvedValue({
    data: {
      id: 'req-1',
      user_id: 'u-1',
      product_url: 'https://shopee.ph/item',
      product_title: 'Test',
      product_image: null,
      selected_variant: 'Default',
      quantity: 1,
      estimated_price: 100,
      installment_months: 1,
      monthly_amortization: 100,
      status: 'PENDING',
      client_notes: null,
      created_at: '2026-12-06T00:00:00.000Z',
      updated_at: '2026-12-06T00:00:00.000Z',
    },
    error: null,
  });
  return chain;
}

vi.mock('react-native', () => ({
  Platform: { OS: 'android', select: (o: any) => o.android },
  DeviceEventEmitter: { emit: vi.fn(), addListener: vi.fn() },
}));
vi.mock('expo-device', () => ({ isDevice: false }));
vi.mock('expo-notifications', () => ({
  setNotificationHandler: vi.fn(),
  setNotificationChannelAsync: vi.fn(),
  AndroidImportance: { MAX: 5, HIGH: 4, DEFAULT: 3, LOW: 2 },
  AndroidNotificationVisibility: { PUBLIC: 1 },
}));
vi.mock('@notifee/react-native', () => ({
  default: { createChannel: vi.fn() },
  AndroidImportance: { HIGH: 4 },
}));
vi.mock('expo-constants', () => ({ default: { expoConfig: {} } }));
vi.mock('../utils/authProfile', () => ({
  getLinkedProfileForCurrentUser: vi.fn().mockResolvedValue({ user: { id: 'u-1' }, profileId: 'p-1' }),
}));
vi.mock('../utils/trpc', () => ({
  trpcVanillaClient: {
    notifications: { list: { query: state.notifsList } },
  },
}));
vi.mock('../services/adminService', () => ({
  callAdminApi: vi.fn().mockResolvedValue({ success: false }),
}));
vi.mock('../utils/supabase', () => ({
  supabase: {
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'u-1' } } }),
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
    },
    from: vi.fn(() => makeQueryChain()),
  },
}));

import {
  fetchAdminPurchaseRequests,
  fetchClientPurchaseRequests,
  submitPurchaseRequest,
} from '../services/buyRequestService';
import { fetchNotifications } from '../services/notificationService';

describe('P2-6 explicit column selects (no select(*))', () => {
  beforeEach(() => {
    state.selectCalls = [];
    state.fromResult = { data: [], error: null };
    vi.clearAllMocks();
  });

  it('uses explicit columns in buyRequestService queries', async () => {
    await fetchClientPurchaseRequests('u-1');
    await fetchAdminPurchaseRequests('PENDING');
    await submitPurchaseRequest({
      productUrl: 'https://shopee.ph/item',
      productTitle: 'Item',
      selectedVariant: 'Default',
      quantity: 1,
      estimatedPrice: 100,
      installmentMonths: 1,
    });

    expect(state.selectCalls).toHaveLength(3);
    for (const cols of state.selectCalls) {
      expect(cols).not.toBe('*');
      expect(cols).not.toBe('');
      expect(cols).toContain('id');
      expect(cols).toContain('status');
    }
  });

  it('uses explicit columns in notificationService Supabase fallback', async () => {
    state.notifsList.mockRejectedValueOnce(new Error('tRPC down'));
    await fetchNotifications(25);

    expect(state.selectCalls).toHaveLength(1);
    expect(state.selectCalls[0]).toBe(
      'id, title, body, type, category, priority, data, read_at, created_at',
    );
  });

  it('has zero select(*) calls in BudgetScreen, buyRequestService, and notificationService', () => {
    const srcRoot = path.resolve(__dirname, '..');
    const files = [
      path.join(srcRoot, 'screens/client/BudgetScreen.tsx'),
      path.join(srcRoot, 'services/buyRequestService.ts'),
      path.join(srcRoot, 'services/notificationService.ts'),
    ];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toMatch(/\.select\(\s*['"`]\*['"`]\s*\)/);
    }
  });
});
