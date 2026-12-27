# The browser app's fonts

Written by `scripts/web-fonts.py` (ADR-013); do not edit them. A phone uses the packages
`@expo-google-fonts/archivo` and `@expo-google-fonts/material-symbols` instead.

- `Archivo_*.woff2`: Archivo, whole, in the browser's format. SIL Open Font License 1.1
  (`LICENSE-Archivo.txt`).
- `MaterialSymbols_400Regular.woff2`: Material Symbols, changed: only the icons in `icons.json`.
  Apache License 2.0 (`LICENSE-MaterialSymbols.txt`).

After adding an icon to the app: `pip install "fonttools[woff]"`, then `python3 scripts/web-fonts.py` in
`apps/mobile`, and commit this directory.
