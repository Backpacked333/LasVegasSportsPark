/**
 * `moving.tsx` in a browser: the browser's own animations (`Element.animate`, a CSS transition).
 * Nothing is downloaded for them, and one the browser does not run leaves everything in its place.
 * What a browser does not have is the fade of something that is already gone (`Appearing`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, View, type GestureResponderEvent, type ViewStyle } from 'react-native';
import type * as Phone from './moving';
import { motionTokens } from './theme';

type Props<T extends keyof typeof Phone> = Parameters<(typeof Phone)[T]>[0];

const EASING = `cubic-bezier(${motionTokens.easings.standard.join(', ')})`;

const heldStyle = (held: boolean): ViewStyle =>
  // The three `transition` properties are the browser's; React Native's types do not know them.
  ({
    transform: [{ scale: held ? motionTokens.pressScale : 1 }],
    transitionProperty: 'transform',
    transitionDuration: `${motionTokens.durations.fast}ms`,
    transitionTimingFunction: 'ease-out',
  }) as ViewStyle;

export function ScalingPressable({
  moves,
  onPressIn,
  onPressOut,
  style,
  ...pressable
}: Props<'ScalingPressable'>) {
  const [held, setHeld] = useState(false);
  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      setHeld(true);
      onPressIn?.(event);
    },
    [onPressIn],
  );
  const handlePressOut = useCallback(
    (event: GestureResponderEvent) => {
      setHeld(false);
      onPressOut?.(event);
    },
    [onPressOut],
  );
  return (
    <Pressable
      {...pressable}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={moves ? [style, heldStyle(held)] : style}
    />
  );
}

/** Runs an animation on the element each time `trigger` changes, and ends it with the element. */
function useAnimation(
  trigger: unknown,
  frames: Keyframe[] | null,
  timing: KeyframeAnimationOptions,
) {
  const ref = useRef<View>(null);
  const latest = useRef({ frames, timing });
  latest.current = { frames, timing };
  useEffect(() => {
    const { frames: now, timing: how } = latest.current;
    if (!now) return undefined;
    const animation = (ref.current as unknown as Element | null)?.animate?.(now, how);
    return () => animation?.cancel();
  }, [trigger]);
  return ref;
}

const shifted = (x: number): Keyframe => ({ transform: `translateX(${x}px)` });

export function Breathing({ half, style, testID }: Props<'Breathing'>) {
  const ref = useAnimation(half, [{ opacity: 0 }, { opacity: 1 }], {
    duration: half,
    easing: EASING,
    iterations: Infinity,
    direction: 'alternate',
  });
  return <View ref={ref} style={style} testID={testID} />;
}

export function Shaking({ trigger, duration, children, ...view }: Props<'Shaking'>) {
  const frames = [0, -10, 10, -6, 6, 0].map(shifted);
  const ref = useAnimation(trigger, trigger === 0 || duration === 0 ? null : frames, { duration });
  return (
    <View {...view} ref={ref}>
      {children}
    </View>
  );
}

export function SlidingIn({ trigger, duration, from, children, ...view }: Props<'SlidingIn'>) {
  const frames = trigger === 0 || duration === 0 ? null : [shifted(from), shifted(0)];
  const ref = useAnimation(trigger, frames, { duration, easing: EASING });
  return (
    <View {...view} ref={ref}>
      {children}
    </View>
  );
}

export function Appearing({ appear, children, style, pointerEvents }: Props<'Appearing'>) {
  const frames = [
    { opacity: 0, transform: 'translateY(25px)' },
    { opacity: 1, transform: 'none' },
  ];
  const ref = useAnimation('once', appear === 0 ? null : frames, {
    duration: appear,
    easing: 'ease-out',
  });
  return (
    <View ref={ref} style={style} pointerEvents={pointerEvents}>
      {children}
    </View>
  );
}
