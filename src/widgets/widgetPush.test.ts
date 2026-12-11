import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isSilentWidgetRefresh, refreshWidgetForPush } from './widgetPush';
import { syncWidgetData } from '../utils/widgetSync';

vi.mock('../utils/widgetSync', () => ({ syncWidgetData: vi.fn().mockResolvedValue(undefined) }));

describe('widget push refresh', () => {
  beforeEach(() => vi.mocked(syncWidgetData).mockClear());

  it('syncs a relevant visible push and classifies the refresh-only message', async () => {
    await refreshWidgetForPush({ category: 'PAYMENT_UPDATES', type: 'PAYMENT_UPDATED' });
    await refreshWidgetForPush({ type: 'widget_refresh' });
    expect(syncWidgetData).toHaveBeenCalledTimes(2);
    expect(isSilentWidgetRefresh({ type: 'widget_refresh', title: 'Ignore me' })).toBe(true);
  });

  it('skips unrelated pushes', async () => {
    await refreshWidgetForPush({ category: 'ADS', type: 'CUSTOM_ANNOUNCEMENT' });
    expect(syncWidgetData).not.toHaveBeenCalled();
  });
});
