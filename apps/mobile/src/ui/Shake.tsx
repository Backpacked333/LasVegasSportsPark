/**
 * Shake (handoff M 5b: "A wrong code shakes the boxes and clears them"; ADR-008 motion): moves its
 * children side to side once each time `trigger` changes. With reduced motion nothing moves (the
 * screen says what happened in words, so the shake is never the only cue).
 */
import type { ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { useMotion } from './motion';
import { Shaking } from './moving';

export function Shake({
  trigger,
  children,
  style,
}: {
  /** Each new value shakes once; 0 never does. */
  trigger: number;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const motion = useMotion();
  return (
    <Shaking trigger={trigger} duration={motion.duration('slow')} style={style}>
      {children}
    </Shaking>
  );
}
