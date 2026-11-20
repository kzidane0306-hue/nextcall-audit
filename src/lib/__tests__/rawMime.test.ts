import { describe, expect, it } from 'vitest';

import { decodeQuotedPrintable, htmlToText, parseRawEmail } from '@/lib/rawMime';

describe('parseRawEmail', () => {
  it('parses a simple plain-text email', () => {
    const raw = [
      'From: Owner <owner@acme.com>',
      'To: audit@getnextcall.com',
      'Subject: Re: your audit',
      'Date: Thu, 20 Nov 2026 10:00:00 +0000',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Hi, we are interested. Please call us.',
    ].join('\r\n');

    const parsed = parseRawEmail(raw);
    expect(parsed.from).toBe('Owner <owner@acme.com>');
    expect(parsed.to).toBe('audit@getnextcall.com');
    expect(parsed.subject).toBe('Re: your audit');
    expect(parsed.body).toContain('interested');
    expect(parsed.date).toContain('Nov 2026');
  });

  it('decodes a quoted-printable body', () => {
    const raw = [
      'From: a@b.com',
      'Subject: =?UTF-8?B?UmU6IGF1ZGl0?=',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hello=2C we like this=2E Soft=',
      'ware break here.',
    ].join('\r\n');

    const parsed = parseRawEmail(raw);
    expect(parsed.subject).toBe('Re: audit');
    expect(parsed.body).toContain('Hello, we like this.');
    expect(parsed.body).toContain('Software break here.');
  });

  it('decodes a base64 body', () => {
    const body = Buffer.from('Sounds great, when can we talk?', 'utf8').toString('base64');
    const raw = [
      'From: a@b.com',
      'Subject: Re: audit',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      body,
    ].join('\r\n');

    expect(parseRawEmail(raw).body).toContain('Sounds great');
  });

  it('picks the text/plain part out of a multipart/alternative email', () => {
    const raw = [
      'From: owner@acme.com',
      'To: audit@getnextcall.com',
      'Subject: Re: audit',
      'Content-Type: multipart/alternative; boundary="BOUND-1"',
      '',
      '--BOUND-1',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Plain version of the reply.',
      '--BOUND-1',
      'Content-Type: text/html; charset=UTF-8',
      '',
      '<html><body><p>HTML <b>version</b></p></body></html>',
      '--BOUND-1--',
    ].join('\r\n');

    const parsed = parseRawEmail(raw);
    expect(parsed.body).toContain('Plain version');
    expect(parsed.body).not.toContain('<b>');
  });

  it('falls back to stripped HTML when only HTML exists', () => {
    const raw = [
      'From: a@b.com',
      'Subject: Re: audit',
      'Content-Type: text/html; charset=UTF-8',
      '',
      '<div>Hello <b>there</b>&nbsp;friend</div>',
    ].join('\r\n');

    const parsed = parseRawEmail(raw);
    expect(parsed.body).toContain('Hello');
    expect(parsed.body).toContain('there');
    expect(parsed.body).not.toContain('<div>');
  });
});

describe('decodeQuotedPrintable / htmlToText', () => {
  it('decodes =XX hex escapes and soft breaks', () => {
    expect(decodeQuotedPrintable('caf=C3=A9 Soft=\r\nware break')).toBe('café Software break');
  });

  it('strips tags and common entities', () => {
    expect(htmlToText('<p>a &amp; b</p><br><span>c</span>')).toBe('a & b\n\n c');
  });
});
