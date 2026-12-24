export const VERSION = '1.0.0';
export const USER_AGENT = `clavem-js/${VERSION}`;

/** Every request gives up after this long. */
export const TIMEOUT_MS = 10_000;
/** A 503 is retried once when its Retry-After asks for at most this many seconds. */
export const MAX_RETRY_AFTER_SECONDS = 10;

/**
 * What one request came to. An `answer` is a JSON object the server sent with any status below 500, a 429 included
 * (its body can matter: a trial's `trial_limit`). `no_answer` is everything that is no verdict on the license: no
 * network, a timeout, a redirect, a 5xx (after the one retry of a 503), or a body that is not a JSON object, such as a
 * captive portal's page. `retryAfter` is the Retry-After header in seconds when there was one.
 */
export type ApiResult =
  | { kind: 'answer'; status: number; body: any; retryAfter: number | null }
  | { kind: 'no_answer'; retryAfter: number | null };

export interface ApiConfig {
  fetch: typeof fetch;
  /** Without a trailing slash. */
  apiBase: string;
  /** Set as the User-Agent header only when given: a browser refuses the header. */
  userAgent?: string;
  /** Milliseconds since the epoch, for a Retry-After given as a date. */
  now: () => number;
}

/** Retry-After in seconds, from either form the header may take: delay-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number.isFinite(Number(v)) ? Number(v) : null;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - nowMs) / 1000));
}

function timeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(TIMEOUT_MS) : undefined;
}

/** Lets an unread body go, so its connection can be used again. */
function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

export class Api {
  private closed = false;
  /** The wake-up functions of the retry waits in progress. */
  private readonly waits = new Set<() => void>();

  constructor(private readonly config: ApiConfig) {}

  /** Ends every retry wait at once (its request then comes to no answer), waits no more and sends nothing new. */
  close(): void {
    this.closed = true;
    for (const wake of [...this.waits]) wake();
  }

  /**
   * The wait before a 503's one retry. Somebody awaits the request it belongs to, so it keeps a Node process alive
   * until it is over, like the request itself (only background timers are unref'd); `close()` ends it early.
   */
  private wait(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wake = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.waits.delete(wake);
        resolve();
      };
      timer = setTimeout(wake, ms);
      this.waits.add(wake);
    });
  }

  /**
   * POSTs `body` as JSON to `path` (such as `/v1/licenses/validate`) and sorts out what came back. Nothing goes out
   * once the client is closed, not even the first request of an operation that was under way when `close()` came.
   */
  async post(path: string, body: Record<string, unknown>): Promise<ApiResult> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.config.userAgent) headers['User-Agent'] = this.config.userAgent;
    const url = this.config.apiBase + path;
    const payload = JSON.stringify(body);
    // Called as a plain function: a browser's fetch throws when `this` is anything but the window.
    const send = this.config.fetch;

    for (let attempt = 0; ; attempt++) {
      if (this.closed) return { kind: 'no_answer', retryAfter: null };
      let response: Response;
      try {
        // Never follows a redirect: the license key goes to the API's own address and to no other. The API has none.
        response = await send(url, { method: 'POST', headers, body: payload, redirect: 'manual', signal: timeoutSignal() });
      } catch {
        return { kind: 'no_answer', retryAfter: null };
      }
      // A browser shows a redirect it did not follow as status 0, every other runtime as the 3xx it is.
      if (response.status < 200 || (response.status >= 300 && response.status < 400)) {
        discard(response);
        return { kind: 'no_answer', retryAfter: null };
      }
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'), this.config.now());
      if (response.status === 503 && attempt === 0 && retryAfter !== null && retryAfter <= MAX_RETRY_AFTER_SECONDS && !this.closed) {
        discard(response);
        await this.wait(retryAfter * 1000);
        if (this.closed) return { kind: 'no_answer', retryAfter };
        continue;
      }
      if (response.status >= 500) {
        discard(response);
        return { kind: 'no_answer', retryAfter };
      }
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        return { kind: 'no_answer', retryAfter };
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'no_answer', retryAfter };
      return { kind: 'answer', status: response.status, body: parsed, retryAfter };
    }
  }
}
