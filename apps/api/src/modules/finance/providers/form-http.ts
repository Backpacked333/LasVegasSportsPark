/**
 * One HTTPS exchange with a payment processor (§5.2, §4.11), with the platform's own `fetch` and no
 * vendor SDK: form-encoded requests, JSON answers. The endings are kept apart because they mean
 * different things to money (SPK-PAY-007):
 * - `answered`: the processor gave an HTTP status, whatever it says;
 * - `not_sent`: the request never left (no such host, connection refused, a certificate that does
 *   not check out), so nothing was charged;
 * - `no_answer`: the request may have arrived and what became of it is not known.
 *
 * Nothing here logs: a request carries a key and an answer may carry the address of a payer's page.
 */
export type FormAnswer =
  | { kind: 'answered'; status: number; headers: Headers; body: unknown }
  | { kind: 'not_sent'; error: string }
  | { kind: 'no_answer'; error: string };

export type FormValue =
  string | number | boolean | null | undefined | FormValue[] | { [key: string]: FormValue };

/** Longest answer read, so a misbehaving host cannot fill the process's memory. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/** Failures before the request was written (Node and undici error codes). */
const BEFORE_SENDING = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** `{ a: { b: [1, 2] } }` as `a[b][0]=1&a[b][1]=2`; null and undefined are left out. */
export function encodeForm(fields: Record<string, FormValue>): string {
  const out = new URLSearchParams();
  const add = (key: string, value: FormValue): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) value.forEach((item, i) => add(`${key}[${i}]`, item));
    else if (typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) add(`${key}[${name}]`, item);
    } else out.append(key, String(value));
  };
  for (const [name, value] of Object.entries(fields)) add(name, value);
  return out.toString();
}

export async function exchangeForm(
  method: 'GET' | 'POST',
  url: string,
  options: {
    headers: Record<string, string>;
    fields: Record<string, FormValue>;
    signal: AbortSignal;
  },
): Promise<FormAnswer> {
  if (options.signal.aborted) return { kind: 'not_sent', error: 'no time left for the call' };
  const encoded = encodeForm(options.fields);
  let response: Response;
  try {
    response = await fetch(method === 'GET' && encoded !== '' ? `${url}?${encoded}` : url, {
      method,
      headers: {
        accept: 'application/json',
        ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...options.headers,
      },
      ...(method === 'POST' ? { body: encoded } : {}),
      signal: options.signal,
      // A redirect would send the key to a host nobody configured.
      redirect: 'manual',
    });
  } catch (error) {
    const code = codeOf(error);
    if (options.signal.aborted) {
      return { kind: 'no_answer', error: 'the processor did not answer in time' };
    }
    return code !== null && BEFORE_SENDING.has(code)
      ? { kind: 'not_sent', error: `the processor could not be reached (${code})` }
      : { kind: 'no_answer', error: `the connection broke (${code ?? 'network error'})` };
  }
  let text: string;
  try {
    text = await readLimited(response);
  } catch (error) {
    return {
      kind: 'no_answer',
      error: options.signal.aborted
        ? 'the processor did not finish its answer in time'
        : `the answer could not be read (${codeOf(error) ?? 'network error'})`,
    };
  }
  // A proxy's HTML error page is no JSON: the status still says what happened.
  let body: unknown = null;
  try {
    if (text !== '') body = JSON.parse(text);
  } catch {
    // body stays null
  }
  return { kind: 'answered', status: response.status, headers: response.headers, body };
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const bytes = chunk as Uint8Array;
    size += bytes.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new Error('answer too large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function codeOf(error: unknown): string | null {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; depth += 1) {
    const code = (e as Error & { code?: unknown }).code;
    if (typeof code === 'string') return code;
    e = e.cause;
  }
  return null;
}
