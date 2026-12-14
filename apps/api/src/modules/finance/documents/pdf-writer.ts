/**
 * A small PDF writer for money documents (SPK-PAY-019, **Proposed** amendment PA-17): text and
 * rules on US Letter pages in the two standard fonts every PDF reader has (Helvetica and
 * Helvetica-Bold), so nothing is embedded and no dependency is needed. Database-free and
 * deterministic: the same calls give the same bytes (no clock, no random ids, no compression).
 *
 * Text is written in WinAnsi (Latin-1) encoding; a character outside it is written as "?" rather
 * than dropped, so a document never silently loses a character.
 */

export type PdfFont = 'regular' | 'bold';

export const PAGE_WIDTH = 612;
export const PAGE_HEIGHT = 792;

/** Helvetica advance widths (1/1000 em) for the printable ASCII range 32..126. */
const HELVETICA_WIDTHS: readonly number[] = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
  611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
  667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
  222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
/** What a character outside the ASCII table is measured as (a wide lower-case letter). */
const OTHER_WIDTH = 556;
/**
 * Helvetica-Bold letters run a little wider than Helvetica's; digits, the space and the money
 * punctuation are the same width in both, so a bold amount right-aligns exactly under a regular one.
 */
const BOLD_LETTER_FACTOR = 1.08;

/** A character of the text as its WinAnsi byte, or "?" when the encoding has none. */
function winAnsiByte(char: string): number {
  const code = char.codePointAt(0) ?? 63;
  if (code >= 32 && code <= 126) return code;
  if (code >= 160 && code <= 255) return code;
  switch (char) {
    case '‘':
      return 145;
    case '’':
      return 146;
    case '“':
      return 147;
    case '”':
      return 148;
    case '•':
      return 149;
    case '–':
      return 150;
    case '—':
      return 151;
    case '−':
      return 45;
    default:
      return 63;
  }
}

/** The text as a PDF literal string in WinAnsi: "(…)" with the delimiters and non-ASCII escaped. */
export function pdfString(text: string): string {
  let out = '(';
  for (const char of text) {
    const byte = winAnsiByte(char);
    if (byte === 40 || byte === 41 || byte === 92) out += `\\${String.fromCharCode(byte)}`;
    else if (byte > 126) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(byte);
  }
  return `${out})`;
}

/** The width of the text in points at the size given. */
export function textWidth(text: string, size: number, font: PdfFont = 'regular'): number {
  let units = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const width = code >= 32 && code <= 126 ? (HELVETICA_WIDTHS[code - 32] as number) : OTHER_WIDTH;
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 126;
    units += font === 'bold' && letter ? width * BOLD_LETTER_FACTOR : width;
  }
  return (units / 1000) * size;
}

/** Breaks the text into lines no wider than the width given, at spaces (a long word is kept whole). */
export function wrapText(
  text: string,
  size: number,
  maxWidth: number,
  font: PdfFont = 'regular',
): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/u).filter((w) => w.length > 0)) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && textWidth(candidate, size, font) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

const number = (value: number): string => (Math.round(value * 100) / 100).toString();

export interface TextOptions {
  font?: PdfFont;
  size?: number;
  /** `right`: `x` is where the text ends. */
  align?: 'left' | 'right';
  /** Grey level of the text, 0 (black) to 1 (white). */
  grey?: number;
}

/** One document being written: pages of text and horizontal rules, then `build()`. */
export class PdfDocument {
  private readonly pages: string[][] = [];

  constructor(private readonly info: { title: string }) {
    this.addPage();
  }

  get pageCount(): number {
    return this.pages.length;
  }

  addPage(): void {
    this.pages.push([]);
  }

  private get page(): string[] {
    return this.pages[this.pages.length - 1] as string[];
  }

  /** Text with its baseline at `y` points from the bottom of the page. */
  text(x: number, y: number, text: string, options: TextOptions = {}): void {
    const size = options.size ?? 10;
    const font = options.font ?? 'regular';
    const start = options.align === 'right' ? x - textWidth(text, size, font) : x;
    const grey = options.grey ?? 0;
    this.page.push(
      `BT /${font === 'bold' ? 'F2' : 'F1'} ${number(size)} Tf ${number(grey)} g ${number(start)} ${number(y)} Td ${pdfString(text)} Tj ET`,
    );
  }

  /** A horizontal rule from `x1` to `x2` at `y`. */
  rule(x1: number, x2: number, y: number, grey = 0.75): void {
    this.page.push(
      `${number(grey)} G 0.5 w ${number(x1)} ${number(y)} m ${number(x2)} ${number(y)} l S`,
    );
  }

  /** The finished file: PDF 1.4 with a cross-reference table whose offsets are exact. */
  build(): Buffer {
    const objects: string[] = [];
    const pageCount = this.pages.length;
    // 1 catalog, 2 pages, 3 and 4 fonts, 5 info, then a page object and its content per page.
    const pageObject = (index: number) => 6 + index * 2;
    objects.push('<< /Type /Catalog /Pages 2 0 R >>');
    objects.push(
      `<< /Type /Pages /Kids [${this.pages.map((_, i) => `${pageObject(i)} 0 R`).join(' ')}] /Count ${pageCount} >>`,
    );
    objects.push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    );
    objects.push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    );
    objects.push(`<< /Title ${pdfString(this.info.title)} /Producer (SportsPark) >>`);
    this.pages.forEach((operations, index) => {
      const content = operations.join('\n');
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageObject(index) + 1} 0 R >>`,
      );
      objects.push(
        `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
      );
    });

    let body = '%PDF-1.4\n';
    const offsets: number[] = [];
    objects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(body, 'latin1'));
      body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xrefAt = Buffer.byteLength(body, 'latin1');
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
    return Buffer.from(body, 'latin1');
  }
}
