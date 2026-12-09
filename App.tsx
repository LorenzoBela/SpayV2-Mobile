import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { PaperProvider, MD3DarkTheme } from 'react-native-paper';
import { trpc, getTrpcHeaders, fetchWithTimeout } from './src/utils/trpc';
import { httpBatchLink } from '@trpc/client';
import superjson from 'superjson';
import { getCachedUserProfile } from './src/utils/authProfile';
import { initNetworkMonitor } from './src/utils/networkResilience';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { clientPersister, getQueryCacheBuster, shouldDehydrateQuery } from './src/utils/queryPersister';
import { ProgressProvider } from './src/context/ProgressContext';
import { ImpersonationProvider } from './src/context/ImpersonationContext';
import { PostHogProvider } from 'posthog-react-native';
import { posthog } from './src/utils/posthog';
import AppNavigator from './src/navigation/AppNavigator';
import AppUpdateGate from './src/components/AppUpdateGate';
import GlobalPremiumAlert from './src/components/GlobalPremiumAlert';
import GlobalProgressBar from './src/components/GlobalProgressBar';
import NetworkStatusBanner from './src/components/NetworkStatusBanner';
import RootErrorBoundary from './src/components/RootErrorBoundary';
import PrivacyCurtain from './src/components/PrivacyCurtain';
import { useNetworkReconciliation } from './src/hooks/useNetworkReconciliation';
import * as SplashScreen from 'expo-splash-screen';
import * as Font from 'expo-font';
import { enableFreeze } from 'react-native-screens';
import AnimatedSplashScreen from './src/components/AnimatedSplashScreen';

// Freeze off-screen tabs/routes to pause background re-renders while preserving state.
try { enableFreeze(true); } catch {}
// Keep the native splash screen visible until the first frame is ready
SplashScreen.preventAutoHideAsync().catch(() => {});

const APP_LAUNCH_START_MS = Date.now();
let hasReportedColdStart = false;

export function reportColdStartIfReady(
  isInteractive: boolean,
  cachedStartup: boolean,
  nowMs: number = Date.now(),
): number | null {
  if (!isInteractive || hasReportedColdStart) return null;
  hasReportedColdStart = true;
  const durationMs = Math.max(0, Math.round(nowMs - APP_LAUNCH_START_MS));
  try {
    posthog.capture('app_cold_start_ms', {
      duration_ms: durationMs,
      cached: cachedStartup,
    });
  } catch {
    // Telemetry must never block startup or surface runtime errors.
  }
  return durationMs;
}

const OUTFIT_400 = require('@expo-google-fonts/outfit/400Regular/Outfit_400Regular.ttf');
const OUTFIT_600 = require('@expo-google-fonts/outfit/600SemiBold/Outfit_600SemiBold.ttf');
const OUTFIT_700 = require('@expo-google-fonts/outfit/700Bold/Outfit_700Bold.ttf');
const JAKARTA_400 = require('@expo-google-fonts/plus-jakarta-sans/400Regular/PlusJakartaSans_400Regular.ttf');
const JAKARTA_600 = require('@expo-google-fonts/plus-jakarta-sans/600SemiBold/PlusJakartaSans_600SemiBold.ttf');
const JAKARTA_700 = require('@expo-google-fonts/plus-jakarta-sans/700Bold/PlusJakartaSans_700Bold.ttf');

// Fallback aliases for OTA updates running on native binaries without XML font aliases
const FONT_ASSETS = {
  'Outfit-Light': OUTFIT_400,
  'Outfit-Regular': OUTFIT_400,
  'Outfit-Medium': OUTFIT_600,
  'Outfit-SemiBold': OUTFIT_600,
  'Outfit-Bold': OUTFIT_700,
  'Outfit-ExtraBold': OUTFIT_700,
  'Jakarta-Light': JAKARTA_400,
  'Jakarta-Regular': JAKARTA_400,
  'Jakarta-Medium': JAKARTA_600,
  'Jakarta-SemiBold': JAKARTA_600,
  'Jakarta-Bold': JAKARTA_700,
  'Jakarta-ExtraBold': JAKARTA_700,
};

