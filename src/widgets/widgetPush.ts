import { withDeadline } from '../utils/networkResilience';
import { syncWidgetData } from '../utils/widgetSync';

const widgetTypes = new Set([
  'PAYMENT_REMINDER', 'BULK_PAYMENTS_CONFIRMED', 'PAYMENT_CONFIRMED', 'PAYMENT_REVERTED', 'PAYMENT_PROOF_REJECTED',
  'RECEIPT_SUBMITTED', 'RECEIPT_APPROVED', 'RECEIPT_REJECTED', 'PURCHASE_REQUEST_SUBMITTED',
  'ORDER_ASSIGNED', 'ORDER_UPDATED', 'ORDER_DELETED', 'ORDER_COMPLETED',
  'SHARED_ORDER_ASSIGNED', 'SHARED_ORDER_PARTICIPANT_REMOVED', 'SHARED_ORDER_PARTICIPANT_PAID', 'SHARED_ORDER_ALL_PAID',
]);

export function isSilentWidgetRefresh(data?: Record<string, unknown>) {
  return data?.type === 'widget_refresh';
}

export async function refreshWidgetForPush(data?: Record<string, unknown>) {
  if (!data || (!isSilentWidgetRefresh(data) && data.category !== 'PAYMENT_UPDATES' && !widgetTypes.has(String(data.type)))) return;
  try {
    await withDeadline((signal) => syncWidgetData(true, signal), 20_000, undefined, 'Widget push refresh');
  } catch {
    // Widget refresh must not suppress a normal tray notification.
  }
}
