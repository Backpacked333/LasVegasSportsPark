/**
 * Money documents as PDFs (SPK-PAY-019, **Proposed** amendment PA-17; capability
 * `money_documents`, DEC-118; redesign handoff M 4b "Download PDF" and M 4a "Tax summary").
 *
 * Pure: a document is rendered from a model of recorded facts (amounts in minor units, instants,
 * descriptions) and nothing else. No database, no clock, no network. The service builds the model
 * (`MoneyDocumentsService`); the layout here decides only where the facts go.
 *
 * What a document carries, and what it never carries:
 * - the facility's name when the organization has one facility, the payment reference, dates in
 *   the facility's time zone, what was paid for as recorded (order lines or the fee's description),
 *   amounts, refunds with their state, and for a saved card its network and last four digits;
 * - no person's name, address, email, phone or date of birth beyond what a recorded description
 *   itself says, no provider reference, no account id, and no card number (none exists, §4.14).
 */
import { currencyMinorDigits } from '@sportspark/contracts';
import { PAGE_HEIGHT, PAGE_WIDTH, PdfDocument, wrapText } from './pdf-writer';

export interface DocumentMoney {
  amountMinor: number;
  currency: string;
}

export interface ReceiptDocumentModel {
  /** The facility's name, or null when the organization has several (none is then named). */
  issuerName: string | null;
  /** The payment's id: what staff ask for. */
  reference: string;
  paidAt: string;
  timeZone: string;
  currency: string;
  amountMinor: number;
  /** "Visa ending 4242" for a saved card; null when the payment recorded no display facts. */
  method: string | null;
  lines: Array<{ description: string; amountMinor: number }>;
  refunds: Array<{ at: string; amountMinor: number; status: string }>;
  /** When the document was made (the service's clock), stated on it. */
  generatedAt: string;
}

export interface YearSummaryDocumentModel {
  issuerName: string | null;
  year: number;
  timeZone: string;
  payments: Array<{ at: string; description: string; reference: string } & DocumentMoney>;
  refunds: Array<{ at: string; description: string } & DocumentMoney>;
  generatedAt: string;
}

const MARGIN = 54;
const RIGHT = PAGE_WIDTH - MARGIN;
const BOTTOM = 72;

/**
 * "$1,234.50" for USD; "1,000 JPY", "1.500 KWD", "12.50 CAD" for any other currency. The number of
 * decimals is the currency's minor-unit exponent (SPK-PAY-001; contracts' `currencyMinorDigits`,
 * the one the platform's `formatMoney` and the clients use), so 1000 JPY minor units print as
 * 1,000 JPY and 1500 KWD minor units as 1.500 KWD. Integer arithmetic only.
 */
export function documentMoney(amountMinor: number, currency: string): string {
  const digits = currencyMinorDigits(currency);
  const unit = 10 ** digits;
  const negative = amountMinor < 0;
  const abs = Math.abs(amountMinor);
  const whole = Math.floor(abs / unit)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/gu, ',');
  const text = digits > 0 ? `${whole}.${String(abs % unit).padStart(digits, '0')}` : whole;
  const shown = currency === 'USD' ? `$${text}` : `${text} ${currency}`;
  return negative ? `-${shown}` : shown;
}

/** "Nov 14, 2026" on the clock of the zone given. */
export function documentDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

/** The year of an instant on the clock of the zone given. */
export function localYearOf(iso: string, timeZone: string): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone }).format(new Date(iso)),
  );
}

const REFUND_WORDS: Record<string, string> = {
  succeeded: 'Refunded',
  processing: 'Refund being processed',
  requested: 'Refund requested',
  approved: 'Refund approved',
  failed: 'Refund failed',
  unknown: 'Refund being confirmed',
  canceled: 'Refund canceled',
  rejected: 'Refund declined',
};

/** A refund in words: only a refund that succeeded is ever called "Refunded". */
export function refundWord(status: string): string {
  return REFUND_WORDS[status] ?? 'Refund recorded';
}

/** Rows written down the page, starting a new page when the current one is full. */
class Flow {
  y = PAGE_HEIGHT - MARGIN;

  constructor(readonly pdf: PdfDocument) {}

  space(points: number): void {
    this.y -= points;
  }

  /** Makes room for a block of the height given, on a new page when needed. */
  need(height: number): void {
    if (this.y - height >= BOTTOM) return;
    this.pdf.addPage();
    this.y = PAGE_HEIGHT - MARGIN;
  }

  heading(text: string, size = 20): void {
    this.need(size + 8);
    this.y -= size;
    this.pdf.text(MARGIN, this.y, text, { font: 'bold', size });
    this.y -= 8;
  }

  line(text: string, options: { size?: number; grey?: number; bold?: boolean } = {}): void {
    const size = options.size ?? 10;
    for (const part of wrapText(text, size, RIGHT - MARGIN, options.bold ? 'bold' : 'regular')) {
      this.need(size + 4);
      this.y -= size + 4;
      this.pdf.text(MARGIN, this.y, part, {
        size,
        grey: options.grey,
        font: options.bold ? 'bold' : 'regular',
      });
    }
  }

