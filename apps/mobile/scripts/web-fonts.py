#!/usr/bin/env python3
"""The fonts of the browser app (ADR-013): made by hand, kept in assets/fonts.

    pip install "fonttools[woff]"          (only the person who runs this needs it)
    python3 scripts/web-fonts.py           (in apps/mobile)

A phone gets its fonts with the app. A browser loads them before it shows a word, and the icon font
alone is larger than the whole app. So the browser gets the text fonts whole, in the format made for
browsers, and of the icon font only the icons that the code names: every text in the code that is
the name of an icon counts. src/ui/__tests__/web-fonts.test.ts fails when a new icon is not in it.
"""
import json
import pathlib
import re

from fontTools import subset
from fontTools.ttLib import TTFont

APP = pathlib.Path(__file__).resolve().parent.parent
FONTS = APP / "node_modules/@expo-google-fonts"
OUT = APP / "assets/fonts"
TEXT = ("Archivo_400Regular", "Archivo_600SemiBold", "Archivo_700Bold", "Archivo_800ExtraBold")
ICONS = "MaterialSymbols_400Regular"


def words_in_code():
    found = set()
    for folder in ("src", "app"):
        for file in (APP / folder).rglob("*.ts*"):
            if "__tests__" not in file.parts:
                found.update(re.findall(r"""['"`]([a-z0-9_]+)['"`]""", file.read_text("utf-8")))
    return found


def icons_of(font):
    """Every word the font draws as an icon, with the icon; some icons have a second name."""
    letters = {glyph: chr(code) for code, glyph in font.getBestCmap().items()}
    found = {}
    for lookup in font["GSUB"].table.LookupList.Lookup:
        for table in lookup.SubTable:
            table = getattr(table, "ExtSubTable", table)
            for first, ligatures in getattr(table, "ligatures", {}).items():
                for ligature in ligatures:
                    word = "".join(letters[part] for part in [first, *ligature.Component])
                    found[word] = ligature.LigGlyph
    return found


def save(font, name):
    font.flavor = "woff2"
    font.recalcTimestamp = False
    font.save(OUT / f"{name}.woff2")
    print(f"{name}.woff2: {(OUT / f'{name}.woff2').stat().st_size / 1024:.0f} KB")


OUT.mkdir(parents=True, exist_ok=True)
for name in TEXT:
    save(TTFont(FONTS / "archivo" / name.split("_")[1] / f"{name}.ttf", recalcTimestamp=False), name)

font = TTFont(FONTS / "material-symbols" / "400Regular" / f"{ICONS}.ttf", recalcTimestamp=False)
icon_of = icons_of(font)
icons = sorted(words_in_code() & set(icon_of))
letters = {font.getBestCmap()[ord(c)] for c in "".join(icons)}
options = subset.Options()
options.layout_features = ["rlig"]
# Without this every icon that the kept letters can spell would be kept as well.
options.layout_closure = False
options.glyph_names = False
options.drop_tables += ["meta"]
subsetter = subset.Subsetter(options)
subsetter.populate(glyphs=letters | {icon_of[word] for word in icons})
subsetter.subset(font)
save(font, ICONS)
missing = set(icons) - set(icons_of(font))
if missing:
    raise SystemExit(f"Not in the font that was made: {sorted(missing)}")
(OUT / "icons.json").write_text(json.dumps(icons, indent=2) + "\n", "utf-8")
print(f"{len(icons)} icons")
