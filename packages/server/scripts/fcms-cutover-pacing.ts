/**
 * Pacing and retry for the FCMS cutover runner (`fcms-cutover-import.ts`).
 *
 * Why (2026-12-12 Demo import, `.unslop-build/cutover/13-d1-overload-cause.md`): each 2,000-row chunk was one
 * D1 batch of 4 to 8 s. The runner sent the next chunk 75 to 130 ms after the last one returned. D1 then
 * answered "overloaded" (7429) for 5 to 9 s, to every tenant, and other plants saw 500s. The runner stopped on
 * the first error, so manual restarts were the only pause. The mechanism is plausible but not proven, so the
 * runner is defensive on both sides:
 *
 * - Before every write step it waits max(--min-gap-ms, 3 x the last step's duration). Any 10 s window then
 *   holds at most one short batch.
 * - A transient failure resends the SAME step (same clientRequestId) after 15, 30, 60 and 120 s plus jitter,
 *   or 3 x the failed attempt's duration when that is longer, 5 attempts in all. A step that landed before its answer was lost comes back `replayed` and writes nothing.
 * - A refusal (any 4xx, a validation error, the runner's own checks) is never resent.
 *
 * Error text is cut at "params:" before it is logged or rethrown: a failed drizzle query puts its bound
 * parameters in the 500 message, and for the session lookup that is the owner's raw session token.
 */

export const DEFAULT_MIN_GAP_MS = 10_000;
/** The upper bound for --min-gap-ms (10 minutes): a larger value is a typo. */
export const MAX_MIN_GAP_MS = 600_000;
/** The wait before a step is at least this many times the last step's duration. */
export const GAP_FACTOR = 3;
/** Waits before attempts 2, 3, 4 and 5 of one step. */
export const RETRY_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** Up to this share of a retry delay is added at random, so two runners never resend in step. */
export const JITTER_FRACTION = 0.2;

export type PacerDeps = {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
  log: (line: string) => void;
};

/** A step that failed for good. Its message is already redacted; it carries no cause, so nothing prints the raw error. */
export class StepStoppedError extends Error {
  constructor(
    message: string,
    readonly kind: "refused" | "exhausted",
  ) {
    super(message);
    this.name = "StepStoppedError";
  }
}

const TRANSIENT_TRPC_CODES = new Set(["INTERNAL_SERVER_ERROR", "BAD_GATEWAY", "SERVICE_UNAVAILABLE", "GATEWAY_TIMEOUT"]);
const TRANSIENT_TEXT =
  /failed to get session|overloaded|\b7429\b|failed query|fetch failed|econnreset|etimedout|econnrefused|epipe|socket hang up|socket connection was closed|connection reset|network ?error|timed? ?out|timeout/i;
const NETWORK_CODES = /^(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ConnectionRefused|ConnectionClosed|UND_ERR_[A-Z_]+)$/;

type ErrorLike = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  cause?: unknown;
  httpStatus?: unknown;
  data?: { code?: unknown; httpStatus?: unknown } | null;
  meta?: { response?: { status?: unknown } | null } | null;
};

/**
 * The client deadline for one request. Prod sits behind Cloudflare, which answers 524 after about 100 s, so
 * this only bites where nothing is in front of the origin (a local rehearsal, a tunnel) and a connection
 * stalls. It is well above the longest batch: a shorter deadline would resend a write that is still running.
 */
export const REQUEST_TIMEOUT_MS = 180_000;

/**
 * fetch for the tRPC link. An error answer that is not JSON (a Cloudflare 502 page, a WAF 403), or that says it
 * is JSON but does not parse, would reach the runner as a bare "JSON Parse error" with no status. This turns it
 * into an error that carries the status, so a 5xx answer is resent and a 4xx answer is not. A valid tRPC error
 * answer passes through unchanged. A request with no answer after `timeoutMs` is aborted with a
 * TimeoutError, which is transient; a caller's own abort signal still works.
 */
function isTrpcFailure(body: unknown): boolean {
  const has = (value: unknown, key: string): value is Record<string, unknown> => !!value && typeof value === "object" && key in value;
  const failed = (value: unknown) =>
    has(value, "error") && has(value.error, "message") && typeof value.error.message === "string" && typeof value.error.code === "number";
  // A batch may mix answers and errors; every entry must be one or the other, with at least one error.
  return Array.isArray(body) ? body.some(failed) && body.every((value) => failed(value) || has(value, "result")) : failed(body);
}

export function createStatusAwareFetch(options: { timeoutMs: number } = { timeoutMs: REQUEST_TIMEOUT_MS }) {
  return async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const deadline = AbortSignal.timeout(options.timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const response = await fetch(input, { ...init, signal });
    if (response.ok) return response;
    const noAnswer = () =>
      Object.assign(new Error(`HTTP ${response.status} ${response.statusText} with no tRPC answer`.replace(/\s+/g, " ")), { httpStatus: response.status });
    if (!(response.headers.get("content-type") ?? "").includes("json")) {
      await response.body?.cancel().catch(() => undefined);
      throw noAnswer();
    }
    // A JSON-typed error answer can still be cut short or broken ("{"). tRPC would then raise a bare parse
    // error with no status, so check it parses here. A caller's own abort is rethrown as it is.
    try {
      if (!isTrpcFailure(JSON.parse(await response.clone().text()))) throw new Error("no tRPC error in the answer");
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      await response.body?.cancel().catch(() => undefined);
      throw noAnswer();
    }
    return response;
  };
}

export const statusAwareFetch = createStatusAwareFetch();

