import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORS_METHODS } from '../kernel';
import { DOMAIN_MODULES } from '../modules';
import { applicationRouteFacts, emitOpenApiDocument } from '../openapi-document';
import { createTestApp, type TestApp } from '../testing';

type Layer = { route?: { path: string; methods: Record<string, boolean> } };
type Json = Record<string, unknown>;

/** Served routes that are not part of the client API, with the reason. */
const UNPUBLISHED: Record<string, string> = {
  'GET /health': 'Liveness probe; documented as well, but parity does not depend on it.',
};

/**
 * Served routes the contracts do not document yet, each naming the work item that documents it.
 * An entry that has become documented fails the test, so the list only shrinks.
 */
const KNOWN_UNDOCUMENTED: Record<string, string> = {};

/** Commands that are consequential-free reads or provider callbacks: never Idempotency-Key. */
const HEADER_FREE = [
  // Read-only: reads a roster invitation with its token in the body, never in the address (§4.14).
  'POST /booking-roster-invitations/{id}/open',
  // Sent by an app that may have nobody signed in: one log line and a count, no record (§5.11).
  'POST /client-reports',
  'POST /discounts/evaluate',
  // Read-only: counts the recipients an audience resolves to (communications composer).
  'POST /notification-audience-counts',
  'POST /passes/scan',
  // Read-only: a family found by name at the desk opens what a scan of their pass would (S 2a).
  'POST /arrival-lookups',
  'POST /releases/collector-checks',
  // A mail app posts to it with nothing but the link (RFC 8058); repeating it changes nothing.
  'POST /unsubscribe',
  'POST /webhooks/payments/{provider}',
  'POST /webhooks/messaging/{provider}',
  'POST /webhooks/access-control/{provider}',
];

const document = emitOpenApiDocument('0.1.0') as unknown as {
  paths: Record<string, Json>;
  components: Json;
};

function operations(): Array<{ key: string; operation: Json }> {
  const out: Array<{ key: string; operation: Json }> = [];
  for (const [route, item] of Object.entries(document.paths)) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const operation = item[method] as Json | undefined;
      if (operation) out.push({ key: `${method.toUpperCase()} ${route}`, operation });
    }
  }
  return out;
}

function hasHeader(operation: Json, name: string): boolean {
  return ((operation['parameters'] as Json[] | undefined) ?? []).some(
    (p) => p['in'] === 'header' && String(p['name']).toLowerCase() === name.toLowerCase(),
  );
}

