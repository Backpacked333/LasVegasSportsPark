import { describe, expect, it } from 'vitest';
import { emailContent, fromHeader } from './email-content';

const facts = {
  title: 'Practice moved',
  body: 'Practice is on Field 2 today.\n\nBring water & shin guards <please>.\nSee you there.',
  senderName: 'Desert Sky Fields',
  replyTo: 'desk@fields.example.test',
  link: 'https://app.fields.example.test/v1/open?to=waitlist&id=1',
  category: 'operational' as const,
  unsubscribeUrl: null,
  postalAddress: null,
};

describe('email content (SPK-COMMS-001, SPK-COMMS-007)', () => {
  it('SPK-COMMS-001: the text and HTML parts say the same: subject, notice, sender, reply and link', () => {
    const { subject, text, html } = emailContent(facts);
    expect(subject).toBe('Practice moved');
    for (const part of [text, html]) {
      expect(part).toContain('Practice moved');
      expect(part).toContain('Practice is on Field 2 today.');
      expect(part).toContain('Desert Sky Fields');
      expect(part).toContain('Reply to this email');
      expect(part).not.toMatch(/Stop these emails|because you turned it on/);
    }
    expect(text).toContain(
      'Open it in the app: https://app.fields.example.test/v1/open?to=waitlist&id=1',
    );
    expect(html).toContain('href="https://app.fields.example.test/v1/open?to=waitlist&amp;id=1"');
    expect(html).toContain('lang="en"');
  });

  it('SPK-STAFF-002: a notice about somebody’s own work opens the staff site', () => {
    const { text, html } = emailContent({
      ...facts,
      link: null,
      staffLink: 'https://staff.fields.example.test/workspace',
    });
    expect(text).toContain(
      'Open it on the staff site: https://staff.fields.example.test/workspace',
    );
    expect(html).toContain('href="https://staff.fields.example.test/workspace"');
    expect(text).not.toContain('in the app');
  });

  it('text from people is shown as text, never as HTML, and paragraphs are kept', () => {
    const { subject, text, html } = emailContent({
      ...facts,
      title: 'Hello\r\nBcc: everyone@example.test',
    });
    // One line: nothing in a title can add a mail header.
    expect(subject).toBe('Hello Bcc: everyone@example.test');
    expect(html).toContain('Bring water &amp; shin guards &lt;please&gt;.<br>See you there.');
    expect(text).toContain('Bring water & shin guards <please>.');
    expect(html).not.toMatch(/<img|<script|http:\/\//);
  });

  it('SPK-COMMS-007: promotional email says why it came, how to stop it and where the sender is', () => {
    const { text, html } = emailContent({
      ...facts,
      category: 'promotional',
      unsubscribeUrl: 'https://app.fields.example.test/v1/unsubscribe?t=x.y',
      postalAddress: '1 Field Road\nLas Vegas, NV 89101',
    });
    for (const part of [text, html]) {
      expect(part).toContain('https://app.fields.example.test/v1/unsubscribe?t=x.y');
      expect(part).toContain('1 Field Road Las Vegas, NV 89101');
      expect(part).toContain('because you turned it on');
    }
  });

  it('leaves out what there is not: no reply address, no link', () => {
    const { text, html } = emailContent({ ...facts, replyTo: null, link: null });
    for (const part of [text, html]) expect(part).not.toMatch(/Reply to this email|Open it/);
    expect(html).not.toContain('<a ');
  });

  it('SPK-IAM-004: a paragraph that is one web address is a link that shows it; words never become one', () => {
    const address = 'https://links.example.test/link/?to=invitation&id=1#token=abc';
    const { html } = emailContent({
      ...facts,
      link: null,
      body: `Open this link:\n\n${address}\n\nOr see https://elsewhere.example.test for more.`,
    });
    const shown = address.replace('&', '&amp;');
    expect(html).toContain(`<a href="${shown}" style="word-break:break-all;">${shown}</a>`);
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it('the sender name cannot change the sending address', () => {
    expect(fromHeader('Desert Sky Fields', 'notices@fields.example.test')).toBe(
      'Desert Sky Fields <notices@fields.example.test>',
    );
    expect(fromHeader('Evil" <x@y.example.test>,\r\nBcc: z', 'notices@fields.example.test')).toBe(
      'Evil x y.example.test Bcc z <notices@fields.example.test>',
    );
    expect(fromHeader('  ', 'notices@fields.example.test')).toBe('notices@fields.example.test');
  });
});