function chainOf(error: unknown): ErrorLike[] {
  const out: ErrorLike[] = [];
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 6; depth += 1) {
    out.push(current as ErrorLike);
    current = (current as ErrorLike).cause;
  }
  return out;
}

function httpStatusOf(error: unknown): number | null {
  const head = (error && typeof error === "object" ? error : {}) as ErrorLike;
  if (typeof head.data?.httpStatus === "number") return head.data.httpStatus;
  if (typeof head.meta?.response?.status === "number") return head.meta.response.status;
  for (const link of chainOf(error)) if (typeof link.httpStatus === "number") return link.httpStatus;
  return null;
}

/** The error's messages, cut at the first "params:" and kept to `maxLength` characters. Safe to log. */
export function redactedErrorText(error: unknown, maxLength = 300): string {
  const parts: string[] = [];
  for (const link of chainOf(error)) {
    const message = typeof link.message === "string" ? link.message : "";
    const code = typeof link.code === "string" ? link.code : "";
    const text = [message, code && !message.includes(code) ? `(${code})` : ""].filter(Boolean).join(" ");
    if (text && !parts.includes(text)) parts.push(text);
  }
  if (parts.length === 0) parts.push(String(error));
  let text = parts.join(" <- ").replace(/[ \t]+/g, " ").trim();
  const params = text.search(/params\s*:/i);
  if (params >= 0) text = `${text.slice(0, params).trimEnd()} [params redacted]`;
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/**
 * Transient: an HTTP 5xx, a tRPC INTERNAL_SERVER_ERROR (or another 5xx code), or a network failure or D1
 * overload message. Refused: any HTTP 4xx or 4xx tRPC code (also when its text looks transient), an error the
 * runner raised itself, and anything else it cannot place. An unknown error stops the run; it is not guessed at.
 */
export function classifyFailure(error: unknown): { transient: boolean; status: number | null; code: string | null } {
  const head = (error && typeof error === "object" ? error : {}) as ErrorLike;
  const status = httpStatusOf(error);
  const code = typeof head.data?.code === "string" ? head.data.code : null;
  if (status !== null && status >= 400 && status < 500) return { transient: false, status, code };
  if (code !== null && !TRANSIENT_TRPC_CODES.has(code)) return { transient: false, status, code };
  if (status !== null && status >= 500) return { transient: true, status, code };
  if (code !== null) return { transient: true, status, code };
  // From here on only errors the tRPC client raised: a network failure arrives as a TRPCClientError with the
  // fetch error as its cause. A plain Error is the runner's own check and is never resent.
  if (head.name !== "TRPCClientError") return { transient: false, status, code };
  for (const link of chainOf(error)) {
    if (typeof link.code === "string" && NETWORK_CODES.test(link.code)) return { transient: true, status, code };
    if (link.name === "TimeoutError" || link.name === "AbortError") return { transient: true, status, code };
    if (typeof link.message === "string" && TRANSIENT_TEXT.test(link.message)) return { transient: true, status, code };
  }
  return { transient: false, status, code };
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export type Pacer = ReturnType<typeof createPacer>;

export function createPacer(options: { minGapMs: number } & PacerDeps) {
  const { minGapMs, sleep, now, random, log } = options;
  let lastDurationMs: number | null = null;
  return {
    /** The wait the next gap would take. */
    nextGapMs: () => Math.max(minGapMs, GAP_FACTOR * (lastDurationMs ?? 0)),
    /** Wait before a write step (and before the final read). The first wait of a run is the minimum gap. */
    async gap(label: string) {
      const wait = Math.max(minGapMs, GAP_FACTOR * (lastDurationMs ?? 0));
      if (wait <= 0) return;
      const why = lastDurationMs === null ? `minimum gap ${seconds(minGapMs)}` : `max(minimum ${seconds(minGapMs)}, ${GAP_FACTOR} x last step ${seconds(lastDurationMs)})`;
      log(`waiting ${seconds(wait)} before ${label} (${why})`);
      await sleep(wait);
    },
    /**
     * Send one step. `send` must be safe to call again with the same request: the same clientRequestId, so a
     * step that already landed answers `replayed`. Throws StepStoppedError when the step is refused or out of attempts.
     */
    async send<T>(label: string, send: () => Promise<T>): Promise<T> {
      for (let attempt = 1; ; attempt += 1) {
        const started = now();
        try {
          const result = await send();
          lastDurationMs = now() - started;
          return result;
        } catch (error) {
          lastDurationMs = now() - started;
          const failure = classifyFailure(error);
          const text = redactedErrorText(error);
          const where = [failure.status === null ? "" : `HTTP ${failure.status}`, failure.code ?? ""].filter(Boolean).join(" ");
          const detail = `${where ? `${where}: ` : ""}${text}`;
          if (!failure.transient) {
            throw new StepStoppedError(`${label} was refused on attempt ${attempt} and is not retried. ${detail}`, "refused");
          }
          if (attempt >= MAX_ATTEMPTS) {
            throw new StepStoppedError(`${label} failed ${attempt} times with a transient error; stopping. Last error: ${detail}`, "exhausted");
          }
          const base = RETRY_DELAYS_MS[attempt - 1]!;
          const wait = Math.max(base + Math.floor(random() * JITTER_FRACTION * base), GAP_FACTOR * lastDurationMs);
          log(`${label}: attempt ${attempt}/${MAX_ATTEMPTS} failed after ${seconds(lastDurationMs)} (transient, ${detail}). Resending the same request in ${seconds(wait)}`);
          await sleep(wait);
        }
      }
    },
  };
}
