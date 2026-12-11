import { describe, expect, it } from 'vitest';
import { parseWidgetLink, widgetLinkRole } from './widgetLinking';

describe('widget links', () => {
  it('routes installed and legacy widget links to existing screens', () => {
    expect(parseWidgetLink('spay://payments')).toEqual({ root: 'Main', screen: 'Payments' });
    expect(parseWidgetLink('exp+mobile://notifications')).toEqual({ root: 'Main', screen: 'Notifications' });
    expect(parseWidgetLink('spay://admin/reminders')).toEqual({ root: 'Admin', screen: 'AdminReminders' });
  });

  it('passes only valid order and payment IDs to the authorized order screen', () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const paymentId = '22222222-2222-4222-8222-222222222222';
    expect(parseWidgetLink(`spay://order/${orderId}/payment/${paymentId}`)).toEqual({
      root: 'Main', screen: 'Orders', params: { notificationOrderId: orderId, notificationPaymentId: paymentId },
    });
    expect(parseWidgetLink('spay://order/not-an-id')).toBeUndefined();
    expect(parseWidgetLink(`spay://order/${orderId}/payment/not-an-id`)).toBeUndefined();
    expect(parseWidgetLink('exp+mobile://payments?shared_text=https://shopee.ph')).toBeUndefined();
    expect(parseWidgetLink('https://spay.example/admin')).toBeUndefined();
  });

  it('requires admin access for admin paths and screening for client paths', () => {
    const admin = parseWidgetLink('spay://admin')!;
    expect(widgetLinkRole(admin, 'CLIENT', 'VERIFIED')).toBeNull();
    expect(widgetLinkRole(admin, 'ADMIN', null)).toBe('admin');
    const client = parseWidgetLink('spay://dashboard')!;
    expect(widgetLinkRole(client, 'CLIENT', 'PENDING')).toBeNull();
    expect(widgetLinkRole(client, 'CLIENT', 'VERIFIED')).toBe('client');
  });
});
