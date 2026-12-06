import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { notificationDestination } from '../services/notificationRuntimeState';

const state = vi.hoisted(() => ({
  channels: [] as Array<{
    name: string;
    filter: string | undefined;
    handlers: Array<{ opts: any; cb: (payload: any) => void }>;
    subscribe: ReturnType<typeof vi.fn>;
  }>,
  removeChannel: vi.fn(async () => 'ok'),
  rpc: vi.fn(),
  from: vi.fn(),
  getUser: vi.fn(),
  getSession: vi.fn(),
  secureGetItem: vi.fn(),
  appStateListeners: new Set<(state: string) => void>(),
  interactionCallbacks: [] as Array<() => void>,
  interactionCancel: vi.fn(),
  adminModulesEvaluated: [] as string[],
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android', select: (o: any) => o.android ?? o.default },
  StyleSheet: { create: (s: any) => s, absoluteFill: {} },
  Dimensions: { get: () => ({ width: 390, height: 844 }) },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  useColorScheme: () => 'dark',
  Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove: vi.fn() }) },
  AppState: {
    currentState: 'active',
    addEventListener: vi.fn((_event: string, cb: (s: string) => void) => {
      state.appStateListeners.add(cb);
      return { remove: () => state.appStateListeners.delete(cb) };
    }),
  },
  InteractionManager: {
    runAfterInteractions: vi.fn((cb: () => void) => {
      state.interactionCallbacks.push(cb);
      return { cancel: state.interactionCancel };
    }),
  },
  Linking: { getInitialURL: async () => null, addEventListener: () => ({ remove: vi.fn() }), openURL: async () => {} },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  StatusBar: 'StatusBar',
  Animated: {
    Value: class {
      setValue() {}
    },
    timing: () => ({ start: (cb?: (r: { finished: boolean }) => void) => cb?.({ finished: true }) }),
    View: 'Animated.View',
  },
}));

