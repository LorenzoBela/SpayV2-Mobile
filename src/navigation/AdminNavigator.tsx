import React, { useContext, useEffect } from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { useQueryClient } from '@tanstack/react-query';
import { LayoutDashboard, Menu, Receipt, ShoppingBag, Users, type LucideIcon } from 'lucide-react-native';
import { AdminTabParamList, ThemeContext } from './navigationTypes';
import { CustomTabBar, withTabGesture } from './CustomTabBar';
import { useNotifications } from '../hooks/useNotifications';
import { runIdlePrefetch } from '../utils/idlePrefetch';

const ADMIN_TAB_ICONS: Record<string, LucideIcon> = {
  AdminDashboard: LayoutDashboard,
  AdminClients: Users,
  AdminOrders: ShoppingBag,
  AdminPayments: Receipt,
  AdminMore: Menu,
};

const HIDDEN_TAB_OPTIONS = {
  tabBarItemStyle: { display: 'none' },
  tabBarButton: () => null,
} as any;

const AdminTab = createBottomTabNavigator<AdminTabParamList>();

const AdminDashboardGestureScreen = withTabGesture(
  'AdminDashboard',
  () => require('../screens/admin/AdminDashboardScreen').default,
);
const AdminClientsGestureScreen = withTabGesture(
  'AdminClients',
  () => require('../screens/admin/AdminClientsScreen').default,
);
const AdminOrdersGestureScreen = withTabGesture(
  'AdminOrders',
  () => require('../screens/admin/AdminOrdersScreen').default,
);
const AdminPaymentsGestureScreen = withTabGesture(
  'AdminPayments',
  () => require('../screens/admin/AdminPaymentsScreen').default,
);
const AdminMoreGestureScreen = withTabGesture(
  'AdminMore',
  () => require('../screens/admin/AdminMoreScreen').default,
);

function getAdminService() {
  return require('../services/adminService') as typeof import('../services/adminService');
}

export default function AdminNavigator() {
  const { isDarkMode } = useContext(ThemeContext);
  const { unreadCount } = useNotifications();
  const queryClient = useQueryClient();

  useEffect(() => {
    runIdlePrefetch('admin_tabs_warmup', () => {
      const { adminClientsQueryOptions, adminOrdersQueryOptions, adminPaymentsQueryOptions } =
        getAdminService();
      void queryClient.prefetchQuery(adminClientsQueryOptions()).catch(() => {});
      void queryClient.prefetchQuery(adminOrdersQueryOptions()).catch(() => {});
      void queryClient.prefetchQuery(adminPaymentsQueryOptions()).catch(() => {});
    });
  }, [queryClient]);

  return (
    <AdminTab.Navigator
      detachInactiveScreens={true}
      tabBar={(props) => (
        <CustomTabBar
          {...props}
          icons={ADMIN_TAB_ICONS}
          unreadCount={unreadCount}
          isDarkMode={isDarkMode}
        />
      )}
      screenOptions={{ headerShown: false, freezeOnBlur: true }}
    >
      <AdminTab.Screen
        name="AdminDashboard"
        getComponent={() => AdminDashboardGestureScreen}
        options={{ tabBarLabel: 'Overview' }}
      />
      <AdminTab.Screen
        name="AdminClients"
        getComponent={() => AdminClientsGestureScreen}
        options={{ tabBarLabel: 'Clients' }}
        listeners={{
          tabPress: () => {
            runIdlePrefetch('tab_admin_clients', () =>
              queryClient.prefetchQuery(getAdminService().adminClientsQueryOptions()).catch(() => {}),
            );
          },
        }}
      />
      <AdminTab.Screen
        name="AdminOrders"
        getComponent={() => AdminOrdersGestureScreen}
        options={{ tabBarLabel: 'Orders' }}
        listeners={{
          tabPress: () => {
            runIdlePrefetch('tab_admin_orders', () =>
              queryClient.prefetchQuery(getAdminService().adminOrdersQueryOptions()).catch(() => {}),
            );
          },
        }}
      />
      <AdminTab.Screen
        name="AdminPayments"
        getComponent={() => AdminPaymentsGestureScreen}
        options={{ tabBarLabel: 'Ledger' }}
        listeners={{
          tabPress: () => {
            runIdlePrefetch('tab_admin_payments', () =>
              queryClient
                .prefetchQuery(getAdminService().adminPaymentsQueryOptions())
                .catch(() => {}),
            );
          },
        }}
      />
      <AdminTab.Screen
        name="AdminMore"
        getComponent={() => AdminMoreGestureScreen}
        options={{ tabBarLabel: 'More' }}
      />
      <AdminTab.Screen
        name="AdminReminders"
        getComponent={() => require('../screens/admin/AdminRemindersScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminReports"
        getComponent={() => require('../screens/admin/AdminReportsScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminSettings"
        getComponent={() => require('../screens/admin/AdminSettingsScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminNotifications"
        getComponent={() => require('../screens/admin/AdminNotificationsScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminMilestones"
        getComponent={() => require('../screens/admin/AdminMilestonesScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminSalary"
        getComponent={() => require('../screens/admin/AdminSalaryScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminExpenses"
        getComponent={() => require('../screens/admin/AdminExpensesScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminIpon"
        getComponent={() => require('../screens/admin/AdminIponScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminSystemHealth"
        getComponent={() => require('../screens/admin/AdminSystemHealthScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="AdminRequests"
        getComponent={() => require('../screens/admin/AdminRequestsScreen').default}
        options={HIDDEN_TAB_OPTIONS}
      />
      <AdminTab.Screen
        name="NootAi"
        getComponent={() => require('../screens/client/NootAiScreen').default}
        options={{ ...HIDDEN_TAB_OPTIONS, unmountOnBlur: true }}
      />
    </AdminTab.Navigator>
  );
}
