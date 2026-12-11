import { validNotificationUuid } from '../services/notificationRuntimeState';

const widgetRoutes = {
  dashboard: { root: 'Main', screen: 'Dashboard' },
  payments: { root: 'Main', screen: 'Payments' },
  transactions: { root: 'Main', screen: 'Payments' },
  notifications: { root: 'Main', screen: 'Notifications' },
  reports: { root: 'Main', screen: 'Reports' },
  copilot: { root: 'Main', screen: 'NootAi' },
  admin: { root: 'Admin', screen: 'AdminDashboard' },
  'admin/reminders': { root: 'Admin', screen: 'AdminReminders' },
} as const;

type WidgetRoute = (typeof widgetRoutes)[keyof typeof widgetRoutes] | {
  root: 'Main';
  screen: 'Orders';
  params: { notificationOrderId: string; notificationPaymentId?: string };
};

export function parseWidgetLink(url: string): WidgetRoute | undefined {
  // Match only widget routes. The Expo scheme also carries login and share links.
  const path = /^(?:spay|exp\+mobile):\/\/([^?#]+)\/?$/.exec(url)?.[1].replace(/\/$/, '');
  if (!path) return;
  if (Object.prototype.hasOwnProperty.call(widgetRoutes, path)) return widgetRoutes[path as keyof typeof widgetRoutes];

  const order = /^order\/([^/]+)(?:\/payment\/([^/]+))?$/.exec(path);
  if (!order || !validNotificationUuid(order[1]) || (order[2] && !validNotificationUuid(order[2]))) return;
  return {
    root: 'Main',
    screen: 'Orders',
    params: { notificationOrderId: order[1], notificationPaymentId: order[2] },
  };
}

export function widgetLinkRole(destination: WidgetRoute, userRole: string, verificationStatus: string | null) {
  if (destination.root === 'Admin') return userRole === 'ADMIN' ? 'admin' : null;
  if (userRole === 'ADMIN' || (userRole === 'CLIENT' && verificationStatus === 'VERIFIED')) return 'client';
  return null;
}
