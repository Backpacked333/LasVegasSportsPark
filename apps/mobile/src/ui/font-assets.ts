/**
 * The app's fonts, bundled whole (`@expo-google-fonts`), by the name each face is used under
 * (`fonts` in `theme.ts`). A browser has its own, smaller files: `font-assets.web.ts` (ADR-013).
 */
import { Archivo_400Regular } from '@expo-google-fonts/archivo/400Regular';
import { Archivo_600SemiBold } from '@expo-google-fonts/archivo/600SemiBold';
import { Archivo_700Bold } from '@expo-google-fonts/archivo/700Bold';
import { Archivo_800ExtraBold } from '@expo-google-fonts/archivo/800ExtraBold';
import { MaterialSymbols_400Regular } from '@expo-google-fonts/material-symbols/400Regular';

/** What the root layout loads before rendering (expo-font `useFonts`). */
export const FONT_ASSETS = {
  Archivo_400Regular,
  Archivo_600SemiBold,
  Archivo_700Bold,
  Archivo_800ExtraBold,
  MaterialSymbols_400Regular,
};
