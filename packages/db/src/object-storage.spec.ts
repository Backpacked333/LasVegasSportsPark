import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ObjectStorage, signRequest } from './object-storage';

const EMPTY = createHash('sha256').update('').digest('hex');

describe('§5.8 off-site copies in object storage', () => {
  // The protocol's published example ("GET Object"); its key pair is public documentation.
  const example = {
    region: 'us-east-1',
    accessKeyId: ['AKIAIOSFODNN7', 'EXAMPLE'].join(''),
    secretAccessKey: ['wJalrXUtnFEMI/K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'),
    amzDate: '20130524T000000Z',
  };

  it('signs a request as the protocol documents it', () => {
    expect(
      signRequest({
        ...example,
        method: 'GET',
        path: '/test.txt',
        query: {},
        payloadHash: EMPTY,
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          range: 'bytes=0-9',
          'x-amz-content-sha256': EMPTY,
          'x-amz-date': example.amzDate,
        },
      }),
    ).toBe(
      `AWS4-HMAC-SHA256 Credential=${example.accessKeyId}/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`,
    );
  });

  describe('against a storage server', () => {
    const objects = new Map<string, Buffer>();
    let server: Server;
    let storage: ObjectStorage;
    let refuse = false;

    beforeAll(async () => {
      server = createServer((request, response) => {
        void (async () => {
          const url = new URL(request.url ?? '/', 'http://storage');
          const body: Buffer[] = [];
          for await (const chunk of request) body.push(chunk as Buffer);
          const content = Buffer.concat(body);
          const headers = request.headers as Record<string, string>;
          const expected = signRequest({
            ...example,
            amzDate: headers['x-amz-date'] ?? '',
            method: request.method ?? '',
            path: decodeURIComponent(url.pathname),
            query: Object.fromEntries(url.searchParams),
            payloadHash: createHash('sha256').update(content).digest('hex'),
            headers: {
              host: headers['host'] ?? '',
              'x-amz-content-sha256': headers['x-amz-content-sha256'] ?? '',
              'x-amz-date': headers['x-amz-date'] ?? '',
            },
          });
          if (refuse || headers['authorization'] !== expected) {
            response.writeHead(403);
            return response.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
          }
          const key = decodeURIComponent(url.pathname).replace(/^\/bucket\/?/, '');
          if (request.method === 'PUT') objects.set(key, content);
          else if (request.method === 'DELETE') objects.delete(key);
          else if (key === '') {
            // Two keys per page, so the reader must follow the continuation token.
            const names = [...objects.keys()]
              .filter((k) => k.startsWith(url.searchParams.get('prefix') ?? ''))
              .sort();
            const from = Number(url.searchParams.get('continuation-token') ?? 0);
            const page = names.slice(from, from + 2);
            const more = from + 2 < names.length;
            return response.end(
              `<ListBucketResult>${page
                .map(
                  (k) =>
                    `<Contents><Key>${k.replaceAll('&', '&amp;')}</Key><Size>${objects.get(k)?.length}</Size></Contents>`,
                )
                .join(
                  '',
                )}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}</ListBucketResult>`,
            );
          } else if (objects.has(key)) return response.end(objects.get(key));
          else {
            response.writeHead(404);
            return response.end('<Error><Code>NoSuchKey</Code></Error>');
          }
          return response.end();
        })();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      storage = new ObjectStorage({
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        bucket: 'bucket',
        prefix: 'park/daily',
        ...example,
      });
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));

    it('uploads, lists every page, downloads and removes under its prefix', async () => {
      const directory = mkdtempSync(path.join(os.tmpdir(), 'spk-s3-'));
      objects.set('other/file', Buffer.from('not ours'));
      for (const name of ['a.dump', 'b & (c).dump', 'd.dump', 'e.dump', 'f.dump']) {
        const file = path.join(directory, 'upload');
        writeFileSync(file, `content of ${name}`);
        const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
        await storage.upload(name, file, hash);
      }
      expect((await storage.list()).map((o) => o.name)).toEqual([
        'a.dump',
        'b & (c).dump',
        'd.dump',
        'e.dump',
        'f.dump',
      ]);
      const back = path.join(directory, 'download');
      await storage.download('b & (c).dump', back);
      expect(readFileSync(back, 'utf8')).toBe('content of b & (c).dump');
      await storage.remove('a.dump');
      expect((await storage.list()).map((o) => o.name)).not.toContain('a.dump');
      expect(objects.has('other/file')).toBe(true);
    });

    it('a refused request fails with the storage error code and no key', async () => {
      refuse = true;
      try {
        await expect(storage.list()).rejects.toThrow(
          /object storage answered 403 \(SignatureDoesNotMatch\) to GET/,
        );
      } finally {
        refuse = false;
      }
      await expect(storage.download('missing', '/tmp/never')).rejects.toThrow(/404 \(NoSuchKey\)/);
    });
  });

  it('§4.14: an unencrypted address on another host is refused', () => {
    expect(
      () =>
        new ObjectStorage({
          endpoint: 'http://storage.example.test',
          bucket: 'b',
          prefix: '',
          ...example,
        }),
    ).toThrow(/must be an https address/);
  });
});