import { queryClient } from './src/utils/queryClient';
export { queryClient };

const getApiUrl = () => {
  const url = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (url) return url.replace(/\/$/, '');
  return 'https://nootspaytracker.vercel.app';
};

const trpcClient = trpc.createClient({
  links: [
    httpBatchLink({
      url: `${getApiUrl()}/api/trpc`,
      headers: getTrpcHeaders,
      fetch: fetchWithTimeout,
      transformer: superjson as any,
      maxURLLength: 2083,
    }),
  ],
});

// Clean themed styles overlay for react-native-paper if required
const darkTheme = {
  ...MD3DarkTheme,
  colors: {
    ...MD3DarkTheme.colors,
    primary: '#ee4d2d',
    background: '#0b0f19',
    surface: '#161c2a',
  },
};

function AppContent() {
  useNetworkReconciliation();

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <PostHogProvider client={posthog} autocapture={{ captureScreens: false }}>
        <ImpersonationProvider>
          <PersistQueryClientProvider
            client={queryClient}
            persistOptions={{
              persister: clientPersister,
              buster: getQueryCacheBuster(),
              maxAge: 1000 * 60 * 60 * 24, // Match 24 hours cache retention
              dehydrateOptions: {
                shouldDehydrateQuery,
              },
            }}
          >
            <trpc.Provider client={trpcClient} queryClient={queryClient}>
              <PaperProvider theme={darkTheme}>
                <ProgressProvider>
                  <SafeAreaProvider>
                    <AppUpdateGate />
                    <AppNavigator />
                    <PrivacyCurtain />
                    <GlobalPremiumAlert />
                    <GlobalProgressBar />
                    <NetworkStatusBanner />
                  </SafeAreaProvider>
                </ProgressProvider>
              </PaperProvider>
            </trpc.Provider>
          </PersistQueryClientProvider>
        </ImpersonationProvider>
      </PostHogProvider>
    </GestureHandlerRootView>
  );
}

export default function App() {
  const [hasCachedStartup] = useState(() => {
    const cached = getCachedUserProfile();
    return Boolean(cached?.linkedProfileId && ['ADMIN', 'CLIENT'].includes(cached?.role));
  });
  const [isSplashAnimationComplete, setIsSplashAnimationComplete] = useState(hasCachedStartup);
  const splashHiddenRef = useRef(false);
  const rootLaidOutRef = useRef(false);

  // Start network monitoring and non-blocking OTA font fallback without gating first paint.
  useEffect(() => initNetworkMonitor(), []);
  useEffect(() => {
    try {
      if (Font.isLoaded('Jakarta-Bold')) return;
    } catch {}
    Font.loadAsync(FONT_ASSETS).catch(() => {});
  }, []);

  useEffect(() => {
    if (rootLaidOutRef.current && isSplashAnimationComplete) {
      reportColdStartIfReady(true, hasCachedStartup);
    }
  }, [hasCachedStartup, isSplashAnimationComplete]);

  const handleRootLayout = useCallback(() => {
    rootLaidOutRef.current = true;
    if (isSplashAnimationComplete) {
      reportColdStartIfReady(true, hasCachedStartup);
    }
    if (splashHiddenRef.current) return;
    splashHiddenRef.current = true;
    SplashScreen.hideAsync().catch(() => {});
  }, [hasCachedStartup, isSplashAnimationComplete]);

  return (
    <RootErrorBoundary>
      <View style={{ flex: 1 }} onLayout={handleRootLayout}>
        <AppContent />
        {!isSplashAnimationComplete && (
          <View style={StyleSheet.absoluteFill}>
            <AnimatedSplashScreen
              onAnimationComplete={() => setIsSplashAnimationComplete(true)}
            />
          </View>
        )}
      </View>
    </RootErrorBoundary>
  );
}