vi.mock('../utils/supabase', () => ({
  SUPABASE_AUTH_STORAGE_KEY: 'sb-test-auth-token',
  expoSecureStorage: {
    getItem: state.secureGetItem,
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
  supabase: {
    auth: {
      getUser: state.getUser,
      getSession: state.getSession,
      signOut: vi.fn(async () => ({ error: null })),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
    },
    rpc: state.rpc,
    from: state.from,
    channel: vi.fn((name: string) => {
      const ch = {
        name,
        filter: undefined as string | undefined,
        handlers: [] as Array<{ opts: any; cb: (payload: any) => void }>,
        on(_type: string, opts: any, cb: (payload: any) => void) {
          ch.filter = opts?.filter;
          ch.handlers.push({ opts, cb });
          return ch;
        },
        subscribe: vi.fn(() => ch),
      };
      state.channels.push(ch);
      return ch;
    }),
    removeChannel: state.removeChannel,
  },
}));

const sharedQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
vi.mock('../utils/queryClient', () => ({
  queryClient: sharedQueryClient,
}));

vi.mock('../utils/queryPersister', () => {
  const map = new Map<string, string>();
  return {
    storage: {
      getString: (k: string) => map.get(k),
      set: (k: string, v: string) => map.set(k, v),
      remove: (k: string) => map.delete(k),
      clearAll: () => map.clear(),
    },
  };
});

vi.mock('../services/appUpdateService', () => ({
  checkForConfiguredApkUpdateAsync: vi.fn(async () => ({ isAvailable: false })),
  checkForAppUpdateAsync: vi.fn(async () => ({ status: 'not-available' })),
  closeAppForDownloadedUpdate: vi.fn(),
  downloadAndInstallConfiguredApkAsync: vi.fn(),
  getAppUpdateRuntimeInfo: vi.fn(() => ({ runtimeVersion: '1.0.0' })),
}));

vi.mock('../components/OTAUpdateModal', () => ({ default: () => null }));

vi.mock('@react-navigation/native', () => ({
  NavigationContainer: 'NavigationContainer',
  DefaultTheme: { colors: {} },
  DarkTheme: { colors: {} },
  useNavigation: () => ({ navigate: vi.fn() }),
}));

vi.mock('@react-navigation/bottom-tabs', () => ({
  createBottomTabNavigator: () => ({
    Navigator: ({ children }: any) => React.createElement('TabNavigator', null, children),
    Screen: (props: any) => React.createElement('TabScreen', props),
  }),
}));

vi.mock('@react-navigation/native-stack', () => ({
  createNativeStackNavigator: () => ({
    Navigator: ({ children }: any) => React.createElement('StackNavigator', null, children),
    Screen: (props: any) => React.createElement('StackScreen', props),
  }),
}));

vi.mock('../utils/trpc', () => ({
  trpc: { useUtils: () => ({ orders: { list: { prefetch: vi.fn() } }, payments: { listClient: { prefetch: vi.fn() } } }) },
}));

vi.mock('../screens/admin/AdminDashboardScreen', () => {
  state.adminModulesEvaluated.push('AdminDashboardScreen');
  return { default: () => null };
});

vi.mock('../screens/admin/AdminPaymentsScreen', () => {
  state.adminModulesEvaluated.push('AdminPaymentsScreen');
  return { default: () => null };
});

vi.mock('../screens/client/DashboardScreen', () => ({ default: () => null }));

vi.mock('lucide-react-native', () => {
  const Icon = () => null;
  return new Proxy(
    { __esModule: true },
    {
      has: () => true,
      get: (t, p) => (p in t ? (t as any)[p] : p === 'then' ? undefined : Icon),
    },
  );
});

describe('P2 mobile navigation split, merged realtime, and deferred startup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.channels.length = 0;
    state.appStateListeners.clear();
    state.interactionCallbacks.length = 0;
    state.adminModulesEvaluated.length = 0;
    sharedQueryClient.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('P2-3 (S-1) client/admin navigator split & lazy admin loading', () => {
    it('never statically imports admin screens, AdminNavigator, or adminService in AppNavigator or ClientNavigator', () => {
      const navDir = path.resolve(__dirname, '../navigation');
      const appNavSrc = fs.readFileSync(path.join(navDir, 'AppNavigator.tsx'), 'utf8');
      const clientNavSrc = fs.readFileSync(path.join(navDir, 'ClientNavigator.tsx'), 'utf8');
      const adminNavSrc = fs.readFileSync(path.join(navDir, 'AdminNavigator.tsx'), 'utf8');

      expect(appNavSrc).not.toMatch(/^import\s.+from\s+['"]\.\.\/screens\/admin\//m);
      expect(appNavSrc).not.toMatch(/^import\s.+from\s+['"]\.\/AdminNavigator['"]/m);
      expect(appNavSrc).not.toMatch(/^import\s.+from\s+['"]\.\.\/services\/adminService['"]/m);
      expect(clientNavSrc).not.toMatch(/screens\/admin|AdminNavigator|adminService/);

      // Admin screens in AppNavigator and AdminNavigator use lazy require(...) factories
      expect(appNavSrc).toContain("getComponent={() => require('./AdminNavigator').default}");
      expect(appNavSrc).toContain("getComponent={() => require('./ClientNavigator').default}");
      expect(adminNavSrc).not.toMatch(/^import\s.+from\s+['"]\.\.\/screens\/admin\//m);
      expect(adminNavSrc).toContain("() => require('../screens/admin/AdminPaymentsScreen').default");
      expect(adminNavSrc).toContain("() => require('../screens/admin/AdminDashboardScreen').default");
    });

    it('preserves every notificationDestination and Shopee deep link route in split navigators', () => {
      const navDir = path.resolve(__dirname, '../navigation');
      const appNavSrc = fs.readFileSync(path.join(navDir, 'AppNavigator.tsx'), 'utf8');
      const clientNavSrc = fs.readFileSync(path.join(navDir, 'ClientNavigator.tsx'), 'utf8');
      const adminNavSrc = fs.readFileSync(path.join(navDir, 'AdminNavigator.tsx'), 'utf8');

      const adminRoutes = [
        notificationDestination({ type: 'PURCHASE_REQUEST_SUBMITTED' }, 'admin'),
        notificationDestination({ screen: 'AdminOrders' }, 'admin'),
        notificationDestination({ screen: 'AdminPayments' }, 'admin'),
        notificationDestination({ screen: 'AdminSettings' }, 'admin'),
        notificationDestination({}, 'admin'),
      ];
      for (const dest of adminRoutes) {
        expect(appNavSrc).toContain(`name="${dest.root}"`);
        if (dest.screen) {
          expect(adminNavSrc).toContain(`name="${dest.screen}"`);
        }
      }

      const clientRoutes = [
        notificationDestination({ type: 'PURCHASE_REQUEST_APPROVED' }, 'client'),
        notificationDestination({ screen: 'Orders' }, 'client'),
        notificationDestination({ screen: 'Payments' }, 'client'),
        notificationDestination({ screen: 'Budget' }, 'client'),
        notificationDestination({ screen: 'Settings' }, 'client'),
        notificationDestination({}, 'client'),
      ];
      for (const dest of clientRoutes) {
        expect(appNavSrc).toContain(`name="${dest.root}"`);
        expect(clientNavSrc).toContain(`name="${dest.screen}"`);
      }

      // Shopee share deep link route
      expect(appNavSrc).toContain("navigate('Main'");
      expect(appNavSrc).toContain("screen: 'RequestBuy'");
      expect(clientNavSrc).toContain('name="RequestBuy"');
    });

    it('does not evaluate admin screen modules when importing ClientNavigator or AdminNavigator before screen activation', async () => {
      const { default: ClientNavigator } = await import('../navigation/ClientNavigator');
      const { default: AdminNavigator } = await import('../navigation/AdminNavigator');
      expect(ClientNavigator).toBeTypeOf('function');
      expect(AdminNavigator).toBeTypeOf('function');
      expect(state.adminModulesEvaluated).toEqual([]);
    });
  });

  describe('P2-5 (S-5, L-8) merged realtime channel, unread dedupe, and deferred checks', () => {
    it('merges NotificationProvider, DynamicIslandContext, and AppNavigator onto one user-filtered channel', async () => {
      const { subscribeUserNotifications } = await import('../hooks/useNotifications');

      const onCountChange = vi.fn();
      const onIslandInsert = vi.fn();
      const onTrayInsert = vi.fn();

      const unsub1 = subscribeUserNotifications('profile-42', { onChange: onCountChange });
      const unsub2 = subscribeUserNotifications('profile-42', { onInsert: onIslandInsert });
      const unsub3 = subscribeUserNotifications('profile-42', { onInsert: onTrayInsert });

      expect(state.channels).toHaveLength(1);
      expect(state.channels[0].filter).toBe('user_id=eq.profile-42');
      expect(state.channels[0].subscribe).toHaveBeenCalledTimes(1);

      // INSERT notifies both change and insert subscribers
      const notif = { id: 'n-1', title: 'Paid', user_id: 'profile-42' };
      state.channels[0].handlers[0].cb({ eventType: 'INSERT', new: notif });
      expect(onCountChange).toHaveBeenCalledTimes(1);
      expect(onIslandInsert).toHaveBeenCalledWith(notif);
      expect(onTrayInsert).toHaveBeenCalledWith(notif);

      // UPDATE triggers count refresh only
      state.channels[0].handlers[0].cb({ eventType: 'UPDATE', new: { ...notif, read_at: '2026-12-06' } });
      expect(onCountChange).toHaveBeenCalledTimes(2);
      expect(onIslandInsert).toHaveBeenCalledTimes(1);

      // AppState background detaches channel; active re-attaches single channel
      for (const listener of state.appStateListeners) listener('background');
      expect(state.removeChannel).toHaveBeenCalledTimes(1);
      for (const listener of state.appStateListeners) listener('active');
      expect(state.channels).toHaveLength(2);

      // Channel is only removed when the final subscriber unsubscribes
      unsub1();
      unsub2();
      expect(state.removeChannel).toHaveBeenCalledTimes(1);
      unsub3();
      expect(state.removeChannel).toHaveBeenCalledTimes(2);
    });

    it('dedupes unread count query across concurrent/startup callers on shared React Query key', async () => {
      const { fetchUnreadNotificationCount, getUnreadNotificationCountQueryKey } = await import(
        '../hooks/useNotifications'
      );

      let resolveRpc!: (val: any) => void;
      state.rpc.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
      );

      const p1 = fetchUnreadNotificationCount('profile-99');
      const p2 = fetchUnreadNotificationCount('profile-99');
      expect(state.rpc).toHaveBeenCalledTimes(1);
      expect(state.rpc).toHaveBeenCalledWith('get_unread_notification_count', { p_user_id: 'profile-99' });

      resolveRpc({ data: 4, error: null });
      expect(await Promise.all([p1, p2])).toEqual([4, 4]);

      // Subsequent call within staleTime reuses cached value without RPC
      await expect(fetchUnreadNotificationCount('profile-99')).resolves.toBe(4);
      expect(state.rpc).toHaveBeenCalledTimes(1);
      expect(sharedQueryClient.getQueryData(getUnreadNotificationCountQueryKey('profile-99'))).toBe(4);
    });

    it('defers AppUpdateGate and scheduleAfterInteractionsAndDelay behind InteractionManager + ~3s', async () => {
      vi.useFakeTimers();
      const { scheduleAfterInteractionsAndDelay } = await import('../navigation/CustomTabBar');

      const task = vi.fn();
      const cancel = scheduleAfterInteractionsAndDelay(task, 3500);
      expect(task).not.toHaveBeenCalled();

      // Advancing time BEFORE InteractionManager finishes does not run the task
      await vi.advanceTimersByTimeAsync(4000);
      expect(task).not.toHaveBeenCalled();
      expect(state.interactionCallbacks).toHaveLength(1);

      // Complete interactions -> waits remaining 3500ms delay
      state.interactionCallbacks[0]();
      await vi.advanceTimersByTimeAsync(3499);
      expect(task).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(task).toHaveBeenCalledTimes(1);

      // Cleanup before fire cancels interaction handle and timer
      const cancelledTask = vi.fn();
      const cancel2 = scheduleAfterInteractionsAndDelay(cancelledTask, 3500);
      cancel();
      cancel2();
      expect(state.interactionCancel).toHaveBeenCalled();
      state.interactionCallbacks[1]();
      await vi.advanceTimersByTimeAsync(5000);
      expect(cancelledTask).not.toHaveBeenCalled();

      // AppUpdateGate source also wires InteractionManager + 3500ms
      const gateSrc = fs.readFileSync(path.resolve(__dirname, '../components/AppUpdateGate.tsx'), 'utf8');
      expect(gateSrc).toContain('InteractionManager?.runAfterInteractions');
      expect(gateSrc).toContain('UPDATE_CHECK_STARTUP_DELAY_MS = 3500');
    });

    it('replaces auth.getUser() with local session/cache and uses shared unread query in DynamicIslandContext', () => {
      const diSrc = fs.readFileSync(path.resolve(__dirname, '../context/DynamicIslandContext.tsx'), 'utf8');
      expect(diSrc).not.toMatch(/auth\.getUser\s*\(/);
      expect(diSrc).toContain('getStoredSessionWithTimeout');
      expect(diSrc).toContain('fetchUnreadNotificationCount');
      expect(diSrc).toContain('subscribeUserNotifications');
      expect(diSrc).not.toContain("table: 'payments'");
    });
  });
});
