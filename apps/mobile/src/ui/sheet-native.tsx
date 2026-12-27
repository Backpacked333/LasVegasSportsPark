/**
 * The phone's own parts under the visual system (ADR-008): the draggable bottom sheet of
 * `Sheet.tsx` and the root that gestures and sheets need. A browser has neither and does not
 * download them (`sheet-native.web.tsx`, ADR-013): there `Sheet` uses its modal presentation.
 */
import {
  BottomSheetBackdrop,
  BottomSheetModal,
  BottomSheetModalProvider,
  BottomSheetScrollView,
  useBottomSheetModalInternal,
  useBottomSheetSpringConfigs,
  useBottomSheetTimingConfigs,
  type BottomSheetBackdropProps,
} from '@gorhom/bottom-sheet';
import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useMotion } from './motion';
import { makeStyles, motionTokens, radius, spacing, useTheme } from './theme';

/** A `NativeSheets` is above. */
export function useNativeSheets(): boolean {
  // `true` asks for null instead of a throw when no provider is above.
  return useBottomSheetModalInternal(true) !== null;
}

/** What gestures need around the whole app. */
export function GestureRoot({ children }: { children: ReactNode }) {
  return <GestureHandlerRootView style={{ flex: 1 }}>{children}</GestureHandlerRootView>;
}

/** Sheets below render above everything in here, with every context available. */
export function NativeSheets({ children }: { children: ReactNode }) {
  return <BottomSheetModalProvider>{children}</BottomSheetModalProvider>;
}

export interface NativeSheetProps {
  open: boolean;
  locked: boolean;
  onClose: () => void;
  children: ReactNode;
  testID?: string;
}

export function NativeSheet({ open, locked, onClose, children, testID }: NativeSheetProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  const motion = useMotion();
  const ref = useRef<BottomSheetModal>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const spring = useBottomSheetSpringConfigs({ ...motionTokens.springs.sheet });
  const instant = useBottomSheetTimingConfigs({ duration: 0 });

  useEffect(() => {
    if (open) ref.current?.present();
    else ref.current?.dismiss();
  }, [open]);

  const renderBackdrop = useCallback(
    (backdrop: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...backdrop}
        appearsOnIndex={0}
        disappearsOnIndex={-1}
        opacity={1}
        pressBehavior={locked ? 'none' : 'close'}
        style={[backdrop.style, { backgroundColor: colors.backdrop }]}
      />
    ),
    [colors.backdrop, locked],
  );

  return (
    <BottomSheetModal
      ref={ref}
      // Dismissed by the person (a drag, the backdrop): tell the screen. A dismiss the screen asked
      // for (open went false) is not reported back.
      onDismiss={() => {
        if (openRef.current) onClose();
      }}
      backdropComponent={renderBackdrop}
      backgroundStyle={styles.background}
      handleIndicatorStyle={{ backgroundColor: locked ? 'transparent' : colors.control }}
      enablePanDownToClose={!locked}
      animationConfigs={motion.reduced ? instant : spring}
      accessibilityViewIsModal
    >
      <BottomSheetScrollView
        contentContainerStyle={styles.content}
        onAccessibilityEscape={onClose}
        testID={testID ?? 'sheet'}
      >
        {children}
      </BottomSheetScrollView>
    </BottomSheetModal>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  background: {
    backgroundColor: colors.sheet,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
  },
  content: { paddingBottom: spacing.xxl },
}));
