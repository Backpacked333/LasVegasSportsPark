import { describe, expect, it } from 'vitest';
import {
  documentDate,
  documentMoney,
  localYearOf,
  refundWord,
  renderReceiptPdf,
  renderYearSummaryPdf,
  type ReceiptDocumentModel,
  type YearSummaryDocumentModel,
} from './money-documents';
import { pdfShownText as shownText, pdfXrefOffsets as xrefOffsets } from '../testing/pdf-text';

const ZONE = 'America/Los_Angeles';

const receipt: ReceiptDocumentModel = {
  issuerName: 'Demo Sports Park',
  reference: '0193a7c0-0000-7000-8000-000000000001',
  paidAt: '2026-11-14T18:30:00.000Z',
  timeZone: ZONE,
  currency: 'USD',
  amountMinor: 12_000,
  method: 'Visa ending 4242',
  lines: [
    { description: 'Spring Rec League · registration', amountMinor: 11_000 },
    { description: 'Jersey (youth M)', amountMinor: 1_000 },
  ],
  refunds: [],
  generatedAt: '2026-12-01T20:00:00.000Z',
};

describe('SPK-PAY-019 money documents are rendered from recorded facts alone', () => {
  it('formats money from minor units and dates on the facility clock', () => {
    expect(documentMoney(12_000, 'USD')).toBe('$120.00');
    expect(documentMoney(123_456_705, 'USD')).toBe('$1,234,567.05');
    expect(documentMoney(-4_000, 'USD')).toBe('-$40.00');
    expect(documentMoney(0, 'USD')).toBe('$0.00');
    expect(documentMoney(1_250, 'CAD')).toBe('12.50 CAD');
    // 06:30 UTC on 1 January is still 31 December in Los Angeles.
    expect(documentDate('2027-01-01T06:30:00.000Z', ZONE)).toBe('Dec 31, 2026');
    expect(localYearOf('2027-01-01T06:30:00.000Z', ZONE)).toBe(2026);
    expect(localYearOf('2027-01-01T08:00:00.000Z', ZONE)).toBe(2027);
  });

  it('SPK-PAY-001: amounts print with the minor-unit exponent of their currency (JPY none, KWD three)', () => {
    expect(documentMoney(1_000, 'JPY')).toBe('1,000 JPY');
    expect(documentMoney(1_234_567, 'JPY')).toBe('1,234,567 JPY');
    expect(documentMoney(-500, 'JPY')).toBe('-500 JPY');
    expect(documentMoney(0, 'JPY')).toBe('0 JPY');
    expect(documentMoney(1_500, 'KWD')).toBe('1.500 KWD');
    expect(documentMoney(1_234_005, 'KWD')).toBe('1,234.005 KWD');
    expect(documentMoney(-7, 'KWD')).toBe('-0.007 KWD');
    // Two-decimal currencies are unchanged.
    expect(documentMoney(1_250, 'EUR')).toBe('12.50 EUR');
    const yen = renderReceiptPdf({
      ...receipt,
      currency: 'JPY',
      amountMinor: 3_000,
      lines: [{ description: 'Court hire', amountMinor: 3_000 }],
    });
    expect(shownText(yen)).toContain('3,000 JPY');
    expect(shownText(yen)).not.toContain('30.00 JPY');
  });

  it('a receipt states the payment as recorded: what, when, how much, and the card by network and last four', () => {
    const pdf = renderReceiptPdf(receipt);
    const shown = shownText(pdf);
    expect(shown).toEqual([
      'Demo Sports Park',
      'Receipt',
      'Paid Nov 14, 2026',
      'Reference 0193a7c0-0000-7000-8000-000000000001',
      'Paid with Visa ending 4242',
      'Spring Rec League · registration',
      '$110.00',
      'Jersey (youth M)',
      '$10.00',
      'Paid',
      '$120.00',
      expect.stringMatching(/^Made Dec 1, 2026 from the recorded payment\./u),
    ]);
    expect(xrefOffsets(pdf)).toHaveLength(7);
    expect(pdf.toString('latin1')).toContain(
      '/Title (Receipt 0193a7c0-0000-7000-8000-000000000001)',
    );
  });

  it('a receipt with no facility name and no recorded method names neither', () => {
    const shown = shownText(renderReceiptPdf({ ...receipt, issuerName: null, method: null }));
    expect(shown[0]).toBe('Receipt');
    expect(shown.some((line) => line.startsWith('Paid with'))).toBe(false);
  });

  it('a receipt says "Refunded" only for a refund that went through, and subtracts only those', () => {
    const shown = shownText(
      renderReceiptPdf({
        ...receipt,
        refunds: [
          { at: '2026-11-20T18:00:00.000Z', amountMinor: 1_000, status: 'succeeded' },
          { at: '2026-11-21T18:00:00.000Z', amountMinor: 2_000, status: 'processing' },
          { at: '2026-11-22T18:00:00.000Z', amountMinor: 3_000, status: 'unknown' },
          { at: '2026-11-23T18:00:00.000Z', amountMinor: 500, status: 'failed' },
        ],
      }),
    );
    const at = (label: string) => shown[shown.indexOf(label) + 1];
    expect(at('Refunded · Nov 20, 2026')).toBe('-$10.00');
    expect(at('Refund being processed · Nov 21, 2026')).toBe('$20.00');
    expect(at('Refund being confirmed · Nov 22, 2026')).toBe('$30.00');
    expect(at('Refund failed · Nov 23, 2026')).toBe('$5.00');
    expect(at('Paid, less refunds')).toBe('$110.00');
    expect(refundWord('succeeded')).toBe('Refunded');
    expect(refundWord('something_new')).toBe('Refund recorded');
  });

  const summary: YearSummaryDocumentModel = {
    issuerName: 'Demo Sports Park',
    year: 2026,
    timeZone: ZONE,
    payments: [
      {
        at: '2026-03-02T17:00:00.000Z',
        description: 'Spring Rec League · registration',
        reference: 'pay-1',
        amountMinor: 12_000,
        currency: 'USD',
      },
      {
        at: '2026-06-10T17:00:00.000Z',
        description: 'Summer camp week 2',
        reference: 'pay-2',
        amountMinor: 24_050,
        currency: 'USD',
      },
    ],
    refunds: [
      {
        at: '2026-06-20T17:00:00.000Z',
        description: 'Summer camp week 2',
        amountMinor: 4_050,
        currency: 'USD',
      },
    ],
    generatedAt: '2026-12-01T20:00:00.000Z',
  };

  it('a year summary lists each payment and refund of the year and adds them up', () => {
    const shown = shownText(renderYearSummaryPdf(summary));
    const at = (label: string) => shown[shown.indexOf(label) + 1];
    expect(shown).toContain('Payment summary 2026');
    // Made on Dec 1 of the year it covers: stated as far as that day, not as a finished year.
    expect(shown).toContain(
      'Payments received from Jan 1, 2026 to Dec 1, 2026. Dates use the America/Los_Angeles time zone.',
    );
    const later = shownText(
      renderYearSummaryPdf({ ...summary, generatedAt: '2027-02-01T20:00:00.000Z' }),
    );
    expect(later).toContain(
      'Payments received from Jan 1, 2026 to Dec 31, 2026. Dates use the America/Los_Angeles time zone.',
    );
    expect(at('Mar 2, 2026 · Spring Rec League · registration')).toBe('$120.00');
    expect(shown).toContain('Reference pay-1');
    expect(at('Jun 10, 2026 · Summer camp week 2')).toBe('$240.50');
    expect(at('Jun 20, 2026 · Summer camp week 2')).toBe('-$40.50');
    expect(at('Paid')).toBe('$360.50');
    expect(at('Refunded')).toBe('-$40.50');
    expect(at('Paid, less refunds')).toBe('$320.00');
    expect(shown.join(' ')).toContain('This is a record of payments, not tax advice');
  });

  it('a year with no payments says so, and currencies are never added together', () => {
    const empty = shownText(renderYearSummaryPdf({ ...summary, payments: [], refunds: [] }));
    expect(empty).toContain('No payments were received in this year.');
    expect(empty).not.toContain('Paid');

    const mixed = shownText(
      renderYearSummaryPdf({
        ...summary,
        refunds: [],
        payments: [
          ...summary.payments,
          {
            at: '2026-07-01T17:00:00.000Z',
            description: 'Tournament entry',
            reference: 'pay-3',
            amountMinor: 5_000,
            currency: 'CAD',
          },
        ],
      }),
    );
    expect(mixed).toContain('Payments (CAD)');
    expect(mixed).toContain('Payments (USD)');
    expect(mixed.filter((line) => line === 'Paid')).toHaveLength(2);
    expect(mixed).toContain('50.00 CAD');
    expect(mixed).toContain('$360.50');
  });

  it('a long year runs onto further pages with nothing lost and every offset still exact', () => {
    const payments = Array.from({ length: 120 }, (_, index) => ({
      at: `2026-${String((index % 12) + 1).padStart(2, '0')}-10T17:00:00.000Z`,
      description: `Drop-in session ${index + 1}`,
      reference: `pay-${index + 1}`,
      amountMinor: 1_500,
      currency: 'USD',
    }));
    const pdf = renderYearSummaryPdf({ ...summary, payments, refunds: [] });
    const text = pdf.toString('latin1');
    const pages = Number(/\/Count (\d+)/u.exec(text)?.[1]);
    expect(pages).toBeGreaterThan(2);
    const offsets = xrefOffsets(pdf);
    expect(offsets).toHaveLength(5 + pages * 2);
    offsets.forEach((offset, index) => {
      expect(text.startsWith(`${index + 1} 0 obj\n`, offset)).toBe(true);
    });
    const shown = shownText(pdf);
    for (let index = 1; index <= 120; index += 1) expect(shown).toContain(`Reference pay-${index}`);
    expect(shown[shown.indexOf('Paid') + 1]).toBe('$1,800.00');
    // Nothing is written below the bottom margin or above the top of the page.
    for (const match of text.matchAll(/ (-?[\d.]+) Td /gu)) {
      const y = Number(match[1]);
      expect(y).toBeGreaterThanOrEqual(72);
      expect(y).toBeLessThanOrEqual(792);
    }
  });

  it('is deterministic, and carries only what its model carries', () => {
    expect(renderReceiptPdf(receipt).equals(renderReceiptPdf(receipt))).toBe(true);
    expect(renderYearSummaryPdf(summary).equals(renderYearSummaryPdf(summary))).toBe(true);
    // The model has no field for a person, a provider reference or a card number, and the
    // renderer adds no text of its own beyond labels: every digit run comes from the model.
    const shown = shownText(renderReceiptPdf(receipt))
      .filter((line) => line !== `Reference ${receipt.reference}`)
      .join('\n');
    expect(shown).not.toMatch(/\b\d{12,19}\b/u);
    expect(shown).not.toMatch(/pm_|pi_|seti_|cus_/u);
  });
});
