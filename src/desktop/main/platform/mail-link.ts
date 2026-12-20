// A mailto link from an untrusted page (RFC 6068), cut down to what a mail app may safely take: some mail apps attach local
// files named by an `attach` field, so only the addresses and the to, cc, bcc, subject and body fields pass.
import { domainToASCII } from 'node:url';
import { isWellFormedText, MAX_VIEWER_LINK_CHARS } from '../../../shared/file-viewer-api';

const KEPT_FIELDS: ReadonlySet<string> = new Set(['to', 'cc', 'bcc', 'subject', 'body']);
const ADDRESS_FIELDS: ReadonlySet<string> = new Set(['to', 'cc', 'bcc']);

// RFC 5322 dot-atom text, and RFC 6532's non-ASCII but no control, format or space character; a quoted local part, a comment,
// a display name and a domain literal never pass
const ATOM = /^(?:[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]|(?![\p{C}\p{Z}])[^\0-\x9F])+$/u;
// an LDH label of the domain as IDNA writes it, so an internationalized domain passes as its A-labels
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

// The address with its domain in IDNA ASCII form, or undefined when it is not a plain addr-spec.
function address(text: string): string | undefined {
  const at = text.lastIndexOf('@');
  if (at <= 0 || at === text.length - 1) return undefined;
  const local = text.slice(0, at);
  const domain = domainToASCII(text.slice(at + 1));
  if (!local.split('.').every((atom) => ATOM.test(atom)) || !domain.split('.').every((label) => LABEL.test(label))) return undefined;
  return `${local}@${domain}`;
}

// A percent-decoded part, or undefined when an escape is broken; a well-formed input decodes to well-formed text.
function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

// CR and LF, and every other control or line separator a mail app could read as one
const withoutLineBreaks = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]/gu, '');
// percent-encodes UTF-8 bytes of all but RFC 3986 unreserved characters and !'()*, all of them RFC 6068 qchars
const encodeValue = (text: string): string => encodeURIComponent(text);
const encodeAddress = (address: string): string => encodeURIComponent(address).replace(/%40/g, '@');

// Comma-separated addresses, each decoded already; undefined when one does not parse.
function addresses(list: string): string[] | undefined {
  if (list === '') return [];
  const parsed = list.split(',').map((part) => address(part.trim()));
  return parsed.every((part) => part !== undefined) ? parsed : undefined;
}

/** The mailto href to show and open for `url`, undefined to refuse it: docs/invariants.md "Desktop host", file viewers, Links */
export function safeMailHref(url: unknown): string | undefined {
  if (typeof url !== 'string' || url.length > MAX_VIEWER_LINK_CHARS || !isWellFormedText(url) || !/^mailto:/i.test(url) || url.includes('#')) return undefined;
  const rest = url.slice('mailto:'.length);
  const query = rest.indexOf('?');
  const toPart = decoded(query < 0 ? rest : rest.slice(0, query));
  if (toPart === undefined) return undefined;
  const recipients = addresses(withoutLineBreaks(toPart));
  if (!recipients) return undefined;
  const fields: string[] = [];
  for (const field of query < 0 ? [] : rest.slice(query + 1).split('&')) {
    if (field === '') continue;
    const equals = field.indexOf('=');
    if (equals < 0) return undefined;
    const name = decoded(field.slice(0, equals))?.toLowerCase();
    const value = decoded(field.slice(equals + 1));
    if (name === undefined || value === undefined) return undefined;
    if (!KEPT_FIELDS.has(name)) continue;
    if (name === 'body') {
      fields.push(`body=${encodeValue(value)}`);
      continue;
    }
    const text = withoutLineBreaks(value);
    if (!ADDRESS_FIELDS.has(name)) {
      fields.push(`${name}=${encodeValue(text)}`);
      continue;
    }
    const listed = addresses(text);
    if (!listed) return undefined;
    fields.push(`${name}=${listed.map(encodeAddress).join(',')}`);
  }
  const href = `mailto:${recipients.map(encodeAddress).join(',')}${fields.length > 0 ? `?${fields.join('&')}` : ''}`;
  return href.length <= MAX_VIEWER_LINK_CHARS ? href : undefined;
}
