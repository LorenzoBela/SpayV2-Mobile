import React, { useCallback, useContext, useRef } from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Bell, Menu, Receipt, ShoppingBag, Wallet, type LucideIcon } from 'lucide-react-native';
import { MainTabParamList, ThemeContext } from './navigationTypes';
import { CustomTabBar, withTabGesture } from './CustomTabBar';
import { useNotifications } from '../hooks/useNotifications';
import { trpc } from '../utils/trpc';
import { runIdlePrefetch } from '../utils/idlePrefetch';

const TAB_ICONS: Record<string, LucideIcon> = {
  Dashboard: Wallet,
  Orders: ShoppingBag,
  Payments: Receipt,
  Notifications: Bell,
  More: Menu,
};

const HIDDEN_TAB_OPTIONS = {
  tabBarItemStyle: { display: 'none' },
  tabBarButton: () => null,
} as any;

const Tab = createBottomTabNavigator<MainTabParamList>();

const DashboardGestureScreen = withTabGesture(
  'Dashboard',
  () => require('../screens/client/DashboardScreen').default,
);
const OrdersGestureScreen = withTabGesture(
  'Orders',
  () => require('../screens/client/OrdersScreen').default,
);
const PaymentsGestureScreen = withTabGesture(
  'Payments',
  () => require('../screens/client/PaymentsScreen').default,
);
const NotificationsGestureScreen = withTabGesture(
  'Notifications',
  () => require('../screens/client/NotificationsScreen').default,
);
const MoreGestureScreen = withTabGesture(
  'More',
  () => require('../screens/client/MoreScreen').default,
);

export default function ClientNavigator() {
  const { isDarkMode } = useContext(ThemeContext);
  const { unreadCount } = useNotifications();
  const trpcUtils = trpc.useUtils();
  const tabPrefetchTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const debouncedTabPrefetch = useCallback(
    (key: string, prefetchFn: () => void, delayMs = 300) => {
      if (tabPrefetchTimers.current[key]) {
        clearTimeout(tabPrefetchTimers.current[key]);
      }
      tabPrefetchTimers.current[key] = setTimeout(() => {
        runIdlePrefetch(key, prefetchFn);
      }, delayMs);
    },
    [],
  );

  return (
    <Tab.Navigator
      detachInactiveScreens={true}
      tabBar={(props) => (
        <CustomTabBar {...props} icons={TAB_ICONS} unreadCount={unreadCount} isDarkMode={isDarkMode} />
      )}
      screenOptions={{ headerShown: false, freezeOnBlur: true }}
    >
      <Tab.Screen name="Dashboard" getComponent={() => DashboardGestureScreen} />
      <Tab.Screen
        name="Orders"
        getComponent={() => OrdersGestureScreen}
        listeners={{
          tabPress: () => {
            debouncedTabPrefetch('tab_orders', () => {
              trpcUtils.orders.list.prefetch();
            });
          },
        }}
      />
      <Tab.Screen
        name="Payments"
        getComponent={() => PaymentsGestureScreen}
        listeners={{
          tabPress: () => {
            debouncedTabPrefetch('tab_payments', () => {
              trpcUtils.payments.listClient.prefetch();
            });
          },
        }}
      />
      <Tab.Screen name="Notifications" getComponent={() => NotificationsGestureScreen} />
      <Tab.Screen name="More" getComponent={() => MoreGestureScreen} />
      <Tab.Screen
        name="Budget"
        getComponent={() => require('../screens/client/BudgetScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <Tab.Screen
        name="Reports"
        getComponent={() => require('../screens/client/ReportsScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <Tab.Screen
        name="Settings"
        getComponent={() => require('../screens/client/SettingsScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <Tab.Screen
        name="Calendar"
        getComponent={() => require('../screens/client/CalendarScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <Tab.Screen
        name="NootAi"
        getComponent={() => require('../screens/client/NootAiScreen').default}
        options={{ ...HIDDEN_TAB_OPTIONS, unmountOnBlur: true }}
      />
      <Tab.Screen
        name="ClientMilestones"
        getComponent={() => require('../screens/client/ClientMilestonesScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <Tab.Screen
        name="Wishlist"
        getComponent={() => require('../screens/client/WishlistScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <Tab.Screen
        name="RequestBuy"
        getComponent={() => require('../screens/client/RequestBuyScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <Tab.Screen
        name="MyRequests"
        getComponent={() => require('../screens/client/RequestBuyScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
    </Tab.Navigator>
  );
}
