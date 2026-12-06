import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import { supabase } from '../utils/supabase';
import { queryClient } from '../utils/queryClient';

const UNREAD_COUNT_STALE_TIME_MS = 30_000;

export const getUnreadNotificationCountQueryKey = (userId: string) =>
  ['unreadCount', userId] as const;

async function queryUnreadNotificationCount(userId: string): Promise<number> {
  const { data: rpcCount, error: rpcError } = await supabase.rpc('get_unread_notification_count', {
    p_user_id: userId,
  });
  if (!rpcError && typeof rpcCount === 'number') {
    return rpcCount;
  }

  const { count, error } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('read_at', null);

  if (error) throw error;
  return count ?? 0;
}

/** Shared unread-count query deduped across NotificationProvider and DynamicIslandContext. */
export async function fetchUnreadNotificationCount(
  userId: string,
  opts?: { force?: boolean },
): Promise<number> {
  if (!userId) return 0;
  if (typeof queryClient?.fetchQuery === 'function') {
    return queryClient.fetchQuery({
      queryKey: getUnreadNotificationCountQueryKey(userId),
      staleTime: opts?.force ? 0 : UNREAD_COUNT_STALE_TIME_MS,
      queryFn: () => queryUnreadNotificationCount(userId),
    });
  }
  return queryUnreadNotificationCount(userId);
}

export type UserNotificationHandlers = {
  onChange?: (payload: any) => void;
  onInsert?: (notification: any) => void;
};

type UserChannelHub = {
  subscribers: Set<UserNotificationHandlers>;
  channel: ReturnType<typeof supabase.channel> | null;
  appStateSub?: { remove: () => void };
};

const userChannelHubs = new Map<string, UserChannelHub>();

function attachUserChannel(userId: string, hub: UserChannelHub): void {
  if (hub.channel || hub.subscribers.size === 0) return;
  const uniqueId = `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  const channel = supabase
    .channel(`user-notifications-${userId}-${uniqueId}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'notifications',
        filter: `user_id=eq.${userId}`,
      },
      (payload) => {
        for (const sub of [...hub.subscribers]) {
          try {
            sub.onChange?.(payload);
            if (payload?.eventType === 'INSERT' && payload?.new) {
              sub.onInsert?.(payload.new);
            }
          } catch (err) {
            console.warn('[useNotifications] Realtime subscriber error:', err);
          }
        }
      },
    );
  channel.subscribe();
  hub.channel = channel;
}

function detachUserChannel(hub: UserChannelHub): void {
  if (!hub.channel) return;
  const ch = hub.channel;
  hub.channel = null;
  void supabase.removeChannel(ch);
}

/**
 * Ref-counted single user-filtered notifications channel shared across
 * NotificationProvider, DynamicIslandContext, and AppNavigator tray mirroring.
 */
export function subscribeUserNotifications(
  userId: string,
  handlers: UserNotificationHandlers,
): () => void {
  if (!userId) return () => {};

  let hub = userChannelHubs.get(userId);
  if (!hub) {
    hub = { subscribers: new Set(), channel: null };
    userChannelHubs.set(userId, hub);

    if (typeof AppState?.addEventListener === 'function') {
      hub.appStateSub = AppState.addEventListener('change', (nextState) => {
        const currentHub = userChannelHubs.get(userId);
        if (!currentHub) return;
        if (nextState === 'active') {
          attachUserChannel(userId, currentHub);
          for (const sub of [...currentHub.subscribers]) {
            try {
              sub.onChange?.({ eventType: 'RESYNC' });
            } catch {}
          }
        } else if (nextState === 'background' || nextState === 'inactive') {
          detachUserChannel(currentHub);
        }
      });
    }
  }

  hub.subscribers.add(handlers);
  const currentAppState = AppState?.currentState;
  if (currentAppState !== 'background' && currentAppState !== 'inactive') {
    attachUserChannel(userId, hub);
  }

  return () => {
    const activeHub = userChannelHubs.get(userId);
    if (!activeHub) return;
    activeHub.subscribers.delete(handlers);
    if (activeHub.subscribers.size === 0) {
      activeHub.appStateSub?.remove();
      detachUserChannel(activeHub);
      userChannelHubs.delete(userId);
    }
  };
}

interface NotificationContextType {
  unreadCount: number;
  setUnreadCount: React.Dispatch<React.SetStateAction<number>>;
  refreshUnreadCount: () => Promise<void>;
}

const NotificationContext = createContext<NotificationContextType>({
  unreadCount: 0,
  setUnreadCount: () => {},
  refreshUnreadCount: async () => {},
});

export const useNotifications = () => useContext(NotificationContext);

export const NotificationProvider = ({
  children,
  userId,
}: {
  children: React.ReactNode;
  userId: string | undefined;
}) => {
  const [unreadCount, setUnreadCountState] = useState(0);
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  const setUnreadCount: React.Dispatch<React.SetStateAction<number>> = useCallback(
    (next) => {
      setUnreadCountState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (userIdRef.current && typeof queryClient?.setQueryData === 'function') {
          queryClient.setQueryData(getUnreadNotificationCountQueryKey(userIdRef.current), resolved);
        }
        return resolved;
      });
    },
    [],
  );

  const loadUnreadCount = useCallback(
    async (force: boolean) => {
      if (!userId) {
        setUnreadCountState(0);
        return;
      }
      try {
        const nextCount = await fetchUnreadNotificationCount(userId, { force });
        if (userIdRef.current === userId) {
          setUnreadCountState(nextCount);
        }
      } catch (e) {
        console.warn('[NotificationProvider] Failed to fetch unread count:', e);
      }
    },
    [userId],
  );

  const refreshUnreadCount = useCallback(async () => {
    await loadUnreadCount(true);
  }, [loadUnreadCount]);

  useEffect(() => {
    if (!userId) {
      setUnreadCountState(0);
      return;
    }

    void loadUnreadCount(false);

    const cache = typeof queryClient?.getQueryCache === 'function' ? queryClient.getQueryCache() : null;
    const unsubscribeCache =
      cache && typeof cache.subscribe === 'function'
        ? cache.subscribe((event) => {
            const key = event?.query?.queryKey;
            if (Array.isArray(key) && key[0] === 'unreadCount' && key[1] === userId) {
              const data = event.query.state?.data;
              if (typeof data === 'number') {
                setUnreadCountState(data);
              }
            }
          })
        : undefined;

    const unsubscribeRealtime = subscribeUserNotifications(userId, {
      onChange: () => {
        void loadUnreadCount(true);
      },
    });

    return () => {
      unsubscribeCache?.();
      unsubscribeRealtime();
    };
  }, [userId, loadUnreadCount]);

  const value = useMemo(
    () => ({ unreadCount, setUnreadCount, refreshUnreadCount }),
    [unreadCount, setUnreadCount, refreshUnreadCount],
  );

  return (
    <NotificationContext.Provider value={value}>
      {children}
    </NotificationContext.Provider>
  );
};