describe('OpenAPI parity with the served routes (K-02, §4.8, §4.9)', () => {
  let app: TestApp;
  const served = new Set<string>();

  beforeAll(async () => {
    app = await createTestApp({ imports: DOMAIN_MODULES, principalResolver: 'module' });
    const express = app.app.getHttpAdapter().getInstance() as {
      router?: { stack: Layer[] };
      _router?: { stack: Layer[] };
    };
    for (const layer of (express.router ?? express._router)?.stack ?? []) {
      if (!layer.route) continue;
      for (const method of Object.keys(layer.route.methods)) {
        if (method === '_all') continue;
        const route = layer.route.path.replace(/^\/v1(?=\/)/, '').replace(/:(\w+)/g, '{$1}');
        served.add(`${method.toUpperCase()} ${route}`);
      }
    }
  });
  afterAll(async () => {
    await app.close();
  });

  it('route facts name exactly the routes the application serves', () => {
    expect(served.size).toBeGreaterThan(100);
    const facts = new Set(applicationRouteFacts().map((f) => `${f.method} ${f.path}`));
    expect([...served].filter((k) => !facts.has(k)).sort()).toEqual([]);
    expect([...facts].filter((k) => !served.has(k)).sort()).toEqual([]);
  });

  it('§4.8: every served route is documented and every documented operation is served', () => {
    const documented = new Set(operations().map((o) => o.key));
    const undocumented = [...served]
      .filter((k) => !documented.has(k) && !(k in UNPUBLISHED) && !(k in KNOWN_UNDOCUMENTED))
      .sort();
    expect(undocumented).toEqual([]);
    expect([...documented].filter((k) => !served.has(k)).sort()).toEqual([]);
    // The exemption lists only name served routes, and a known gap that is now documented is
    // removed from the list.
    expect(Object.keys(UNPUBLISHED).filter((k) => !served.has(k))).toEqual([]);
    expect(Object.keys(KNOWN_UNDOCUMENTED).filter((k) => documented.has(k))).toEqual([]);
  });

  it('§4.9: every @Idempotent route declares Idempotency-Key and no other route does', () => {
    const idempotent = new Set(
      applicationRouteFacts()
        .filter((f) => f.idempotent)
        .map((f) => `${f.method} ${f.path}`),
    );
    const withHeader = operations()
      .filter((o) => hasHeader(o.operation, 'Idempotency-Key'))
      .map((o) => o.key);
    expect(withHeader.filter((k) => !idempotent.has(k)).sort()).toEqual([]);
    expect([...idempotent].filter((k) => !withHeader.includes(k)).sort()).toEqual([]);
    for (const key of HEADER_FREE.filter((k) => served.has(k))) {
      expect(idempotent.has(key), key).toBe(false);
    }
    // Every consequential command (a write that is not a read-only POST or a webhook) is idempotent.
    const writes = [...served].filter((k) => /^(POST|PUT|PATCH|DELETE) /.test(k));
    // Two writes happen before a principal exists, so no idempotency key can be scoped to one:
    // the development token mint, and account registration, which is its own retry guard
    // (`(issuer, subject)` is unique; identity `self-registration.spec.ts` proves a repeat and a
    // race answer the same account).
    // So do sign-in, renewal and sign-out in a browser, which store nothing here (ADR-010;
    // identity `web-session.spec.ts` proves a code and a refresh token count once).
    const BEFORE_A_PRINCIPAL = [
      'POST /dev/tokens',
      'POST /accounts/register',
      'POST /web-session',
      'POST /web-session/renew',
      'DELETE /web-session',
    ];
    const notIdempotent = writes.filter(
      (k) => !idempotent.has(k) && !HEADER_FREE.includes(k) && !BEFORE_A_PRINCIPAL.includes(k),
    );
    expect(notIdempotent.sort()).toEqual([]);
  });

  it('SPK-AT-027: a browser app on its own origin may use the method of every operation', () => {
    const allowed: readonly string[] = CORS_METHODS;
    const used = new Set(operations().map(({ key }) => key.slice(0, key.indexOf(' '))));
    expect([...used].filter((method) => !allowed.includes(method))).toEqual([]);
  });

  it('public routes declare no security and every other route keeps the bearer requirement', () => {
    const publicRoutes = new Set(
      applicationRouteFacts()
        .filter((f) => f.isPublic)
        .map((f) => `${f.method} ${f.path}`),
    );
    for (const { key, operation } of operations()) {
      if (publicRoutes.has(key)) expect(operation['security'], key).toEqual([]);
      else expect(operation['security'], key).toBeUndefined();
    }
  });

  it('SPK-AT-027: every operation accepts X-Sportspark-Client and answers 426 unless any build may call it', () => {
    const anyVersion = new Set(
      applicationRouteFacts()
        .filter((f) => f.anyClientVersion)
        .map((f) => `${f.method} ${f.path}`),
    );
    expect(anyVersion.has('GET /health')).toBe(true);
    const parameters = document.components['parameters'] as Json;
    expect(parameters['ClientInfo']).toMatchObject({ name: 'X-Sportspark-Client', in: 'header' });
    for (const { key, operation } of operations()) {
      const params = (operation['parameters'] as Json[] | undefined) ?? [];
      expect(
        params.some((p) => p['$ref'] === '#/components/parameters/ClientInfo'),
        key,
      ).toBe(true);
      const responses = operation['responses'] as Json;
      expect('426' in responses, key).toBe(!anyVersion.has(key));
    }
  });

  it('the committed docs/api/openapi.json equals a fresh emission (run pnpm build && pnpm openapi)', () => {
    const committed = readFileSync(
      path.resolve(__dirname, '..', '..', '..', '..', 'docs', 'api', 'openapi.json'),
      'utf8',
    );
    expect(committed === `${JSON.stringify(document, null, 2)}\n`, 'openapi.json is stale').toBe(
      true,
    );
  });
});
