/**
 * Reading back the PDFs the money documents writer makes (SPK-PAY-019), for tests: the writer
 * never compresses, so the text of a page is in the file as written.
 */

/** The text a reader shows, in order: every string written to a page, unescaped. */
export function pdfShownText(pdf: Buffer): string[] {
  const text = pdf.toString('latin1');
  return [...text.matchAll(/\((?<body>(?:\\.|[^\\)])*)\) Tj/gu)].map((match) =>
    (match.groups?.['body'] ?? '')
      .replace(/\\(\d{3})/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
      .replace(/\\(.)/gu, '$1'),
  );
}

/** The byte offsets the cross-reference table gives, by object number (index 0 is object 1). */
export function pdfXrefOffsets(pdf: Buffer): number[] {
  const text = pdf.toString('latin1');
  const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/u.exec(text)?.[1]);
  return [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gmu)].map((m) => Number(m[1]));
}
