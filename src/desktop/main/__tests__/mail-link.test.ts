import { describe, expect, it } from 'vitest';
import { MAX_VIEWER_LINK_CHARS } from '../../../shared/file-viewer-api';
import { safeMailHref } from '../platform/mail-link';

const KEPT = new Set(['to', 'cc', 'bcc', 'subject', 'body']);

// the decoded fields of an href, by name
function fieldsOf(href: string): Array<[string, string]> {
  const query = href.indexOf('?');
  if (query < 0) return [];
  return href.slice(query + 1).split('&').map((field) => {
    const equals = field.indexOf('=');
    return [field.slice(0, equals), decodeURIComponent(field.slice(equals + 1))];
  });
}

// input, then the href it gives
const ACCEPTED: ReadonlyArray<readonly [string, string]> = [
  ['mailto:lettings@example.com', 'mailto:lettings@example.com'],
  ['mailto:a@example.com,b@example.com', 'mailto:a@example.com,b@example.com'],
  ['mailto:first.last+tag@sub.example.co.uk', 'mailto:first.last%2Btag@sub.example.co.uk'],
  ['mailto:a@example.com?to=c@example.com&cc=d@example.com&bcc=e@example.com&subject=Hi&body=Text', 'mailto:a@example.com?to=c@example.com&cc=d@example.com&bcc=e@example.com&subject=Hi&body=Text'],
  ['MAILTO:a@example.com?Subject=Hi&BODY=x&To=b@example.com', 'mailto:a@example.com?subject=Hi&body=x&to=b@example.com'],
  ['mailto:lettings@example.com?attach=C:%5Cx&x-unknown=1&subject=Lease', 'mailto:lettings@example.com?subject=Lease'],
  ['mailto:a@example.com?attach=1&Attach=2&ATTACH=3&attachment=4&%61ttach=5&x-unknown=6&from=f@x.test&reply-to=r@x.test&in-reply-to=%3Cid%3E&references=%3Cid%3E&=7&subject=s', 'mailto:a@example.com?subject=s'],
  ['mailto:a@example.com?subject=a%0D%0Ab&body=a%0D%0Ab', 'mailto:a@example.com?subject=ab&body=a%0D%0Ab'],
  ['mailto:a@example.com%0d%0a?to=b@example.com%0A&cc=c@example.com%0D&bcc=d@example.com\r\n&subject=x\ry\nz', 'mailto:a@example.com?to=b@example.com&cc=c@example.com&bcc=d@example.com&subject=xyz'],
  ['mailto:a@example.com?subject=Hi%0D%0ABcc:%20x@evil.test', 'mailto:a@example.com?subject=HiBcc%3A%20x%40evil.test'],
  ['mailto:a@example.com?subject=a%09b%00c%C2%85d%E2%80%A8e%E2%80%A9f&body=a%09b', 'mailto:a@example.com?subject=abcdef&body=a%09b'],
  ['mailto:a@example.com?subject=a%26attach%3Dx', 'mailto:a@example.com?subject=a%26attach%3Dx'],
  ['mailto:a@example.com?subject=%26 %3D %3F %25 + %CE%B5%CE%BB%CE%BB%CE%B7%CE%BD%CE%B9%CE%BA%CE%AC', 'mailto:a@example.com?subject=%26%20%3D%20%3F%20%25%20%2B%20%CE%B5%CE%BB%CE%BB%CE%B7%CE%BD%CE%B9%CE%BA%CE%AC'],
  ['mailto:a@example.com?body=line%201%0D%0Aline%202', 'mailto:a@example.com?body=line%201%0D%0Aline%202'],
  ['mailto:a@B%C3%BCcher.de', 'mailto:a@xn--bcher-kva.de'],
  ['mailto:%CE%B1@example.com', 'mailto:%CE%B1@example.com'],
  ['mailto:?subject=only', 'mailto:?subject=only'],
];

