import { describe, expect, it } from 'vitest';
import { pdfXrefOffsets as xrefOffsets } from '../testing/pdf-text';
import { PAGE_WIDTH, PdfDocument, pdfString, textWidth, wrapText } from './pdf-writer';

describe('SPK-PAY-019 the PDF writer (database-free, no dependency)', () => {
  it('writes a file a reader can open: header, trailer and a cross-reference table whose offsets are exact', () => {
    const pdf = new PdfDocument({ title: 'A test' });
    pdf.text(54, 700, 'First line');
    pdf.rule(54, PAGE_WIDTH - 54, 690);
    pdf.addPage();
    pdf.text(54, 700, 'Second page', { font: 'bold', size: 14 });
    const bytes = pdf.build();
    const text = bytes.toString('latin1');

    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);
    expect(text).toContain('/Root 1 0 R');
    expect(text).toContain('/Count 2');

    const offsets = xrefOffsets(bytes);
    // Catalog, pages, two fonts, info, then a page and its content for each of the two pages.
    expect(offsets).toHaveLength(9);
    offsets.forEach((offset, index) => {
      expect(text.slice(offset, offset + `${index + 1} 0 obj\n`.length)).toBe(
        `${index + 1} 0 obj\n`,
      );
    });
    expect(text).toContain(`/Size ${offsets.length + 1}`);
  });

  it('states the exact length of every content stream', () => {
    const pdf = new PdfDocument({ title: 'Lengths' });
    pdf.text(54, 700, 'Café (terrace) \\ 50%');
    const text = pdf.build().toString('latin1');
    const streams = [...text.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/gu)];
    expect(streams).toHaveLength(1);
    for (const stream of streams) expect((stream[2] as string).length).toBe(Number(stream[1]));
  });

  it('escapes the string delimiters and writes Latin-1 as octal, so the file stays plain ASCII', () => {
    expect(pdfString('a (b) c\\d')).toBe('(a \\(b\\) c\\\\d)');
    expect(pdfString('Café · 3 × $40')).toBe('(Caf\\351 \\267 3 \\327 $40)');
    expect(pdfString('“Fall” – league’s')).toBe('(\\223Fall\\224 \\226 league\\222s)');
    const pdf = new PdfDocument({ title: 'Niño' });
    pdf.text(54, 700, 'Señor Núñez');
    expect([...pdf.build()].every((byte) => byte < 128)).toBe(true);
  });

  it('writes a character the encoding lacks as "?" instead of dropping it', () => {
    expect(pdfString('日本 5')).toBe('(?? 5)');
    expect(pdfString('ok 🙂')).toBe('(ok ?)');
    expect(pdfString('tab\there')).toBe('(tab?here)');
  });

  it('measures text in Helvetica and right-aligns to the point given', () => {
    // "$40.00": $ 556, 4 556, 0 556, . 278, 0 556, 0 556 = 3058 units.
    expect(textWidth('$40.00', 10)).toBeCloseTo(30.58, 5);
    expect(textWidth('', 10)).toBe(0);
    // Digits and money punctuation are as wide in bold; letters are wider.
    expect(textWidth('-$1,240.00', 10, 'bold')).toBe(textWidth('-$1,240.00', 10));
    expect(textWidth('Paid', 10, 'bold')).toBeGreaterThan(textWidth('Paid', 10));
    const pdf = new PdfDocument({ title: 'Align' });
    pdf.text(558, 700, '$40.00', { align: 'right' });
    expect(pdf.build().toString('latin1')).toContain('527.42 700 Td ($40.00) Tj');
  });

  it('wraps at spaces within the width, keeps a long word whole, and never returns nothing', () => {
    const lines = wrapText('Spring Rec League registration for the under tens', 10, 120);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(textWidth(line, 10)).toBeLessThanOrEqual(120);
    expect(lines.join(' ')).toBe('Spring Rec League registration for the under tens');
    expect(wrapText('Supercalifragilisticexpialidocious', 10, 20)).toEqual([
      'Supercalifragilisticexpialidocious',
    ]);
    expect(wrapText('   ', 10, 100)).toEqual(['']);
  });

  it('is deterministic: the same calls give the same bytes', () => {
    const make = () => {
      const pdf = new PdfDocument({ title: 'Same' });
      pdf.text(54, 700, 'Paid', { font: 'bold' });
      pdf.text(558, 700, '$120.00', { align: 'right', grey: 0.4 });
      return pdf.build();
    };
    expect(make().equals(make())).toBe(true);
    expect(make().toString('latin1')).not.toMatch(/CreationDate|ModDate|\/ID/u);
  });
});
