/* eslint-disable @typescript-eslint/no-require-imports -- fonts must be static requires so Metro bundles them */
/**
 * `font-assets.ts` in a browser, which loads its fonts before it can show a word: the same faces in
 * the format made for browsers, and of the icon font only the icons the code names
 * (`scripts/web-fonts.py` writes them; 131 KB instead of 1.4 MB). ADR-013.
 */
import type * as Phone from './font-assets';

export const FONT_ASSETS: Record<keyof typeof Phone.FONT_ASSETS, number> = {
  Archivo_400Regular: require('../../assets/fonts/Archivo_400Regular.woff2'),
  Archivo_600SemiBold: require('../../assets/fonts/Archivo_600SemiBold.woff2'),
  Archivo_700Bold: require('../../assets/fonts/Archivo_700Bold.woff2'),
  Archivo_800ExtraBold: require('../../assets/fonts/Archivo_800ExtraBold.woff2'),
  MaterialSymbols_400Regular: require('../../assets/fonts/MaterialSymbols_400Regular.woff2'),
};
