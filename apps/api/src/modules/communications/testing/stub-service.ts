import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request the stub received, as it arrived. */
export interface StubRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

/** What the stub does with the next request. */
export type StubAnswer =
  | { status: number; body?: unknown; headers?: Record<string, string>; raw?: string }
  /** Take the request and never answer (the caller's own time limit has to end the call). */
  | 'hang'
  /** Take the request and break the connection without an answer. */
  | 'drop';

/**
 * A messaging service on 127.0.0.1 for the adapter tests (§5.2): the adapters speak real HTTP to
 * it, and nothing in the tests can reach the real services. Answers are given in the order they
 * were scripted; when none is left, `fallback` answers.
 */
export class StubService {
  readonly requests: StubRequest[] = [];
  private readonly script: StubAnswer[] = [];
  private readonly held = new Set<ServerResponse>();
  private constructor(
    private readonly server: Server,
    readonly url: string,
    private readonly fallback: (request: StubRequest) => StubAnswer,
  ) {}

  static async start(fallback: (request: StubRequest) => StubAnswer): Promise<StubService> {
    let stub: StubService | null = null;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        stub?.answer(
          {
            method: req.method ?? '',
            path: req.url ?? '',
            headers: req.headers,
            body: text === '' ? null : JSON.parse(text),
          },
          res,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    stub = new StubService(server, `http://127.0.0.1:${port}`, fallback);
    return stub;
  }

  /** The next answers, in order. */
  next(...answers: StubAnswer[]): void {
    this.script.push(...answers);
  }

  reset(): void {
    this.requests.length = 0;
    this.script.length = 0;
  }

  async stop(): Promise<void> {
    for (const res of this.held) res.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private answer(request: StubRequest, res: ServerResponse): void {
    this.requests.push(request);
    const answer = this.script.shift() ?? this.fallback(request);
    if (answer === 'hang') {
      this.held.add(res);
      return;
    }
    if (answer === 'drop') {
      res.destroy();
      return;
    }
    res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
    res.end(answer.raw ?? (answer.body === undefined ? '' : JSON.stringify(answer.body)));
  }
}
