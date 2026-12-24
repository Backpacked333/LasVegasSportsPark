/**
 * The copy of a person's data (`GET /v1/privacy-requests/{id}/data`, §4.14) as one page that opens
 * in any browser and prints: a title per kind of record and one table each. Everything in it was
 * written by people, so every value is escaped, and the page loads nothing from anywhere. Amounts are
 * stored in minor units beside their currency (`amountMinor`, `currency`) and written as money.
 */
import type { Schema } from '@sportspark/api-client';
import { formatDateTime } from '../../ui/time';
import { formatMoney } from './people';

type PersonalDataCopy = Schema<'PersonalDataCopy'>;

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escaped = (text: string) => text.replace(/[&<>"']/gu, (c) => ESCAPES[c] ?? c);

const INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/u;

/** "dateOfBirth" -> "Date of birth". */
export function columnWords(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_-]+/gu, ' ')
    .toLowerCase();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : words;
}

function valueWords(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'string') {
    return INSTANT.test(value) && !Number.isNaN(Date.parse(value)) ? formatDateTime(value) : value;
  }
  if (Array.isArray(value)) return value.map(valueWords).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([key, inner]) => [columnWords(key), valueWords(inner)] as const)
      .filter(([, words]) => words)
      .map(([key, words]) => `${key}: ${words}`)
      .join('; ');
  }
  return String(value);
}

/** `{amountMinor: 2500, currency: 'USD'}` -> `{amount: '$25.00'}`. */
function moneyInWords(row: Record<string, unknown>): Record<string, unknown> {
  const currency = row['currency'];
  if (typeof currency !== 'string') return row;
  return Object.fromEntries(
    Object.entries(row).flatMap(([key, value]) => {
      if (key === 'currency') return [];
      if (!key.endsWith('Minor')) return [[key, value]];
      const minor = Number(value);
      return [
        [
          key.slice(0, -'Minor'.length),
          value === null || Number.isNaN(minor) ? value : formatMoney(minor, currency),
        ],
      ];
    }),
  );
}

function table(stored: PersonalDataCopy['sections'][number]['rows']): string {
  const rows = stored.map(moneyInWords);
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((key) =>
    rows.some((row) => valueWords(row[key])),
  );
  const head = keys.map((key) => `<th scope="col">${escaped(columnWords(key))}</th>`).join('');
  const body = rows
    .map((row) => `<tr>${keys.map((k) => `<td>${escaped(valueWords(row[k]))}</td>`).join('')}</tr>`)
    .join('\n');
  return `<table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

export function copyAsPage(copy: PersonalDataCopy): string {
  const names = copy.people.map((p) => p.name).join(', ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Copy of your data</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; margin: 2rem auto; max-width: 70rem; padding: 0 1rem; color: #111; background: #fff; }
section { overflow-x: auto; }
table { border-collapse: collapse; margin-bottom: 1rem; }
th, td { border: 1px solid #999; padding: 0.25rem 0.5rem; text-align: left; vertical-align: top; }
</style>
</head>
<body>
<h1>Copy of your data</h1>
<p>${escaped(names || 'Your sign-in')}. Made ${escaped(formatDateTime(copy.producedAt))}.</p>
${
  copy.sections.length === 0
    ? '<p>Nothing is held.</p>'
    : copy.sections
        .map((s) => `<section>\n<h2>${escaped(s.title)}</h2>\n${table(s.rows)}\n</section>`)
        .join('\n')
}
</body>
</html>
`;
}
