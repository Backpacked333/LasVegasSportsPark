/**
 * What moves in the app, in one place (ADR-008 motion): a press that draws in, a highlight that
 * breathes, a shake, days that slide in and a toast that rises. The components of the visual system
 * decide whether and for how long (`useMotion()`); here is only how. On a phone the native animation
 * library draws it; `moving.web.tsx` leaves it to the browser, whose own animations do the same
 * without downloading that library (SPK-UX-001 as PA-23 proposes, ADR-013). Nothing else imports it.
 */
import { useCallback, useEffect, type ReactNode } from 'react';
import {
  Pressable,
  type GestureResponderEvent,
  type PressableProps,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  FadeInDown,
  FadeOut,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { motionTokens } from './theme';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export interface ScalingPressableProps extends Omit<PressableProps, 'style'> {
  /** False while motion is reduced: no transform at all, what is drawn is the plain style. */
  moves: boolean;
  style?: StyleProp<ViewStyle>;
}

/** Springs to `motionTokens.pressScale` while held, and back. */
export function ScalingPressable({
  moves,
  onPressIn,
  onPressOut,
  style,
  ...pressable
}: ScalingPressableProps) {
  const scale = useSharedValue(1);
  const animated = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      if (moves) scale.value = withSpring(motionTokens.pressScale, motionTokens.springs.press);
      onPressIn?.(event);
    },
    [moves, onPressIn, scale],
  );
  const handlePressOut = useCallback(
    (event: GestureResponderEvent) => {
      if (moves) scale.value = withSpring(1, motionTokens.springs.press);
      else scale.value = 1;
      onPressOut?.(event);
    },
    [moves, onPressOut, scale],
  );
  return (
    <AnimatedPressable
      {...pressable}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={moves ? [style, animated] : style}
    />
  );
}

/** Fades in and out for as long as it is there, `half` milliseconds each way. */
export function Breathing({
  half,
  style,
  testID,
}: {
  half: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const opacity = useSharedValue(0);
  useEffect(() => {
    opacity.value = withRepeat(
      withTiming(1, { duration: half, easing: Easing.bezier(...motionTokens.easings.standard) }),
      -1,
      true,
    );
    return () => cancelAnimation(opacity);
  }, [half, opacity]);
  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.View style={[style, animated]} testID={testID} />;
}

export interface MovedProps extends Pick<ViewProps, 'accessibilityLabel' | 'testID'> {
  /** Each new value moves the children once; 0 never does. */
  trigger: number;
  /** The whole movement in milliseconds; 0 while motion is reduced, when nothing moves. */
  duration: number;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** Side to side, five steps. */
export function Shaking({ trigger, duration, children, style, ...view }: MovedProps) {
  const offset = useSharedValue(0);
  useEffect(() => {
    if (trigger === 0 || duration === 0) return;
    const step = Math.max(1, Math.round(duration / 6));
    offset.value = withSequence(
      withTiming(-10, { duration: step }),
      withTiming(10, { duration: step }),
      withTiming(-6, { duration: step }),
      withTiming(6, { duration: step }),
      withTiming(0, { duration: step }),
    );
  }, [trigger, duration, offset]);
  const moving = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  return (
    <Animated.View {...view} style={[style, moving]}>
      {children}
    </Animated.View>
  );
}

/** From `from` points to the side into place. */
export function SlidingIn({
  trigger,
  duration,
  from,
  children,
  style,
  ...view
}: MovedProps & { from: number }) {
  const offset = useSharedValue(0);
  useEffect(() => {
    if (trigger === 0 || duration === 0) {
      offset.value = 0;
      return;
    }
    offset.value = from;
    offset.value = withTiming(0, {
      duration,
      easing: Easing.bezier(...motionTokens.easings.standard),
    });
  }, [trigger, from, duration, offset]);
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  return (
    <Animated.View {...view} style={[style, slide]}>
      {children}
    </Animated.View>
  );
}

/** Fades and rises in, and fades out; at once where a duration is 0. */
export function Appearing({
  appear,
  leave,
  children,
  style,
  pointerEvents,
}: {
  appear: number;
  leave: number;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  pointerEvents?: ViewProps['pointerEvents'];
}) {
  return (
    <Animated.View
      entering={appear === 0 ? undefined : FadeInDown.duration(appear)}
      exiting={leave === 0 ? undefined : FadeOut.duration(leave)}
      style={style}
      pointerEvents={pointerEvents}
    >
      {children}
    </Animated.View>
  );
}
