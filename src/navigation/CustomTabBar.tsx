import React from 'react';
import {
  InteractionManager,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Reanimated, {
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
} from 'react-native-reanimated';
import { BlurView } from 'expo-blur';
import { HelpCircle, type LucideIcon } from 'lucide-react-native';
import { useTabBar } from './TabBarContext';
import ClientTabGestureSurface from '../components/ClientTabGestureSurface';

const SUB_SCREENS = new Set([
  'Budget',
  'Reports',
  'Settings',
  'Calendar',
  'NootAi',
  'ClientMilestones',
  'Wishlist',
  'Profile',
  'RequestBuy',
  'MyRequests',
  'Changelog',
  'AdminRequests',
  'AdminReminders',
  'AdminReports',
  'AdminSettings',
  'AdminNotifications',
  'AdminMilestones',
  'AdminSalary',
  'AdminExpenses',
  'AdminIpon',
  'AdminSystemHealth',
]);

/** Defers non-essential startup work behind InteractionManager and a delay; returns a cancel callback. */
export function scheduleAfterInteractionsAndDelay(
  task: () => void,
  delayMs = 3500,
): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interactionHandle: { cancel?: () => void } | undefined;

  const scheduleTimer = () => {
    if (cancelled) return;
    timer = setTimeout(() => {
      if (!cancelled) task();
    }, delayMs);
  };

  if (typeof InteractionManager?.runAfterInteractions === 'function') {
    interactionHandle = InteractionManager.runAfterInteractions(scheduleTimer);
  } else {
    scheduleTimer();
  }

  return () => {
    cancelled = true;
    interactionHandle?.cancel?.();
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** Lazily resolves a screen module on first mount and wraps it in ClientTabGestureSurface. */
export function withTabGesture(
  routeName: any,
  getScreenComponent: () => React.ComponentType<any>,
) {
  const GestureWrappedTab = (props: any) => {
    const ScreenComponent = getScreenComponent();
    return (
      <ClientTabGestureSurface routeName={routeName}>
        <ScreenComponent {...props} />
      </ClientTabGestureSurface>
    );
  };

  GestureWrappedTab.displayName = `${routeName}GestureScreen`;
  return GestureWrappedTab;
}

export function CustomTabBar({
  state,
  descriptors,
  navigation,
  isDarkMode,
  icons,
  unreadCount,
}: {
  state: any;
  descriptors: any;
  navigation: any;
  isDarkMode: boolean;
  icons: Record<string, LucideIcon>;
  unreadCount: number;
}) {
  const { isCollapsed, tabBarVisible } = useTabBar();
  const { width: windowWidth } = useWindowDimensions();
  const sliderScale = useSharedValue(1);
  const insets = useSafeAreaInsets();

  const visibleRoutes = state.routes.filter((route: any) => {
    const options = descriptors[route.key].options;
    return options.tabBarButton !== null && options.tabBarItemStyle?.display !== 'none';
  });

  let activeIndex = visibleRoutes.findIndex((r: any) => {
    const activeRouteName = state.routes[state.index].name;
    if (SUB_SCREENS.has(activeRouteName)) {
      return r.name === 'More' || r.name === 'AdminMore';
    }
    return r.name === activeRouteName;
  });

  if (activeIndex === -1) {
    const fallbackIndex = visibleRoutes.findIndex(
      (r: any) => r.name === 'More' || r.name === 'AdminMore',
    );
    activeIndex = fallbackIndex !== -1 ? fallbackIndex : 0;
  }

  const expandedWidth = Math.min(windowWidth - 32, 500);
  const collapsedWidth = 195;

  const barAnimatedStyle = useAnimatedStyle(() => {
    const collapsed = isCollapsed.value;
    const currentWidth = interpolate(collapsed, [0, 1], [expandedWidth, collapsedWidth]);
    const currentHeight = interpolate(collapsed, [0, 1], [64, 52]);
    const currentPadding = interpolate(collapsed, [0, 1], [14, 12]);
    const currentRadius = interpolate(collapsed, [0, 1], [28, 24]);

    const visible = tabBarVisible.value;
    const opacity = visible;
    const translateY = interpolate(visible, [0, 1], [120, 0]);
    const scale = interpolate(visible, [0, 1], [0.9, 1]);

    return {
      width: currentWidth,
      height: currentHeight,
      borderRadius: currentRadius,
      paddingHorizontal: currentPadding,
      opacity,
      transform: [{ translateY }, { scale }],
    };
  });

  const sliderAnimatedStyle = useAnimatedStyle(() => {
    const collapsed = isCollapsed.value;
    const currentWidth = interpolate(collapsed, [0, 1], [expandedWidth, collapsedWidth]);
    const currentPadding = interpolate(collapsed, [0, 1], [14, 12]);

    const innerWidth = currentWidth - currentPadding * 2;
    const step = innerWidth / 5;

    const expandedSliderWidth = step - 8;
    const expandedLeft = currentPadding + activeIndex * step + 4;
    const expandedHeight = 50;
    const expandedTop = 7;
    const expandedRadius = 20;

    const collapsedSliderSize = 38;
    const buttonCenter = currentPadding + activeIndex * step + step / 2;
    const collapsedLeft = buttonCenter - collapsedSliderSize / 2;
    const collapsedHeight = 38;
    const collapsedTop = (52 - 38) / 2;
    const collapsedRadius = 19;

    return {
      width: interpolate(collapsed, [0, 1], [expandedSliderWidth, collapsedSliderSize]),
      left: interpolate(collapsed, [0, 1], [expandedLeft, collapsedLeft]),
      height: interpolate(collapsed, [0, 1], [expandedHeight, collapsedHeight]),
      top: interpolate(collapsed, [0, 1], [expandedTop, collapsedTop]),
      borderRadius: interpolate(collapsed, [0, 1], [expandedRadius, collapsedRadius]),
      transform: [{ scale: sliderScale.value }],
    };
  });

  return (
    <View style={[styles.floatingWrapper, { bottom: Math.max(insets.bottom, 16) }]}>
      <Reanimated.View
        style={[
          styles.barContainer,
          isDarkMode ? styles.barDark : styles.barLight,
          barAnimatedStyle,
        ]}
      >
        <BlurView
          intensity={90}
          tint={isDarkMode ? 'dark' : 'light'}
          style={StyleSheet.absoluteFill}
        />

        <Reanimated.View
          style={[
            styles.slider,
            isDarkMode ? styles.sliderDark : styles.sliderLight,
            sliderAnimatedStyle,
          ]}
        />

        <View style={styles.buttonsWrapper}>
          {visibleRoutes.map((route: any, index: number) => {
            const { options } = descriptors[route.key];
            const label =
              options.tabBarLabel !== undefined
                ? options.tabBarLabel
                : options.title !== undefined
                  ? options.title
                  : route.name;

            const isFocused = index === activeIndex;
            const IconComponent = icons[route.name] ?? HelpCircle;

            const onPress = () => {
              sliderScale.value = withSequence(
                withSpring(0.94, { damping: 28, stiffness: 350 }),
                withSpring(1, { damping: 24, stiffness: 300 }),
              );

              const event = navigation.emit({
                type: 'tabPress',
                target: route.key,
                canPreventDefault: true,
              });

              if (!isFocused && !event.defaultPrevented) {
                navigation.navigate(route.name);
              }
            };

            const labelAnimatedStyle = useAnimatedStyle(() => {
              const collapsed = isCollapsed.value;
              return {
                opacity: interpolate(collapsed, [0, 1], [1, 0]),
                transform: [
                  { translateY: interpolate(collapsed, [0, 1], [0, 8]) },
                  { scale: interpolate(collapsed, [0, 1], [1, 0.8]) },
                ],
                height: interpolate(collapsed, [0, 1], [12, 0]),
                marginTop: interpolate(collapsed, [0, 1], [2, 0]),
              };
            });

            const iconAnimatedStyle = useAnimatedStyle(() => {
              const collapsed = isCollapsed.value;
              return {
                transform: [
                  { translateY: interpolate(collapsed, [0, 1], [0, 1]) },
                  { scale: interpolate(collapsed, [0, 1], [1, 0.95]) },
                ],
              };
            });

            const hasBadge = route.name === 'Notifications' || route.name === 'AdminMore';
            const displayBadge = hasBadge && unreadCount > 0;

            const badgeAnimatedStyle = useAnimatedStyle(() => {
              const collapsed = isCollapsed.value;
              const badgeSize = interpolate(collapsed, [0, 1], [8, 6]);
              const badgeTop = interpolate(collapsed, [0, 1], [-2, 0]);
              const badgeRight = interpolate(collapsed, [0, 1], [-2, 0]);

              return {
                width: badgeSize,
                height: badgeSize,
                borderRadius: badgeSize / 2,
                top: badgeTop,
                right: badgeRight,
                borderWidth: interpolate(collapsed, [0, 1], [1.5, 1]),
              };
            });

            const activeColor = '#ee4d2d';
            const inactiveColor = isDarkMode ? '#64748b' : '#94a3b8';

            const cleanLabel =
              label === 'AdminMore'
                ? 'More'
                : label === 'AdminDashboard'
                  ? 'Overview'
                  : label === 'AdminClients'
                    ? 'Clients'
                    : label === 'AdminOrders'
                      ? 'Orders'
                      : label === 'AdminPayments'
                        ? 'Ledger'
                        : label;

            return (
              <Pressable key={route.key} onPress={onPress} style={styles.tabButton}>
                <Reanimated.View style={[styles.iconContainer, iconAnimatedStyle]}>
                  <IconComponent
                    size={20}
                    color={isFocused ? activeColor : inactiveColor}
                    strokeWidth={isFocused ? 2.5 : 1.5}
                  />

                  {displayBadge && <Reanimated.View style={[styles.badge, badgeAnimatedStyle]} />}
                </Reanimated.View>

                <Reanimated.Text
                  style={[
                    styles.tabLabel,
                    { color: isFocused ? activeColor : inactiveColor },
                    labelAnimatedStyle,
                  ]}
                >
                  {cleanLabel}
                </Reanimated.Text>
              </Pressable>
            );
          })}
        </View>
      </Reanimated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  floatingWrapper: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 999,
  },
  barContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    overflow: 'hidden',
  },
  barLight: {
    backgroundColor: 'rgba(255, 252, 251, 0.65)',
    borderColor: 'rgba(0, 0, 0, 0.06)',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.06,
    shadowRadius: 12,
    elevation: 3,
  },
  barDark: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderColor: 'rgba(255, 255, 255, 0.14)',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.35,
    shadowRadius: 24,
    elevation: 8,
  },
  slider: {
    position: 'absolute',
    borderWidth: 1,
  },
  sliderLight: {
    backgroundColor: 'rgba(238, 77, 45, 0.08)',
    borderColor: 'rgba(238, 77, 45, 0.12)',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
  },
  sliderDark: {
    backgroundColor: 'rgba(238, 77, 45, 0.15)',
    borderColor: 'rgba(238, 77, 45, 0.25)',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.12,
    shadowRadius: 10,
  },
  buttonsWrapper: {
    width: '100%',
    height: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tabButton: {
    flex: 1,
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 20,
  },
  iconContainer: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
  },
  tabLabel: {
    fontSize: 9,
    fontFamily: 'Jakarta-Medium',
    overflow: 'hidden',
  },
  badge: {
    position: 'absolute',
    backgroundColor: '#ee4d2d',
    borderColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 2,
    elevation: 1,
  },
});
