/**
 * One HTTPS call to a messaging service (§5.2, §4.11), with the platform's own `fetch` and no
 * vendor SDK. The three endings are kept apart because they mean different things to a message
 * (SPK-COMMS-004, §4.12):
 * - `answered`: the service gave an HTTP status, whatever it says;
 * - `not_sent`: the request never left (no such host, connection refused, no connection in time,
 *   a certificate that does not check out), so trying again cannot produce a second message;
 * - `no_answer`: the request may have arrived and its outcome is not known (time ran out, the
 *   connection broke, the answer could not be read).
 */
export type HttpAnswer =
  | { kind: 'answered'; status: number; retryAfterSeconds: number | null; body: unknown }
  | { kind: 'not_sent'; error: string }
  | { kind: 'no_answer'; error: string };

/** Longest answer read, so a misbehaving host cannot fill the worker's memory. */
const MAX_ANSWER_BYTES = 1024 * 1024;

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

export async function postJson(
  url: string,
  options: { headers: Record<string, string>; body: unknown; signal: AbortSignal },
): Promise<HttpAnswer> {
  if (options.signal.aborted) return { kind: 'not_sent', error: 'no time left for the call' };
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...options.headers,
      },
      body: JSON.stringify(options.body),
      signal: options.signal,
      // A redirect would send the key and the message to a host nobody configured.
      redirect: 'manual',
    });
  } catch (error) {
    const code = codeOf(error);
    if (options.signal.aborted) {
      return { kind: 'no_answer', error: 'the service did not answer in time' };
    }
    return code !== null && BEFORE_SENDING.has(code)
      ? { kind: 'not_sent', error: `the service could not be reached (${code})` }
      : { kind: 'no_answer', error: `the connection broke (${code ?? 'network error'})` };
  }
  let text: string;
  try {
    text = await readLimited(response);
  } catch (error) {
    return {
      kind: 'no_answer',
      error: options.signal.aborted
        ? 'the service did not finish its answer in time'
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
  return {
    kind: 'answered',
    status: response.status,
    retryAfterSeconds: retryAfter(response.headers.get('retry-after')),
    body,
  };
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

/** Only the seconds form: the date form would need the caller's clock and no service here uses it. */
function retryAfter(value: string | null): number | null {
  if (value === null || !/^\d{1,7}$/.test(value.trim())) return null;
  return Number(value.trim());
}

function codeOf(error: unknown): string | null {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; depth += 1) {
    const code = (e as Error & { code?: unknown }).code;
    if (typeof code === 'string') return code;
    e = e.cause;
  }
  return null;
}

/**
 * Text from a provider that is safe to store and show to staff: one line, bounded, and without an
 * email address or push token (contact points are never copied onto delivery attempts, §4.14).
 */
export function providerText(value: unknown, max = 300): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
  return (text ?? '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/Expo(?:nent)?PushToken\[[^\]]*\]/g, '[device]')
    .replace(/[^\s<>"'`(),;:]+@[^\s<>"'`(),;:]+/g, '[address]')
    .trim()
    .slice(0, max);
}