describe('safeMailHref', () => {
  it.each(ACCEPTED)('gives %j as %j', (input, output) => {
    expect(safeMailHref(input)).toBe(output);
  });

  it('returns its own result unchanged, which is what openMail checks', () => {
    for (const [, output] of ACCEPTED) expect(safeMailHref(output), output).toBe(output);
  });

  it('gives only the five fields, ASCII only, with no line break outside the body value', () => {
    for (const [input] of ACCEPTED) {
      const href = safeMailHref(input)!;
      expect(href, input).toMatch(/^[\x21-\x7e]*$/);
      for (const [name, value] of fieldsOf(href)) {
        expect(KEPT.has(name), `${input} ${name}`).toBe(true);
        if (name !== 'body') expect(value, input).not.toMatch(/[\r\n]/);
      }
      const outsideBody = href.replace(/([?&])body=[^&]*/g, '$1');
      expect(outsideBody, input).not.toMatch(/%0[da]/i);
    }
  });

  it('keeps a delimiter decoded inside a value in that one field', () => {
    const href = safeMailHref('mailto:a@example.com?subject=a%26attach%3Dx&body=b')!;
    expect(fieldsOf(href)).toEqual([['subject', 'a&attach=x'], ['body', 'b']]);
  });

  it('reads + as a plus, never a space', () => {
    expect(fieldsOf(safeMailHref('mailto:a@example.com?subject=1+1')!)).toEqual([['subject', '1+1']]);
  });

  it('takes an internationalized domain as its IDNA A-labels, and refuses one IDNA refuses', () => {
    expect(safeMailHref('mailto:x@xn--bcher-kva.de')).toBe('mailto:x@xn--bcher-kva.de');
    expect(safeMailHref('mailto:x@b%C3%BCcher.de?cc=y@%C3%BC.example')).toBe('mailto:x@xn--bcher-kva.de?cc=y@xn--tda.example');
    expect(safeMailHref('mailto:x@a%E2%80%AEb.example')).toBeUndefined();
  });

  it.each([
    ['not an address', 'mailto:not-an-address'],
    ['an empty domain', 'mailto:a@'],
    ['an empty local part', 'mailto:@example.com'],
    ['two at signs', 'mailto:a@b@example.com'],
    ['a space in the local part', 'mailto:a%20b@example.com'],
    ['a display name', 'mailto:Name%20%3Ca@example.com%3E'],
    ['a quoted local part', 'mailto:%22a%20b%22@example.com'],
    ['a domain literal', 'mailto:a@[127.0.0.1]'],
    ['a double dot', 'mailto:a..b@example.com'],
    ['a label starting with a hyphen', 'mailto:a@-example.com'],
    ['an underscore in the domain', 'mailto:a@a_b.example.com'],
    ['a bidi override in the local part', 'mailto:a%E2%80%AEb@example.com'],
    ['one bad entry in a list', 'mailto:a@example.com,bad'],
    ['an empty entry in a list', 'mailto:a@example.com,,b@example.com'],
    ['a bad to', 'mailto:a@example.com?to=bad'],
    ['a bad cc', 'mailto:a@example.com?cc=bad'],
    ['a bad bcc', 'mailto:a@example.com?bcc=bad'],
    ['a broken percent escape', 'mailto:a@example.com?subject=%E0%A4%A'],
    ['a field with no equals sign', 'mailto:a@example.com?subject'],
    ['a fragment', 'mailto:a@example.com#x'],
    ['a fragment after the fields', 'mailto:a@example.com?subject=a#b'],
    ['a lone surrogate in the subject', 'mailto:a@example.com?subject=\uD800'],
    ['a lone surrogate in the body', 'mailto:a@example.com?body=x\uDC00'],
    ['a lone surrogate in an address', 'mailto:a\uD800@example.com'],
    ['an encoded surrogate', 'mailto:a@example.com?subject=%ED%A0%80'],
  ])('refuses %s', (_name, url) => {
    expect(safeMailHref(url)).toBeUndefined();
  });

  it.each<unknown>(['https://example.com/', 'javascript:alert(1)', 'file:///etc/passwd', 'mail:a@example.com', ' mailto:a@example.com', 3, null, { href: 'mailto:a@example.com' }])('refuses %j, which is no mailto URL string', (url) => {
    expect(safeMailHref(url)).toBeUndefined();
  });

  it('refuses an input past the bound, and an input whose encoded result would pass it', () => {
    const fits = `mailto:a@example.com?body=${'x'.repeat(MAX_VIEWER_LINK_CHARS - 'mailto:a@example.com?body='.length)}`;
    expect(safeMailHref(fits)).toBe(fits);
    expect(safeMailHref(`${fits}x`)).toBeUndefined();
    expect(safeMailHref(`mailto:a@example.com?body=${' '.repeat(MAX_VIEWER_LINK_CHARS / 2)}`)).toBeUndefined();
  });
});
