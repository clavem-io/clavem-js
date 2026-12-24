import type { Answer } from './load-fixtures';

/** An answer of the License API, a body that is not JSON (a captive portal's page), or no network at all. */
export type Reply = Answer | { status: number; text: string; headers?: Record<string, string> } | 'no_network';

export interface RecordedRequest {
  url: string;
  path: string;
  body: Record<string, any>;
  headers: Record<string, string>;
  signal: AbortSignal | null;
}

/**
 * A `fetch` stand-in for the License API. It answers per path from the replies it was given (in turn, the last one
 * repeating), records every request, can answer "no network" for everything, and can hold every answer back for a
 * while on the (possibly fake) timers.
 */
export class FakeServer {
  readonly requests: RecordedRequest[] = [];
  /** When false, every request fails like a missing network. */
  network = true;
  /** Milliseconds every answer waits before it is given. */
  delayMs = 0;
  private readonly replies = new Map<string, Reply[]>();
  private waiters: { count: number; resolve: () => void }[] = [];

  /** The replies for a path, such as `/v1/licenses/validate`, given in turn; the last one repeats. */
  on(path: string, ...replies: Reply[]): this {
    this.replies.set(path, [...replies]);
    return this;
  }

  /** The paths of the requests so far, in order. */
  get paths(): string[] {
    return this.requests.map((r) => r.path);
  }

  /** The requests to one path. */
  to(path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.path === path);
  }

  /** Resolves once at least `count` requests have arrived. */
  waitForRequests(count: number): Promise<void> {
    if (this.requests.length >= count) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ count, resolve }));
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    this.requests.push({ url: url.href, path: url.pathname, body, headers, signal: init?.signal ?? null });
    const ready = this.waiters.filter((w) => this.requests.length >= w.count);
    this.waiters = this.waiters.filter((w) => this.requests.length < w.count);
    for (const w of ready) w.resolve();

    const queue = this.replies.get(url.pathname);
    const reply: Reply | undefined = !this.network ? 'no_network' : queue && queue.length > 1 ? queue.shift() : queue?.[0];
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (init?.signal?.aborted) throw init.signal.reason;
    if (reply === undefined) throw new Error(`fake server: no reply for ${url.pathname}`);
    if (reply === 'no_network') throw new TypeError('fetch failed');
    if ('text' in reply) return new Response(reply.text, { status: reply.status, headers: { 'content-type': 'text/html', ...reply.headers } });
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...reply.headers },
    });
  }) as typeof fetch;
}
