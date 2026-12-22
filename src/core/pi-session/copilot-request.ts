import { log } from '../logger';
import type { CopilotBillingDeps } from './copilot-billing-deps';

// The characters a header value may carry; fetch's check of any other quotes the whole value, token included, in its error.
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;
// The editor identity pi's Copilot client sends GitHub (pi-ai auth/oauth/github-copilot.js:10-15).
const COPILOT_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent': 'GitHubCopilotChat/0.35.0',
  'Editor-Version': 'vscode/1.107.0',
  'Editor-Plugin-Version': 'copilot-chat/0.35.0',
  'Copilot-Integration-Id': 'vscode-chat',
};

export function headerSafeToken(token: string): boolean {
  return HEADER_SAFE_TOKEN.test(token);
}

export interface CopilotRequest {
  readonly url: string;
  /** A `headerSafeToken`. */
  readonly token: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  /** The log lines' tag, and what a request without an answer means there. */
  readonly tag: string;
  readonly unanswered: string;
}

/** The JSON object GitHub answers for `token`, or undefined when it gave none: a failed request, an HTTP error, a body past `maxBytes` or no JSON object. */
export async function copilotJson(request: CopilotRequest, deps: Pick<CopilotBillingDeps, 'fetch'>): Promise<Record<string, unknown> | undefined> {
  const { url, tag, unanswered, maxBytes } = request;
  try {
    const response = await deps.fetch(url, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${request.token}`, ...COPILOT_HEADERS, ...request.headers },
      signal: request.signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      log('[%s] %s answered HTTP %d, so %s', tag, url, response.status, unanswered);
      return undefined;
    }
    const text = await boundedText(response, maxBytes);
    // A JSON parse error quotes the body, which holds the account's details, so it is never logged.
    const body: unknown = text === undefined ? undefined : parseJson(text);
    if (typeof body !== 'object' || body === null) {
      log('[%s] %s answered no JSON object of at most %d bytes, so %s', tag, url, maxBytes, unanswered);
      return undefined;
    }
    return body as Record<string, unknown>;
  } catch (err) {
    // A message may quote a header value, the token among them.
    const code = typeof err === 'object' && err !== null && 'code' in err ? ` ${String((err as { code: unknown }).code)}` : '';
    log('[%s] %s failed (%s%s), so %s', tag, url, err instanceof Error ? err.name : typeof err, code, unanswered);
    return undefined;
  }
}

/** The body's text, or undefined past `maxBytes`, declared or read. */
async function boundedText(response: Response, maxBytes: number): Promise<string | undefined> {
  if (response.body === null) return '';
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
