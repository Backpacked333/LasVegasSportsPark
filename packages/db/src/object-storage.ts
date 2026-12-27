import { createHash, createHmac } from 'node:crypto';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline } from 'node:stream/promises';

/**
 * The few calls a backup copy needs from private object storage (§5.8, §5.12 exit path), over the
 * S3 protocol that most storage providers offer, signed with AWS Signature Version 4 and nothing
 * but Node's own modules: no provider is chosen here and no vendor library is added (§5.2).
 */
export interface ObjectStorageSettings {
  /** `https://<host>[:port][/path]`; http is accepted for this machine only. */
  endpoint: string;
  region: string;
  bucket: string;
  /** Objects are written under `<prefix>/`. */
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface StoredObject {
  name: string;
  sizeBytes: number;
}

/** One request may carry at most this much (the protocol's limit for a single upload). */
const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;
const REQUEST_TIMEOUT_MS = 60_000;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string): Buffer =>
  createHmac('sha256', key).update(value).digest();

/** RFC 3986 encoding, as the signature requires (`/` kept when encoding a path). */
function encode(value: string, keepSlash = false): string {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return keepSlash ? encoded.replaceAll('%2F', '/') : encoded;
}

/** The Signature Version 4 `Authorization` header (exported for its published test vector). */
export function signRequest(input: {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** `YYYYMMDDTHHMMSSZ`, equal to the `x-amz-date` header. */
  amzDate: string;
}): string {
  const names = Object.keys(input.headers)
    .map((n) => n.toLowerCase())
    .sort();
  const lower = Object.fromEntries(
    Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v.trim()]),
  );
  const canonicalQuery = Object.keys(input.query)
    .sort()
    .map((k) => `${encode(k)}=${encode(input.query[k] ?? '')}`)
    .join('&');
  const canonical = [
    input.method,
    encode(input.path, true),
    canonicalQuery,
    ...names.map((n) => `${n}:${lower[n]}`),
    '',
    names.join(';'),
    input.payloadHash,
  ].join('\n');
  const day = input.amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(
    hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
}

/** The storage refused a request (`status`) or gave no answer (`status` null). */
export class ObjectStorageError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ObjectStorageError';
  }
}

export class ObjectStorage {
  private readonly endpoint: URL;

  constructor(
    private readonly settings: ObjectStorageSettings,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.endpoint = new URL(settings.endpoint);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(this.endpoint.hostname);
    if (this.endpoint.protocol !== 'https:' && !local) {
      throw new Error('BACKUP_S3_ENDPOINT must be an https address (§4.14 encrypted transport)');
    }
  }

  describe(): string {
    return `${this.settings.bucket}/${this.settings.prefix} at ${this.endpoint.host}`;
  }

  async upload(name: string, file: string, sha256Hex: string): Promise<void> {
    const { size } = statSync(file);
    if (size > MAX_UPLOAD_BYTES) {
      throw new Error(`${name} is larger than one upload may be (5 GiB)`);
    }
    await this.send('PUT', this.key(name), {}, sha256Hex, { file, size });
  }

  async download(name: string, file: string): Promise<void> {
    await this.send('GET', this.key(name), {}, sha256(''), undefined, async (response) =>
      pipeline(response, createWriteStream(file, { mode: 0o600 })),
    );
  }

  async remove(name: string): Promise<void> {
    await this.send('DELETE', this.key(name), {}, sha256(''));
  }

  /** Every object under the prefix, by name. */
  async list(): Promise<StoredObject[]> {
    const prefix = this.settings.prefix ? `${this.settings.prefix}/` : '';
    const out: StoredObject[] = [];
    let token: string | undefined;
    do {
      const xml = await this.send(
        'GET',
        '',
        {
          'list-type': '2',
          prefix,
          ...(token ? { 'continuation-token': token } : {}),
        },
        sha256(''),
      );
      for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = unescapeXml(/<Key>([\s\S]*?)<\/Key>/.exec(entry ?? '')?.[1] ?? '');
        const size = Number(/<Size>(\d+)<\/Size>/.exec(entry ?? '')?.[1] ?? 0);
        const name = key.slice(prefix.length);
        if (key.startsWith(prefix) && name && !name.includes('/'))
          out.push({ name, sizeBytes: size });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? unescapeXml(
            /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '',
          ) || undefined
        : undefined;
    } while (token);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  private key(name: string): string {
    return this.settings.prefix ? `${this.settings.prefix}/${name}` : name;
  }

  private send(
    method: string,
    key: string,
    query: Record<string, string>,
    payloadHash: string,
    body?: { file: string; size: number },
    receive?: (response: IncomingMessage) => Promise<void>,
  ): Promise<string> {
    const base = this.endpoint.pathname.replace(/\/+$/, '');
    const path = `${base}/${this.settings.bucket}${key ? `/${key}` : ''}`;
    const amzDate = this.now()
      .toISOString()
      .replace(/[-:]|\.\d{3}/g, '');
    const signed = {
      host: this.endpoint.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    const authorization = signRequest({
      method,
      path,
      query,
      headers: signed,
      payloadHash,
      region: this.settings.region,
      accessKeyId: this.settings.accessKeyId,
      secretAccessKey: this.settings.secretAccessKey,
      amzDate,
    });
    const search = Object.keys(query)
      .sort()
      .map((k) => `${encode(k)}=${encode(query[k] ?? '')}`)
      .join('&');
    const open = this.endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise<string>((resolve, reject) => {
      const request = open(
        {
          method,
          hostname: this.endpoint.hostname.replace(/^\[|\]$/g, ''),
          port: this.endpoint.port || undefined,
          path: `${encode(path, true)}${search ? `?${search}` : ''}`,
          headers: { ...signed, authorization, ...(body ? { 'content-length': body.size } : {}) },
        },
        (response) => {
          const ok = (response.statusCode ?? 500) < 300;
          const finish =
            ok && receive
              ? receive(response).then(() => '')
              : readAll(response, ok ? Infinity : 2000);
          finish.then((text) => {
            if (ok) resolve(text);
            else {
              const code = /<Code>([\s\S]*?)<\/Code>/.exec(text)?.[1] ?? 'no error code';
              reject(
                new ObjectStorageError(
                  `object storage answered ${response.statusCode} (${code}) to ${method}`,
                  response.statusCode ?? null,
                ),
              );
            }
          }, reject);
        },
      );
      request.setTimeout(REQUEST_TIMEOUT_MS, () =>
        request.destroy(new Error(`object storage did not answer ${method} in time`)),
      );
      request.on('error', (error) =>
        reject(new ObjectStorageError(error.message, null, { cause: error })),
      );
      if (body) createReadStream(body.file).on('error', reject).pipe(request);
      else request.end();
    });
  }
}

async function readAll(response: IncomingMessage, limit: number): Promise<string> {
  let text = '';
  for await (const chunk of response) if (text.length < limit) text += String(chunk);
  return text;
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}
