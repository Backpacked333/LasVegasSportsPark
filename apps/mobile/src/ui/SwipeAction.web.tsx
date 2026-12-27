/**
 * `SwipeAction.tsx` in a browser: the row as it is. A swipe there is the browser's own way back, and
 * the gesture was never the only way (SPK-UX-009): opening the row and the screen's own button
 * ("Mark all read") do the same.
 */
import { View } from 'react-native';
import type { SwipeActionProps } from './SwipeAction';

export function SwipeAction({ children, style, testID }: SwipeActionProps) {
  return (
    <View style={style} testID={testID}>
      {children}
    </View>
  );
}
