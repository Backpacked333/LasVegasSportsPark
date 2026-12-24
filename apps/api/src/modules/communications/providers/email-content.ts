import type { ChannelSendRequest } from '../ports';

/**
 * How a notice reads as an email (SPK-COMMS-001, SPK-COMMS-007): a subject, a plain-text part and
 * a simple HTML part that say the same thing, who it is from, how to answer, and one link that
 * works from any mail app. Promotional mail also says why it came, how to stop it and where the
 * sender is; essential notices carry none of that, because they cannot be unsubscribed from.
 * No images, no tracking and no outside resources.
 */
export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

type EmailFacts = Pick<
  ChannelSendRequest,
  | 'title'
  | 'body'
  | 'senderName'
  | 'replyTo'
  | 'link'
  | 'staffLink'
  | 'category'
  | 'unsubscribeUrl'
  | 'postalAddress'
>;

export function emailContent(facts: EmailFacts): EmailContent {
  const subject = oneLine(facts.title).slice(0, 200);
  const link = facts.staffLink
    ? { label: 'Open it on the staff site', url: facts.staffLink }
    : facts.link
      ? { label: 'Open it in the app', url: facts.link }
      : null;
  const paragraphs = facts.body
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const sender = oneLine(facts.senderName);
  const footer = [`Sent by ${sender}.`];
  if (facts.replyTo) footer.push('Questions? Reply to this email and we will help.');
  const promotional = facts.category === 'promotional';
  const why = `You get news from ${sender} because you turned it on.`;

  const text = [
    subject,
    '',
    ...paragraphs.flatMap((p) => [p, '']),
    ...(link ? [`${link.label}: ${link.url}`, ''] : []),
    '--',
    ...footer,
    ...(promotional
      ? [
          why,
          ...(facts.unsubscribeUrl ? [`Stop these emails: ${facts.unsubscribeUrl}`] : []),
          ...(facts.postalAddress ? [oneLine(facts.postalAddress)] : []),
        ]
      : []),
    '',
  ].join('\n');

  const p = 'margin:0 0 16px;font-size:16px;line-height:24px;';
  const small = 'margin:0 0 8px;font-size:13px;line-height:20px;';
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    // The person's own light or dark setting decides the colours; none are forced here.
    '<meta name="color-scheme" content="light dark">',
    '<meta name="supported-color-schemes" content="light dark">',
    `<title>${escapeHtml(subject)}</title>`,
    '</head>',
    '<body style="margin:0;padding:24px 16px;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;">',
    '<div style="max-width:560px;margin:0 auto;">',
    `<p style="${small}">${escapeHtml(sender)}</p>`,
    `<h1 style="margin:0 0 16px;font-size:22px;line-height:28px;">${escapeHtml(subject)}</h1>`,
    ...paragraphs.map((t) => `<p style="${p}">${paragraphHtml(t)}</p>`),
    ...(link ? [`<p style="${p}"><a href="${escapeHtml(link.url)}">${link.label}</a></p>`] : []),
    '<hr style="border:0;border-top:1px solid #8a8a8a;margin:24px 0 16px;">',
    `<p style="${small}">${escapeHtml(footer.join(' '))}</p>`,
    ...(promotional
      ? [
          `<p style="${small}">${escapeHtml(why)}${
            facts.unsubscribeUrl
              ? ` <a href="${escapeHtml(facts.unsubscribeUrl)}">Stop these emails</a>`
              : ''
          }</p>`,
          ...(facts.postalAddress
            ? [`<p style="${small}">${escapeHtml(oneLine(facts.postalAddress))}</p>`]
            : []),
        ]
      : []),
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  return { subject, text, html };
}

/** A paragraph that is one https address (an invitation's link) is a link that shows the address. */
function paragraphHtml(text: string): string {
  const html = escapeHtml(text);
  return /^https:\/\/\S+$/.test(text)
    ? `<a href="${html}" style="word-break:break-all;">${html}</a>`
    : html.replace(/\n/g, '<br>');
}

/** `Desert Sky Fields <notices@example.org>`: the name without characters an address header reads. */
export function fromHeader(senderName: string, address: string): string {
  const name = oneLine(senderName)
    .replace(/["\\<>@(),:;[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return name === '' ? address : `${name} <${address}>`;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function oneLine(value: string): string {
  return value
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
