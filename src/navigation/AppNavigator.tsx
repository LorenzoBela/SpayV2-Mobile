import { pushRegistrationGate } from '../services/pushRegistrationGate';
import { signOutWithNotifications } from '../utils/notificationSignOut';
import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  View,
  StyleSheet,
  Animated,
  StatusBar,
  AppState,
  Appearance,
  useColorScheme,
  Platform,
  Linking,
  type AppStateStatus,
} from 'react-native';
import { NavigationContainer, DefaultTheme, DarkTheme } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { Session } from '@supabase/supabase-js';
import * as Notifications from 'expo-notifications';
import notifee, { EventType } from '@notifee/react-native';
import * as SystemUI from 'expo-system-ui';
import { useQueryClient } from '@tanstack/react-query';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { TabBarProvider } from './TabBarContext';
import { scheduleAfterInteractionsAndDelay } from './CustomTabBar';
import { storage } from '../utils/queryPersister';
import { runIdlePrefetch } from '../utils/idlePrefetch';
import { getPersistedTheme, syncStartupTheme, type ThemePreference } from '../utils/themeStorage';
import { supabase } from '../utils/supabase';
import { posthog } from '../utils/posthog';
import {
  getCachedAccessToken,
  getLinkedProfileForUser,
  getCachedUserProfile,
  setCachedUserProfile,
  setCachedAuthSession,
  clearMemoryProfileCache,
  primeCurrentUserProfile,
  getSessionWithTimeout,
  getStoredSessionWithTimeout,
  getOptimisticStartupProfile,
  verifyStoredSessionInBackground,
} from '../utils/authProfile';
import { isRetryableNetworkError, retryWithJitter, subscribeReconnect } from '../utils/networkResilience';
import { clearWidgetData, syncWidgetData } from '../utils/widgetSync';
import { useImpersonation } from '../context/ImpersonationContext';
import { DynamicIslandProvider } from '../context/DynamicIslandContext';
import FloatingDynamicIsland from '../components/FloatingDynamicIsland';
import ImpersonationBanner from '../components/ImpersonationBanner';
import PremiumLoader from '../components/PremiumLoader';
import BiometricLockOverlay from '../components/BiometricLockOverlay';
import { parseShopeeShareText } from '../utils/shopeeParser';
import {
  mirrorToLocalTray,
  flushNotificationReceipts,
  markOwnedTrayNotificationRead,
  readOwnedNotification,
  reportNotificationReceipt,
  setupAndroidNotificationChannels,
} from '../services/notificationService';
import { notificationRuntime, queueNotificationAction, subscribeToPendingNotificationAction } from '../services/notificationRuntime';
import { notificationDestination, validNotificationUuid } from '../services/notificationRuntimeState';
import { parseWidgetLink, widgetLinkRole } from './widgetLinking';
import SamsungBatteryOptimizationModal from '../components/SamsungBatteryOptimizationModal';
import {
  registerForFcmNotifications,
  ensureDeviceRegistration,
  subscribeToFcmTokenRefresh,
  subscribeToForegroundFcmMessages,
} from '../services/fcmNotificationService';
import { runFcmHeartbeatCheck } from '../services/fcmHeartbeatService';
import {
  AuthStackParamList,
  RoleContext,
  RootStackParamList,
  ThemeContext,
} from './navigationTypes';
import { NotificationProvider, subscribeUserNotifications } from '../hooks/useNotifications';
import useMobileInactivity from '../hooks/useMobileInactivity';

const ONBOARDING_COMPLETED_KEY = 'has_completed_onboarding';

const Stack = createNativeStackNavigator<RootStackParamList>();
const AuthStack = createNativeStackNavigator<AuthStackParamList>();

const AuthNavigator = () => (
  <AuthStack.Navigator screenOptions={{ headerShown: false }}>
    <AuthStack.Screen
      name="Login"
      getComponent={() => require('../screens/auth/LoginScreen').default}
    />
  </AuthStack.Navigator>
);