  /** A description on the left (wrapped) with an amount on the right of its first line. */
  row(left: string, right: string, options: { bold?: boolean; detail?: string } = {}): void {
    const size = 10;
    const font = options.bold ? 'bold' : 'regular';
    const parts = wrapText(left, size, RIGHT - MARGIN - 110, font);
    this.need(parts.length * (size + 4) + (options.detail ? size + 2 : 0) + 6);
    parts.forEach((part, index) => {
      this.y -= size + 4;
      this.pdf.text(MARGIN, this.y, part, { size, font });
      if (index === 0) this.pdf.text(RIGHT, this.y, right, { size, font, align: 'right' });
    });
    if (options.detail) {
      this.y -= size + 2;
      this.pdf.text(MARGIN, this.y, options.detail, { size: 8.5, grey: 0.4 });
    }
    this.y -= 6;
  }

  rule(): void {
    this.need(8);
    this.y -= 4;
    this.pdf.rule(MARGIN, RIGHT, this.y);
    this.y -= 4;
  }
}

/** The receipt of one payment that went through. */
export function renderReceiptPdf(model: ReceiptDocumentModel): Buffer {
  const pdf = new PdfDocument({ title: `Receipt ${model.reference}` });
  const flow = new Flow(pdf);
  if (model.issuerName) flow.line(model.issuerName, { size: 11, bold: true });
  flow.heading('Receipt');
  flow.line(`Paid ${documentDate(model.paidAt, model.timeZone)}`);
  flow.line(`Reference ${model.reference}`, { grey: 0.4 });
  if (model.method) flow.line(`Paid with ${model.method}`, { grey: 0.4 });
  flow.space(10);
  flow.rule();
  for (const line of model.lines) {
    flow.row(line.description, documentMoney(line.amountMinor, model.currency));
  }
  flow.rule();
  flow.row('Paid', documentMoney(model.amountMinor, model.currency), { bold: true });
  if (model.refunds.length > 0) {
    flow.space(8);
    flow.line('Refunds of this payment', { bold: true });
    for (const refund of model.refunds) {
      flow.row(
        `${refundWord(refund.status)} · ${documentDate(refund.at, model.timeZone)}`,
        documentMoney(
          refund.status === 'succeeded' ? -refund.amountMinor : refund.amountMinor,
          model.currency,
        ),
      );
    }
    const refunded = model.refunds
      .filter((r) => r.status === 'succeeded')
      .reduce((sum, r) => sum + r.amountMinor, 0);
    flow.rule();
    flow.row('Paid, less refunds', documentMoney(model.amountMinor - refunded, model.currency), {
      bold: true,
    });
  }
  flow.space(16);
  flow.line(
    `Made ${documentDate(model.generatedAt, model.timeZone)} from the recorded payment. Dates use the ${model.timeZone} time zone.`,
    { size: 8.5, grey: 0.4 },
  );
  return pdf.build();
}

/** The payments and refunds of one calendar year on the facility's clock, with their totals. */
export function renderYearSummaryPdf(model: YearSummaryDocumentModel): Buffer {
  const pdf = new PdfDocument({ title: `Payment summary ${model.year}` });
  const flow = new Flow(pdf);
  if (model.issuerName) flow.line(model.issuerName, { size: 11, bold: true });
  flow.heading(`Payment summary ${model.year}`);
  // A year still running is stated as far as the day the document was made.
  const through =
    localYearOf(model.generatedAt, model.timeZone) === model.year
      ? documentDate(model.generatedAt, model.timeZone)
      : `Dec 31, ${model.year}`;
  flow.line(
    `Payments received from Jan 1, ${model.year} to ${through}. Dates use the ${model.timeZone} time zone.`,
    { grey: 0.4 },
  );
  flow.space(10);

  const currencies = [
    ...new Set([...model.payments, ...model.refunds].map((entry) => entry.currency)),
  ].sort();
  if (currencies.length === 0) {
    flow.rule();
    flow.line('No payments were received in this year.');
  }
  for (const currency of currencies) {
    const payments = model.payments.filter((p) => p.currency === currency);
    const refunds = model.refunds.filter((r) => r.currency === currency);
    flow.rule();
    flow.line(currencies.length > 1 ? `Payments (${currency})` : 'Payments', { bold: true });
    for (const payment of payments) {
      flow.row(
        `${documentDate(payment.at, model.timeZone)} · ${payment.description}`,
        documentMoney(payment.amountMinor, currency),
        { detail: `Reference ${payment.reference}` },
      );
    }
    if (payments.length === 0) flow.line('None.', { grey: 0.4 });
    if (refunds.length > 0) {
      flow.space(4);
      flow.line('Refunds', { bold: true });
      for (const refund of refunds) {
        flow.row(
          `${documentDate(refund.at, model.timeZone)} · ${refund.description}`,
          documentMoney(-refund.amountMinor, currency),
        );
      }
    }
    const paid = payments.reduce((sum, p) => sum + p.amountMinor, 0);
    const refunded = refunds.reduce((sum, r) => sum + r.amountMinor, 0);
    flow.rule();
    flow.row('Paid', documentMoney(paid, currency), { bold: true });
    flow.row('Refunded', documentMoney(-refunded, currency), { bold: true });
    flow.row('Paid, less refunds', documentMoney(paid - refunded, currency), { bold: true });
    flow.space(8);
  }
  flow.space(8);
  flow.line(
    `Made ${documentDate(model.generatedAt, model.timeZone)} from the recorded payments. This is a record of payments, not tax advice; what can be claimed depends on your own circumstances.`,
    { size: 8.5, grey: 0.4 },
  );
  return pdf.build();
}