export default function AppNavigator() {
  const queryClient = useQueryClient();
  const { impersonatedUser, isImpersonating } = useImpersonation();

  const [session, setSession] = useState<Session | null>(null);
  const [signedInInteractively, setSignedInInteractively] = useState(false);
  const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState<boolean | null>(() => {
    try {
      const cached = storage.getString(ONBOARDING_COMPLETED_KEY);
      if (cached === 'true') return true;
      if (cached === 'false') return false;
    } catch {
      // Fall back to AsyncStorage read below
    }
    return null;
  });

  useEffect(() => {
    if (hasCompletedOnboarding === true) return;
    let cancelled = false;
    AsyncStorage.getItem(ONBOARDING_COMPLETED_KEY)
      .then((val) => {
        if (cancelled) return;
        const completed = val === 'true';
        setHasCompletedOnboarding(completed);
        try {
          storage.set(ONBOARDING_COMPLETED_KEY, completed ? 'true' : 'false');
        } catch {
          // Non-fatal MMKV backfill failure
        }
      })
      .catch(() => {
        if (!cancelled) setHasCompletedOnboarding(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hasCompletedOnboarding]);

  // Enable application-wide mobile session inactivity tracking
  useMobileInactivity(Boolean(session));

  const [loading, setLoading] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [profileLoading, setProfileLoading] = useState(true);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<string | null>(null);
  const [verificationStatus, setVerificationStatus] = useState<string | null>(null);
  const [verificationNotes, setVerificationNotes] = useState<string | null>(null);
  const [activeRole, setActiveRole] = useState<'admin' | 'client' | null>(null);
  const [linkedProfileId, setLinkedProfileId] = useState<string | null>(null);
  const isMountedRef = useRef(true);
  const sessionAbortRef = useRef<AbortController | null>(null);
  const backgroundRefreshAbortRef = useRef<AbortController | null>(null);
  const profileAbortRef = useRef<AbortController | null>(null);
  const needsBackgroundSessionRefreshRef = useRef(false);
  const sessionRef = useRef<Session | null>(session);
  const loadingRef = useRef(loading);
  const sessionErrorRef = useRef<string | null>(sessionError);
  const profileLoadingRef = useRef(profileLoading);
  const profileErrorRef = useRef<string | null>(profileError);
  const userRoleRef = useRef<string | null>(userRole);
  const activeRoleRef = useRef<'admin' | 'client' | null>(activeRole);
  sessionRef.current = session;
  loadingRef.current = loading;
  sessionErrorRef.current = sessionError;
  profileLoadingRef.current = profileLoading;
  profileErrorRef.current = profileError;
  userRoleRef.current = userRole;
  activeRoleRef.current = activeRole;
  const navigationRef = useRef<any>(null);
  const [notificationActionVersion, setNotificationActionVersion] = useState(0);
  const [deepLinkVersion, setDeepLinkVersion] = useState(0);
  const pendingShopeeDeepLinkRef = useRef<{ url: string; title?: string } | null>(null);
  const pendingWidgetLinkRef = useRef<{ destination: NonNullable<ReturnType<typeof parseWidgetLink>>; ownerId?: string } | null>(null);
  const processingNotification = useRef(false);

  const effectiveUserId = isImpersonating && impersonatedUser?.id ? impersonatedUser.id : linkedProfileId;

  const prevImpersonatingRef = useRef(isImpersonating);

  useEffect(() => {
    if (isImpersonating && activeRole !== 'client') {
      setActiveRole('client');
    } else if (prevImpersonatingRef.current && !isImpersonating) {
      // Always redirect admin to RoleSelection menu when exiting impersonation
      setActiveRole(null);
    }
    prevImpersonatingRef.current = isImpersonating;
  }, [isImpersonating, activeRole]);

  // ── Theme State & Resilient Persistence ──
  const systemColorScheme = useColorScheme();
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => getPersistedTheme());

  const isDarkMode = React.useMemo(() => {
    if (themePreference === 'dark') return true;
    if (themePreference === 'light') return false;
    if (systemColorScheme === 'dark') return true;
    if (systemColorScheme === 'light') return false;
    return Appearance?.getColorScheme ? Appearance.getColorScheme() === 'dark' : true;
  }, [themePreference, systemColorScheme]);

  useEffect(() => {
    const appearanceSub = Appearance.addChangeListener(() => {
      if (themePreference === 'auto') {
        setThemePreference('auto');
      }
    });

    const appStateSub = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
      if (nextAppState === 'active' && themePreference === 'auto') {
        setThemePreference('auto');
      }
    });

    return () => {
      appearanceSub.remove();
      appStateSub.remove();
    };
  }, [themePreference]);

  // Paint native Android root decor view to prevent navigation white flashes (OTA-safe)
  useEffect(() => {
    try {
      if (SystemUI && typeof SystemUI.setBackgroundColorAsync === 'function') {
        SystemUI.setBackgroundColorAsync(isDarkMode ? '#000000' : '#f1f5f9').catch(() => {});
      }
    } catch {
      // Graceful fallback for legacy native binaries receiving OTA updates
    }
  }, [isDarkMode]);

  const themeChangeVersion = useRef(0);

  const setTheme = useCallback(
    (nextTheme: ThemePreference) => {
      const { savePersistedTheme } = require('../utils/themeStorage') as typeof import('../utils/themeStorage');
      themeChangeVersion.current += 1;
      setThemePreference(nextTheme);
      const targetUserId = linkedProfileId || session?.user?.id;
      savePersistedTheme(nextTheme, targetUserId);
    },
    [linkedProfileId, session?.user?.id],
  );

  const toggleTheme = useCallback(() => {
    const { savePersistedTheme } = require('../utils/themeStorage') as typeof import('../utils/themeStorage');
    themeChangeVersion.current += 1;
    const nextPref: ThemePreference = isDarkMode ? 'light' : 'dark';
    setThemePreference(nextPref);
    const targetUserId = linkedProfileId || session?.user?.id;
    savePersistedTheme(nextPref, targetUserId);
  }, [isDarkMode, linkedProfileId, session?.user?.id]);

  const navigationTheme = React.useMemo(() => {
    const baseTheme = isDarkMode ? DarkTheme : DefaultTheme;
    return {
      ...baseTheme,
      dark: isDarkMode,
      colors: {
        ...baseTheme.colors,
        background: isDarkMode ? '#000000' : '#f1f5f9',
      },
    };
  }, [isDarkMode]);

  const profileRequestVersion = useRef(0);

  const refreshSessionInBackground = useCallback(async (expectedUserId?: string) => {
    backgroundRefreshAbortRef.current?.abort();
    const controller = new AbortController();
    backgroundRefreshAbortRef.current = controller;

    const result = await verifyStoredSessionInBackground(controller.signal, 5000);
    if (!isMountedRef.current || controller.signal.aborted || result.status === 'aborted') return;

    if (result.status === 'refreshed') {
      needsBackgroundSessionRefreshRef.current = false;
      setCachedAuthSession(result.session);
      setSession(result.session);
      setSessionError(null);
      return;
    }

    if (result.status === 'signed_out') {
      if (!expectedUserId || sessionRef.current?.user?.id === expectedUserId) {
        clearWidgetData();
        needsBackgroundSessionRefreshRef.current = false;
        setSession(null);
      }
      return;
    }

    if (result.status === 'auth_failed') {
      clearWidgetData();
      needsBackgroundSessionRefreshRef.current = false;
      console.warn('[AppNavigator] Definitive auth failure during background refresh, signing out:', result.error);
      profileRequestVersion.current += 1;
      profileAbortRef.current?.abort();
      setSession(null);
      setUserRole(null);
      setActiveRole(null);
      setLinkedProfileId(null);
      setProfileLoading(false);
      return;
    }

    // Transient/offline/timeout error: keep optimistic session and retry on reconnect
    needsBackgroundSessionRefreshRef.current = true;
    console.warn('[AppNavigator] Background session refresh deferred:', result.error);
  }, []);

  const loadInitialSession = useCallback(async () => {
    sessionAbortRef.current?.abort();
    const controller = new AbortController();
    sessionAbortRef.current = controller;
    setSessionError(null);
    setLoading(true);
    try {
      const storedSession = await getStoredSessionWithTimeout(1500, controller.signal).catch(() => null);
      if (!isMountedRef.current || controller.signal.aborted) return;

      if (storedSession) {
        const optimisticProfile = getOptimisticStartupProfile(storedSession);
        setCachedAuthSession(storedSession);
        setSession(storedSession);
        setSessionError(null);

        if (optimisticProfile) {
          setUserRole(optimisticProfile.role);
          setVerificationStatus(optimisticProfile.verificationStatus ?? null);
          setVerificationNotes(optimisticProfile.verificationNotes ?? null);
          setLinkedProfileId(optimisticProfile.linkedProfileId);
          setActiveRole(optimisticProfile.role === 'CLIENT' ? 'client' : null);
          setProfileLoading(false);
        }

        setLoading(false);
        const expiresAtMs = (storedSession.expires_at ?? 0) * 1000;
        if (optimisticProfile || expiresAtMs - 30_000 <= Date.now()) {
          void refreshSessionInBackground(storedSession.user.id);
        }
        return;
      }

      const initialSession = await getSessionWithTimeout(5000, controller.signal);
      if (!isMountedRef.current || controller.signal.aborted) return;
      setSession(initialSession);
      setSessionError(null);
      setLoading(false);
    } catch (error: any) {
      if (!isMountedRef.current || controller.signal.aborted || error?.name === 'AbortError') return;
      console.warn('[AppNavigator] Failed to restore session:', error);
      setSessionError(error?.message || 'Unable to verify your session. Please try again.');
      setLoading(false);
    }
  }, [refreshSessionInBackground]);

  useEffect(() => {
    isMountedRef.current = true;
    void loadInitialSession();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, nextSession) => {
      const previousUserId = sessionRef.current?.user.id;
      if (
        event === 'SIGNED_OUT' ||
        (event === 'INITIAL_SESSION' && !nextSession) ||
        (event === 'SIGNED_IN' && !previousUserId) ||
        (previousUserId && previousUserId !== nextSession?.user.id)
      ) {
        clearWidgetData();
      }
      sessionAbortRef.current?.abort();
      backgroundRefreshAbortRef.current?.abort();
      needsBackgroundSessionRefreshRef.current = false;
      setCachedAuthSession(nextSession);
      setSession(nextSession);
      setSessionError(null);
      setLoading(false);
      if (nextSession?.user?.id) {
        if (event === 'SIGNED_IN') {
          pushRegistrationGate.resume();
          if (!sessionRef.current) {
            setSignedInInteractively(true);
          }
        }
        posthog.identify(nextSession.user.id, {
          email: nextSession.user.email ?? '',
          platform: 'mobile',
        });
      }
      if (event === 'SIGNED_OUT') {
        if (pendingWidgetLinkRef.current?.ownerId) pendingWidgetLinkRef.current = null;
        setSignedInInteractively(false);
        profileRequestVersion.current += 1;
        profileAbortRef.current?.abort();
        clearMemoryProfileCache();
        posthog.reset();
        try {
          queryClient.clear();
          storage.clearAll();
          console.log('[AppNavigator] Wiped query cache and MMKV storage on sign out.');
        } catch (e) {
          console.warn('[AppNavigator] Failed to clear storage on sign out:', e);
        }
        setUserRole(null);
        setActiveRole(null);
        setLinkedProfileId(null);
      }
    });

    return () => {
      isMountedRef.current = false;
      sessionAbortRef.current?.abort();
      backgroundRefreshAbortRef.current?.abort();
      profileAbortRef.current?.abort();
      subscription.unsubscribe();
    };
  }, [loadInitialSession, queryClient]);

  const fetchProfileRole = useCallback(async (user: Session['user'], options?: { force?: boolean }) => {
    profileAbortRef.current?.abort();
    const controller = new AbortController();
    profileAbortRef.current = controller;

    const initialThemeVersion = themeChangeVersion.current;
    const requestVersion = ++profileRequestVersion.current;
    const isActive = () =>
      isMountedRef.current &&
      requestVersion === profileRequestVersion.current &&
      !controller.signal.aborted;
    const hasCachedProfile = Boolean(getCachedUserProfile(user.id));
    let accountReady = hasCachedProfile;
    if (!hasCachedProfile) {
      setProfileLoading(true);
    }
    setProfileError(null);
    try {
      const data = await retryWithJitter(
        (attempt) =>
          getLinkedProfileForUser(user, {
            signal: controller.signal,
            force: Boolean(options?.force) || attempt > 1,
          }),
        {
          retries: 1,
          minTimeoutMs: 400,
          maxTimeoutMs: 800,
          signal: controller.signal,
          shouldRetry: (err) => {
            if (!isRetryableNetworkError(err)) return false;
            const msg = typeof (err as any)?.message === 'string' ? (err as any).message.toLowerCase() : '';
            return !msg.includes('jwt') && !msg.includes('refresh_token') && !msg.includes('invalid claim');
          },
        },
      );

      if (!isActive()) return;
      primeCurrentUserProfile(user.id, data);
      const targetId = data?.id || user.id;
      setLinkedProfileId(targetId);

      // Account access is ready. Theme synchronization must not gate navigation.
      const role = data?.role === 'ADMIN' ? 'ADMIN' : 'CLIENT';
      const nextVerificationStatus = data?.verification_status ?? null;
      const nextVerificationNotes = data?.verification_notes ?? null;
      setUserRole(role);
      setVerificationStatus(nextVerificationStatus);
      setVerificationNotes(nextVerificationNotes);
      setActiveRole((current) => (role === 'CLIENT' ? 'client' : current));
      setProfileLoading(false);
      accountReady = true;
      try {
        setCachedUserProfile({
          authUserId: user.id,
          role,
          linkedProfileId: targetId,
          verificationStatus: nextVerificationStatus,
          verificationNotes: nextVerificationNotes,
          theme: getPersistedTheme(),
          name: data?.name ?? user.user_metadata?.full_name ?? user.user_metadata?.name ?? null,
          avatarUrl:
            (data as any)?.avatar_url ??
            (data as any)?.avatarUrl ??
            user.user_metadata?.avatar_url ??
            user.user_metadata?.picture ??
            null,
        });
      } catch (error) {
        console.warn('[AppNavigator] Failed to cache account profile:', error);
      }

      const effectiveTheme = await syncStartupTheme(
        targetId,
        () => isActive() && themeChangeVersion.current === initialThemeVersion,
        controller.signal,
      ).catch((themeErr) => {
        console.warn('[AppNavigator] Theme sync skipped:', themeErr);
        return null;
      });
      if (effectiveTheme !== null && isActive()) setThemePreference(effectiveTheme);
    } catch (error: any) {
      if (!isActive() || error?.name === 'AbortError') return;
      console.warn('[AppNavigator] Failed to fetch profile role:', error);
      if (!accountReady) {
        setProfileError(error?.message || 'Failed to sync account role settings.');
      }
    } finally {
      if (isActive()) {
        setProfileLoading(false);
      }
    }
  }, []);

  // Fetch profile to check role
  useEffect(() => {
    if (loading || sessionError) return;
    if (session?.user) {
      const cached = getCachedUserProfile(session.user.id);
      if (cached) {
        setUserRole(cached.role);
        setVerificationStatus(cached.verificationStatus ?? null);
        setVerificationNotes(cached.verificationNotes ?? null);
        setLinkedProfileId(cached.linkedProfileId);
        setActiveRole(cached.role === 'CLIENT' ? 'client' : null);
        // Only unlock immediately from cache if admin or verification status was already cached
        if (cached.role === 'ADMIN' || cached.verificationStatus != null) {
          setProfileLoading(false);
        }
        if (cached.role === 'ADMIN') {
          runIdlePrefetch(`admin_dash_${session.user.id}`, () =>
            queryClient.prefetchQuery({
              queryKey: ['admin-dashboard'],
              queryFn: ({ signal }) => {
                const { fetchAdminDashboardOrThrow } = require('../services/adminService') as typeof import('../services/adminService');
                return fetchAdminDashboardOrThrow(signal);
              },
              staleTime: 30_000,
            }),
          );
        }
      } else {
        setUserRole(null);
        setVerificationStatus(null);
        setVerificationNotes(null);
        setLinkedProfileId(null);
        setActiveRole(null);
        setProfileLoading(true);
      }
      void fetchProfileRole(session.user);
    } else {
      setUserRole(null);
      setVerificationStatus(null);
      setVerificationNotes(null);
      setActiveRole(null);
      setLinkedProfileId(null);
      setProfileLoading(false);
      setProfileError(null);
    }
    return () => {
      profileRequestVersion.current += 1;
      profileAbortRef.current?.abort();
    };
  }, [loading, sessionError, session?.user?.id, fetchProfileRole, queryClient]);

  // Auto-recover session or profile startup failures when network transitions offline -> online
  useEffect(() => {
    return subscribeReconnect(() => {
      if (sessionErrorRef.current || (!sessionRef.current && loadingRef.current)) {
        void loadInitialSession();
        return;
      }
      if (needsBackgroundSessionRefreshRef.current && sessionRef.current?.user?.id) {
        void refreshSessionInBackground(sessionRef.current.user.id);
      }
      if (
        sessionRef.current?.user &&
        (profileErrorRef.current ||
          profileLoadingRef.current ||
          userRoleRef.current === null ||
          needsBackgroundSessionRefreshRef.current)
      ) {
        void fetchProfileRole(sessionRef.current.user, { force: true });
      }
    });
  }, [loadInitialSession, refreshSessionInBackground, fetchProfileRole]);

  useEffect(() => {
    return scheduleAfterInteractionsAndDelay(() => {
      void setupAndroidNotificationChannels();
    }, 3000);
  }, []);

  const nativeFcmRegisteredRef = useRef(false);

  useEffect(() => {
    if (loading) return;
    const previous = notificationRuntime.owner();
    if (!session) notificationRuntime.bind(null);
    else if (linkedProfileId && !profileLoading && getCachedUserProfile(session.user.id)?.linkedProfileId === linkedProfileId) {
      notificationRuntime.bind({ authUserId: session.user.id, profileId: linkedProfileId });
    } else if (notificationRuntime.owner()?.authUserId !== session.user.id) {
      notificationRuntime.bind(null);
    }
    const current = notificationRuntime.owner();
    if (previous && (previous.authUserId !== current?.authUserId || previous.profileId !== current?.profileId)) {
      // Delivered tray content belongs to the old account even after local cache removal.
      void notifee.cancelAllNotifications().catch(() => undefined);
      void Notifications.dismissAllNotificationsAsync().catch(() => undefined);
      void notifee.setBadgeCount(0).catch(() => undefined);
    }
  }, [loading, session?.user?.id, linkedProfileId, profileLoading]);

  // Capture taps even before authentication/profile/navigation are ready.
  useEffect(() => {
    const captureExpo = (response: Notifications.NotificationResponse | null) => {
      if (!response || response.actionIdentifier === 'expo.modules.notifications.actions.DISMISS') return;
      queueNotificationAction(
        response.notification.request.content.data || {},
        response.actionIdentifier === 'mark_read' ? 'mark_read' : 'open',
      );
    };
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(captureExpo);
    void Notifications.getLastNotificationResponseAsync()
      .then((response) => {
        captureExpo(response);
        if (response) void Notifications.clearLastNotificationResponseAsync();
      })
      .catch(() => undefined);
    const unsubscribeNotifee = notifee.onForegroundEvent(({ type, detail }) => {
      if (type !== EventType.PRESS && type !== EventType.ACTION_PRESS) return;
      queueNotificationAction(detail.notification?.data || {}, detail.pressAction?.id === 'mark_read' ? 'mark_read' : 'open');
    });
    if (Platform.OS === 'android' && typeof notifee.getInitialNotification === 'function') {
      void notifee
        .getInitialNotification()
        .then((initial) => {
          if (initial) queueNotificationAction(initial.notification.data || {}, initial.pressAction?.id === 'mark_read' ? 'mark_read' : 'open');
        })
        .catch(() => undefined);
    }
    const unsubscribePending = subscribeToPendingNotificationAction(() => setNotificationActionVersion((v) => v + 1));
    return () => {
      responseSubscription.remove();
      unsubscribeNotifee();
      unsubscribePending();
    };
  }, []);

  useEffect(() => {
    if (loading || profileLoading || !session || !linkedProfileId || !userRole || isImpersonating || processingNotification.current) return;
    const pending = notificationRuntime.pending();
    if (!pending) return;
    const authUserId = session.user.id;
    const adminAction = pending.data.screen?.startsWith('Admin') || pending.data.type === 'PURCHASE_REQUEST_SUBMITTED';
    const role = userRole === 'ADMIN' ? (adminAction ? 'admin' : activeRole || 'admin') : 'client';
    if (activeRole !== role) {
      setActiveRole(role);
      return;
    }
    if (!navigationRef.current?.isReady()) return;
    processingNotification.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const owned = await readOwnedNotification(pending.notificationId);
        const owner = notificationRuntime.owner();
        if (cancelled || owner?.authUserId !== authUserId || owner.profileId !== linkedProfileId) return;
        const key = `${pending.notificationId}:${pending.action}`;
        if (notificationRuntime.handled(key)) {
          notificationRuntime.clearPending(pending.notificationId, pending.action);
          return;
        }
        if (pending.action === 'mark_read') {
          if (!owned) {
            notificationRuntime.clearPending(pending.notificationId, pending.action);
            return;
          }
          if (!(await markOwnedTrayNotificationRead(pending.notificationId, pending.notificationId))) return;
        } else {
          // The database-owned row is authoritative; remote route/IDs are never used without ownership.
          const data = owned?.data && typeof owned.data === 'object' ? (owned.data as Record<string, unknown>) : {};
          const trusted = owned ? { ...data, type: owned.type } : {};
          const destination = notificationDestination(validNotificationUuid(data.orderId) ? { ...trusted, screen: 'Orders' } : trusted, role);
          const params = {
            notificationId: owned?.id,
            notificationOrderId: validNotificationUuid(data.orderId) ? data.orderId : undefined,
            notificationPaymentId: validNotificationUuid(data.paymentId) ? data.paymentId : undefined,
          };
          if (destination.screen) navigationRef.current?.navigate(destination.root, { screen: destination.screen, params });
          else navigationRef.current?.navigate(destination.root, params);
          if (owned) void reportNotificationReceipt(owned.id, 'opened');
        }
        notificationRuntime.recordHandled(key);
        notificationRuntime.clearPending(pending.notificationId, pending.action);
      } catch {
        // Keep the bounded action for an authenticated foreground retry; no fake read success.
        console.warn('[Notifications] Open/read action awaits a connection.');
      } finally {
        processingNotification.current = false;
        if (cancelled) setNotificationActionVersion((v) => v + 1);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loading, profileLoading, session?.user?.id, linkedProfileId, userRole, activeRole, isImpersonating, notificationActionVersion]);

  // Defer widget sync behind InteractionManager + ~3.5s so startup renders first
  useEffect(() => {
    if (!session?.user?.id || !effectiveUserId || profileLoading) return;
    return scheduleAfterInteractionsAndDelay(() => {
      void syncWidgetData();
    }, 3500);
  }, [session?.user?.id, effectiveUserId, profileLoading]);

  // Defer presence channel & last-seen heartbeat behind InteractionManager + ~3.5s
  useEffect(() => {
    if (!session?.user?.id || !linkedProfileId || profileLoading) return;

    let isDisposed = false;
    let lastHeartbeatAt = 0;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    let appStateSub: { remove: () => void } | undefined;
    let heartbeatInterval: ReturnType<typeof setInterval> | undefined;

    const mobilePlatform = Platform.OS === 'ios' ? 'ios' : 'android';
    const serverUrl = process.env.EXPO_PUBLIC_API_URL || 'https://nootspaytracker.vercel.app';

    const sendHeartbeat = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastHeartbeatAt < 120_000) return;
      lastHeartbeatAt = now;
      try {
        let token = getCachedAccessToken();
        if (!token) {
          const fresh = await getSessionWithTimeout(3000).catch(() => null);
          token = fresh?.access_token ?? null;
        }
        if (!token || isDisposed) return;
        await fetch(`${serverUrl}/api/user/heartbeat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ platform: mobilePlatform }),
        });
      } catch {
        // Non-blocking heartbeat
      }
    };

    const cancelDeferred = scheduleAfterInteractionsAndDelay(() => {
      if (isDisposed) return;
      const activeChannel = supabase.channel('presence:spay-clients', {
        config: { presence: { key: linkedProfileId } },
      });
      channel = activeChannel;

      const trackIfActive = () => {
        if (isDisposed || AppState.currentState !== 'active') return;
        void activeChannel.track({
          profile_id: linkedProfileId,
          platform: mobilePlatform,
          online_at: new Date().toISOString(),
        });
      };

      activeChannel.subscribe((status) => {
        if (status === 'SUBSCRIBED' && !isDisposed) {
          trackIfActive();
          if (AppState.currentState === 'active') {
            void sendHeartbeat(true);
          }
        }
      });

      appStateSub = AppState.addEventListener('change', (nextState) => {
        if (nextState === 'active') {
          trackIfActive();
          void sendHeartbeat(false);
        } else if (nextState === 'background' || nextState === 'inactive') {
          void activeChannel.untrack();
          void sendHeartbeat(true);
        }
      });

      heartbeatInterval = setInterval(() => {
        if (AppState.currentState === 'active') {
          void sendHeartbeat(false);
        }
      }, 120_000);
    }, 3500);

    return () => {
      isDisposed = true;
      cancelDeferred();
      if (heartbeatInterval !== undefined) clearInterval(heartbeatInterval);
      appStateSub?.remove();
      if (channel) {
        void channel.untrack();
        void supabase.removeChannel(channel);
      }
    };
  }, [session?.user?.id, linkedProfileId, profileLoading]);

  // Share one user-filtered notifications channel and defer FCM device registration
  useEffect(() => {
    if (
      !session?.user?.id ||
      !linkedProfileId ||
      profileLoading ||
      getCachedUserProfile(session.user.id)?.linkedProfileId !== linkedProfileId
    ) {
      return;
    }
    pushRegistrationGate.resume();

    let isMounted = true;
    let unsubscribeFcmTokenRefresh: (() => void) | undefined;

    const cancelFcmDeferred = scheduleAfterInteractionsAndDelay(() => {
      if (!isMounted) return;
      void (async () => {
        try {
          const fcmToken = await registerForFcmNotifications(linkedProfileId);
          if (!isMounted) return;
          nativeFcmRegisteredRef.current = Boolean(fcmToken);
          if (fcmToken) {
            const unsub = subscribeToFcmTokenRefresh(linkedProfileId);
            if (!isMounted) {
              unsub();
            } else {
              unsubscribeFcmTokenRefresh = unsub;
            }
          }
        } catch (error: any) {
          console.warn('[FCM] Startup registration warning:', error?.message || error);
        }
      })();
    }, 3000);

    const unsubscribeRealtime = subscribeUserNotifications(linkedProfileId, {
      onInsert: (notification) => {
        if (nativeFcmRegisteredRef.current && notification.type !== 'SALARY_ALERT') return;
        void mirrorToLocalTray(notification).catch(() =>
          console.warn('[Notifications] Tray display unavailable.'),
        );
      },
    });

    const appStateSubscription = AppState.addEventListener('change', (nextAppState) => {
      if (nextAppState === 'active' && isMounted && linkedProfileId) {
        setNotificationActionVersion((v) => v + 1);
        void flushNotificationReceipts();
        void ensureDeviceRegistration(linkedProfileId, 1);
        void runFcmHeartbeatCheck(linkedProfileId);
      }
    });

    const unsubscribeForegroundFcm = subscribeToForegroundFcmMessages();

    const receivedSubscription = Notifications.addNotificationReceivedListener((event) => {
      const notificationId = event.request.content.data?.notificationId;
      if (typeof notificationId === 'string') {
        void reportNotificationReceipt(notificationId, 'received');
      }
    });

    return () => {
      isMounted = false;
      nativeFcmRegisteredRef.current = false;
      cancelFcmDeferred();
      unsubscribeFcmTokenRefresh?.();
      unsubscribeForegroundFcm();
      unsubscribeRealtime();
      receivedSubscription.remove();
      appStateSubscription.remove();
    };
  }, [linkedProfileId, profileLoading, session?.user?.id]);

  useEffect(() => {
    const handleDeepLink = (url: string | null) => {
      if (!url) return;
      const widgetDestination = parseWidgetLink(url);
      if (widgetDestination) {
        pendingWidgetLinkRef.current = { destination: widgetDestination, ownerId: sessionRef.current?.user.id };
        setDeepLinkVersion((v) => v + 1);
        return;
      }
      try {
        let textToParse = url;
        if (url.includes('shared_text=')) {
          const match = url.match(/[?&]shared_text=([^&]+)/);
          if (match && match[1]) {
            textToParse = decodeURIComponent(match[1]);
          }
        } else if (url.includes('url=')) {
          const match = url.match(/[?&]url=([^&]+)/);
          if (match && match[1]) {
            textToParse = decodeURIComponent(match[1]);
          }
        }
        const parsed = parseShopeeShareText(decodeURIComponent(textToParse));
        if (parsed.isShopee && parsed.url) {
          if (navigationRef.current?.isReady() && activeRoleRef.current === 'client') {
            navigationRef.current.navigate('Main', {
              screen: 'RequestBuy',
              params: { initialUrl: parsed.url, initialTitle: parsed.title },
            });
          } else {
            pendingShopeeDeepLinkRef.current = { url: parsed.url, title: parsed.title ?? undefined };
            setDeepLinkVersion((v) => v + 1);
          }
        }
      } catch (err) {
        console.warn('[AppNavigator] Deep link parse error:', err);
      }
    };

    let active = true;
    let receivedLiveLink = false;
    const linkingSubscription = Linking.addEventListener('url', (event) => {
      receivedLiveLink = true;
      handleDeepLink(event.url);
    });
    void Linking.getInitialURL().then((url) => {
      if (active && !receivedLiveLink) handleDeepLink(url);
    }).catch(() => undefined);

    return () => {
      active = false;
      linkingSubscription.remove();
    };
  }, []);

  const [showOverlay, setShowOverlay] = useState(true);
  const overlayOpacity = useRef(new Animated.Value(1)).current;

  const isActuallyLoading =
    loading ||
    Boolean(sessionError) ||
    (Boolean(session) && (userRole === null || profileLoading)) ||
    Boolean(profileError);

  useEffect(() => {
    const pending = pendingWidgetLinkRef.current;
    if (!pending || isActuallyLoading || hasCompletedOnboarding !== true || !session || !linkedProfileId || !userRole || isImpersonating) return;
    if (pending.ownerId && pending.ownerId !== session.user.id) {
      pendingWidgetLinkRef.current = null;
      return;
    }
    pending.ownerId ??= session.user.id;
    if (userRole !== 'ADMIN' && verificationStatus !== 'VERIFIED') return;
    const role = widgetLinkRole(pending.destination, userRole, verificationStatus);
    if (!role) {
      pendingWidgetLinkRef.current = null;
      return;
    }
    if (activeRole !== role) {
      setActiveRole(role);
      return;
    }
    const { destination } = pending;
    if (!navigationRef.current?.isReady() || !navigationRef.current.getRootState()?.routeNames.includes(destination.root)) return;
    pendingWidgetLinkRef.current = null;
    navigationRef.current.navigate(destination.root, {
      screen: destination.screen,
      params: 'params' in destination ? destination.params : undefined,
    });
  }, [isActuallyLoading, hasCompletedOnboarding, session, linkedProfileId, userRole, verificationStatus, isImpersonating, activeRole, deepLinkVersion]);

  useEffect(() => {
    if (
      isActuallyLoading ||
      !pendingShopeeDeepLinkRef.current ||
      activeRole !== 'client' ||
      !navigationRef.current?.isReady()
    ) {
      return;
    }
    const pending = pendingShopeeDeepLinkRef.current;
    pendingShopeeDeepLinkRef.current = null;
    navigationRef.current.navigate('Main', {
      screen: 'RequestBuy',
      params: { initialUrl: pending.url, initialTitle: pending.title },
    });
  }, [isActuallyLoading, activeRole, deepLinkVersion]);

  useEffect(() => {
    if (!isActuallyLoading) {
      Animated.timing(overlayOpacity, {
        toValue: 0,
        duration: 350,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) {
          setShowOverlay(false);
        }
      });
    } else {
      setShowOverlay(true);
      overlayOpacity.setValue(1);
    }
  }, [isActuallyLoading, overlayOpacity]);

  const handleRetry = useCallback(() => {
    if (!session?.user) {
      void loadInitialSession();
      return;
    }
    void fetchProfileRole(session.user, { force: true });
  }, [session?.user, loadInitialSession, fetchProfileRole]);

  if (hasCompletedOnboarding === false) {
    const OnboardingScreen = require('../screens/auth/OnboardingScreen').default;
    return (
      <OnboardingScreen
        onComplete={() => {
          try {
            storage.set(ONBOARDING_COMPLETED_KEY, 'true');
          } catch {
            // Non-fatal MMKV write failure
          }
          setHasCompletedOnboarding(true);
        }}
      />
    );
  }

  return (
    <ThemeContext.Provider value={{ isDarkMode, themePreference, toggleTheme, setTheme }}>
      <RoleContext.Provider value={{ userRole, activeRole, setActiveRole }}>
        <NotificationProvider userId={effectiveUserId || undefined}>
          <DynamicIslandProvider
            userId={effectiveUserId || undefined}
            userRole={userRole || undefined}
            activeRole={activeRole}
            sessionExists={!!session}
          >
            <TabBarProvider>
              <View style={{ flex: 1, backgroundColor: isDarkMode ? '#000000' : '#f1f5f9' }}>
                <StatusBar
                  barStyle={isDarkMode ? 'light-content' : 'dark-content'}
                  backgroundColor={isDarkMode ? '#000000' : '#ffffff'}
                  translucent={false}
                  animated
                />

                <ImpersonationBanner />

                {!isActuallyLoading && (
                  <BiometricLockOverlay sessionExists={!!session} skipInitialLock={signedInInteractively}>
                    <NavigationContainer
                      ref={navigationRef}
                      theme={navigationTheme}
                      onReady={() => {
                        setNotificationActionVersion((v) => v + 1);
                        setDeepLinkVersion((v) => v + 1);
                      }}
                    >
                      <Stack.Navigator screenOptions={{ headerShown: false }}>
                        {session ? (
                          userRole !== 'ADMIN' && verificationStatus !== 'VERIFIED' ? (
                            <Stack.Screen name="AccountScreening">
                              {() => {
                                const AccountScreeningScreen = require('../screens/auth/AccountScreeningScreen').default;
                                return (
                                  <AccountScreeningScreen
                                    name={session.user?.user_metadata?.full_name ?? session.user?.user_metadata?.name ?? null}
                                    email={session.user?.email ?? null}
                                    avatarUrl={session.user?.user_metadata?.avatar_url ?? session.user?.user_metadata?.picture ?? null}
                                    status={verificationStatus ?? 'PENDING'}
                                    notes={verificationNotes}
                                    onRefreshStatus={async () => {
                                      if (session?.user) {
                                        await fetchProfileRole(session.user, { force: true });
                                      }
                                    }}
                                    onSignOut={async () => {
                                      await signOutWithNotifications();
                                    }}
                                  />
                                );
                              }}
                            </Stack.Screen>
                          ) : userRole === 'ADMIN' && activeRole === null ? (
                            <Stack.Screen name="RoleSelect">
                              {(props) => {
                                const RoleSelectionScreen = require('../screens/auth/RoleSelectionScreen').default;
                                return (
                                  <RoleSelectionScreen
                                    {...props}
                                    onSelectRole={(role: 'admin' | 'client') => setActiveRole(role)}
                                    onSignOut={async () => {
                                      await signOutWithNotifications();
                                    }}
                                  />
                                );
                              }}
                            </Stack.Screen>
                          ) : activeRole === 'admin' ? (
                            <>
                              <Stack.Screen
                                name="Admin"
                                getComponent={() => require('./AdminNavigator').default}
                              />
                              <Stack.Screen
                                name="AdminRequests"
                                getComponent={() => require('../screens/admin/AdminRequestsScreen').default}
                              />
                              <Stack.Screen
                                name="AdminSalary"
                                getComponent={() => require('../screens/admin/AdminSalaryScreen').default}
                              />
                              <Stack.Screen
                                name="AdminExpenses"
                                getComponent={() => require('../screens/admin/AdminExpensesScreen').default}
                              />
                              <Stack.Screen
                                name="AdminIpon"
                                getComponent={() => require('../screens/admin/AdminIponScreen').default}
                              />
                              <Stack.Screen
                                name="AdminSystemHealth"
                                getComponent={() => require('../screens/admin/AdminSystemHealthScreen').default}
                              />
                              <Stack.Screen
                                name="Changelog"
                                getComponent={() => require('../screens/client/ChangelogScreen').default}
                                options={{ headerShown: false }}
                              />
                            </>
                          ) : (
                            <>
                              <Stack.Screen
                                name="Main"
                                getComponent={() => require('./ClientNavigator').default}
                              />
                              <Stack.Screen
                                name="RequestBuy"
                                getComponent={() => require('../screens/client/RequestBuyScreen').default}
                              />
                              <Stack.Screen
                                name="MyRequests"
                                getComponent={() => require('../screens/client/RequestBuyScreen').default}
                              />
                              <Stack.Screen
                                name="Changelog"
                                getComponent={() => require('../screens/client/ChangelogScreen').default}
                                options={{ headerShown: false }}
                              />
                            </>
                          )
                        ) : (
                          <Stack.Screen name="Auth" getComponent={() => AuthNavigator} />
                        )}
                      </Stack.Navigator>
                    </NavigationContainer>
                  </BiometricLockOverlay>
                )}

                {!!session && !!activeRole && !(userRole !== 'ADMIN' && verificationStatus !== 'VERIFIED') && !showOverlay && (
                  <FloatingDynamicIsland />
                )}

                {!showOverlay && <SamsungBatteryOptimizationModal />}

                {showOverlay && (
                  <Animated.View
                    style={[
                      StyleSheet.absoluteFill,
                      {
                        opacity: overlayOpacity,
                        zIndex: 9999,
                      },
                    ]}
                  >
                    <PremiumLoader
                      title={session ? 'Loading Account' : 'Signing In'}
                      subtitle={session ? 'Loading your profile...' : 'Connecting...'}
                      error={sessionError || profileError}
                      onRetry={handleRetry}
                    />
                  </Animated.View>
                )}
              </View>
            </TabBarProvider>
          </DynamicIslandProvider>
        </NotificationProvider>
      </RoleContext.Provider>
    </ThemeContext.Provider>
  );
}
