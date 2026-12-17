import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { createTRPCClient, httpBatchLink, TRPCClientError } from "@trpc/client";

import {
  classifyFailure,
  createPacer,
  createStatusAwareFetch,
  DEFAULT_MIN_GAP_MS,
  MAX_ATTEMPTS,
  redactedErrorText,
  REQUEST_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  statusAwareFetch,
  StepStoppedError,
} from "../scripts/fcms-cutover-pacing";

// The pacer never touches a real clock in these tests: `sleep` advances a fake clock and records the wait.
function fakeClock(random = 0) {
  let clock = 0;
  const waits: number[] = [];
  const lines: string[] = [];
  return {
    waits,
    lines,
    advance: (ms: number) => {
      clock += ms;
    },
    deps: {
      sleep: async (ms: number) => {
        waits.push(ms);
        clock += ms;
      },
      now: () => clock,
      random: () => random,
      log: (line: string) => {
        lines.push(line);
      },
    },
  };
}

/** A TRPCClientError as the client builds it from a server error response. */
function serverError(httpStatus: number, code: string, message: string) {
  return TRPCClientError.from({ error: { message, code: -32603, data: { code, httpStatus } } });
}
/** A TRPCClientError for a failed fetch (the request never got an answer). */
function networkError(message: string, code?: string) {
  const cause = Object.assign(new Error(message), code ? { code } : {});
  return TRPCClientError.from(cause);
}

describe("FCMS cutover pacing: what is resent", () => {
  for (const [label, error] of [
    ["an HTTP 500 INTERNAL_SERVER_ERROR", serverError(500, "INTERNAL_SERVER_ERROR", "boom")],
    ["a D1 overload", serverError(500, "INTERNAL_SERVER_ERROR", "D1_ERROR: D1 DB is overloaded. Too many requests queued. [7429]")],
    ["a failed session read", serverError(500, "INTERNAL_SERVER_ERROR", "Failed to get session")],
    ["a failed query", serverError(500, "INTERNAL_SERVER_ERROR", "Failed query: select 1 params: x")],
    ["an HTTP 503", serverError(503, "SERVICE_UNAVAILABLE", "try later")],
    ["ECONNRESET", networkError("The socket connection was closed unexpectedly", "ECONNRESET")],
    ["fetch failed", networkError("fetch failed")],
    ["a timeout", networkError("The operation timed out.")],
  ] as const) {
    test(`${label} is transient`, () => {
      expect(classifyFailure(error).transient).toBe(true);
    });
  }

  for (const [label, error] of [
    ["an HTTP 400 BAD_REQUEST", serverError(400, "BAD_REQUEST", "History row has a stock location")],
    ["an HTTP 409 CONFLICT", serverError(409, "CONFLICT", "serial exists")],
    ["an HTTP 412 PRECONDITION_FAILED", serverError(412, "PRECONDITION_FAILED", "Missing section")],
    ["an HTTP 401 UNAUTHORIZED", serverError(401, "UNAUTHORIZED", "Failed to get session")],
    ["a 4xx whose text looks transient", serverError(429, "TOO_MANY_REQUESTS", "overloaded [7429]")],
    ["a 4xx code with no status", TRPCClientError.from({ error: { message: "bad", code: -32600, data: { code: "BAD_REQUEST" } } })],
    ["the runner's own check", new Error("Section import refused: band")],
    ["the runner's own check that mentions a timeout", new Error("Prepared request timed out")],
    ["an unknown client error", networkError("Unexpected token < in JSON")],
  ] as const) {
    test(`${label} is a refusal`, () => {
      expect(classifyFailure(error).transient).toBe(false);
    });
  }

  test("the status of a non-JSON answer decides (a plain-text 502 page)", () => {
    const error = TRPCClientError.from(new SyntaxError("Unexpected token"), { meta: { response: { status: 502 } } });
    expect(classifyFailure(error)).toMatchObject({ transient: true, status: 502 });
    const refused = TRPCClientError.from(new SyntaxError("Unexpected token"), { meta: { response: { status: 413 } } });
    expect(classifyFailure(refused)).toMatchObject({ transient: false, status: 413 });
  });

  // The shapes above are built by hand; these come from the real client against real sockets.
  async function realFailure(url: string) {
    // biome-ignore lint/suspicious/noExplicitAny: an untyped client, only to see the error it throws
    const client = createTRPCClient<any>({ links: [httpBatchLink({ url, fetch: statusAwareFetch })] }) as any;
    return (await client.auth.me.query().then(() => null, (error: unknown) => error)) as unknown;
  }

  test("a real connection reset and a real refused connection are transient", async () => {
    const server = createServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const reset = await realFailure(`http://127.0.0.1:${port}/trpc`);
    server.close();
    expect(redactedErrorText(reset)).toContain("ECONNRESET");
    expect(classifyFailure(reset).transient).toBe(true);
    const refused = await realFailure(`http://127.0.0.1:${port}/trpc`);
    expect(classifyFailure(refused).transient).toBe(true);
  });

  test("a request with no answer is cut at the client deadline and is transient", async () => {
    // A stalled connection: the server reads the request and never answers.
    const sockets = new Set<import("node:net").Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("data", () => undefined);
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      // biome-ignore lint/suspicious/noExplicitAny: an untyped client, only to see the error it throws
      const client = createTRPCClient<any>({ links: [httpBatchLink({ url: `http://127.0.0.1:${port}/trpc`, fetch: createStatusAwareFetch({ timeoutMs: 200 }) })] }) as any;
      const started = performance.now();
      const stalled = (await client.auth.me.query().then(() => null, (error: unknown) => error)) as unknown;
      expect(stalled).not.toBeNull();
      expect(performance.now() - started).toBeLessThan(3_000);
      expect(classifyFailure(stalled).transient).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });

  test("the default client deadline is well above the edge's 100 s limit, so a running batch is not resent early", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(180_000);
  });

  test("a caller's own abort still cancels the request under the deadline", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => undefined) });
    try {
      const controller = new AbortController();
      const pending = createStatusAwareFetch({ timeoutMs: 60_000 })(`http://127.0.0.1:${server.port}/`, { signal: controller.signal });
      controller.abort();
      const error = (await pending.then(() => null, (caught: unknown) => caught)) as { name?: string } | null;
      expect(error?.name).toBe("AbortError");
    } finally {
      server.stop(true);
    }
  });

  test("a real non-JSON error page carries its status: 5xx is transient, 4xx is not", async () => {
    let status = 502;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<html>error page</html>", { status, headers: { "content-type": "text/html" } }) });
    try {
      const gateway = await realFailure(`http://127.0.0.1:${server.port}/trpc`);
      expect(classifyFailure(gateway)).toMatchObject({ transient: true, status: 502 });
      status = 403;
      const waf = await realFailure(`http://127.0.0.1:${server.port}/trpc`);
      expect(classifyFailure(waf)).toMatchObject({ transient: false, status: 403 });
    } finally {
      server.stop(true);
    }
  });

  test("a JSON-typed error answer that does not parse keeps its status: 5xx is transient, 4xx is not", async () => {
    let status = 502;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{", { status, headers: { "content-type": "application/json" } }) });
    try {
      const gateway = await realFailure(`http://127.0.0.1:${server.port}/trpc`);
      expect(classifyFailure(gateway)).toMatchObject({ transient: true, status: 502 });
      status = 403;
      const refused = await realFailure(`http://127.0.0.1:${server.port}/trpc`);
      expect(classifyFailure(refused)).toMatchObject({ transient: false, status: 403 });
    } finally {
      server.stop(true);
    }
  });

  test("a JSON answer that is not a whole tRPC error keeps its status", async () => {
    let body: unknown;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(body, { status: 502 }) });
    const good = { error: { message: "busy", code: -32603, data: {} } };
    try {
      for (body of [[], {}, [{ error: {} }], [{ error: { message: "busy" } }], [good, {}], [good, { error: {} }]]) {
        expect(classifyFailure(await realFailure(`http://127.0.0.1:${server.port}/trpc`))).toMatchObject({ transient: true, status: 502 });
      }
    } finally {
      server.stop(true);
    }
  });

  test("a real tRPC error answer passes through intact", async () => {
    const body = [{ error: { message: "D1 DB is overloaded [7429]", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } }];
    let status = 500;
    let errorBody = body;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(errorBody, { status }) });
    try {
      const overloaded = await realFailure(`http://127.0.0.1:${server.port}/trpc`);
      expect((overloaded as Error).message).toBe("D1 DB is overloaded [7429]");
      expect(classifyFailure(overloaded)).toMatchObject({ transient: true, status: 500, code: "INTERNAL_SERVER_ERROR" });
      status = 409;
      errorBody = [{ error: { message: "Bundle serial 1 is already in orrn", code: -32009, data: { code: "CONFLICT", httpStatus: 409 } } }];
      const conflict = await realFailure(`http://127.0.0.1:${server.port}/trpc`);
      expect((conflict as Error).message).toBe("Bundle serial 1 is already in orrn");
      expect(classifyFailure(conflict)).toMatchObject({ transient: false, status: 409, code: "CONFLICT" });
    } finally {
      server.stop(true);
    }
  });

  test("logged error text stops before the bound parameters", () => {
    const text = redactedErrorText(serverError(500, "INTERNAL_SERVER_ERROR", "Failed query: select * from session where token = ? params: secret-token-123"));
    expect(text).toContain("Failed query: select * from session where token = ?");
    expect(text).toContain("[params redacted]");
    expect(text).not.toContain("secret-token-123");
  });
});

describe("FCMS cutover pacing: gap and retry", () => {
  test("the first gap is the minimum; later gaps are max(minimum, 3 x the last step)", async () => {
    const clock = fakeClock();
    const pacer = createPacer({ minGapMs: DEFAULT_MIN_GAP_MS, ...clock.deps });
    await pacer.gap("step 1");
    await pacer.send("step 1", async () => clock.advance(2_000));
    await pacer.gap("step 2");
    await pacer.send("step 2", async () => clock.advance(7_000));
    await pacer.gap("step 3");
    expect(clock.waits).toEqual([10_000, 10_000, 21_000]);
    expect(clock.lines.filter((line) => line.startsWith("waiting"))).toHaveLength(3);
    expect(clock.lines[2]).toContain("3 x last step 7.0 s");
  });

  test("a zero minimum gap still waits 3 x a slow step", async () => {
    const clock = fakeClock();
    const pacer = createPacer({ minGapMs: 0, ...clock.deps });
    await pacer.gap("first");
    await pacer.send("first", async () => clock.advance(4_000));
    await pacer.gap("second");
    expect(clock.waits).toEqual([12_000]);
  });

  test("a transient failure resends the same step after 15 s plus jitter, then returns the answer", async () => {
    const clock = fakeClock(0.5);
    const pacer = createPacer({ minGapMs: DEFAULT_MIN_GAP_MS, ...clock.deps });
    let calls = 0;
    const result = await pacer.send("history imports/history-0003.json", async () => {
      calls += 1;
      clock.advance(1_000);
      if (calls === 1) throw serverError(500, "INTERNAL_SERVER_ERROR", "D1 DB is overloaded [7429]");
      return { replayed: true };
    });
    expect(result).toEqual({ replayed: true });
    expect(calls).toBe(2);
    expect(clock.waits).toEqual([15_000 + 1_500]);
    expect(clock.lines.join("\n")).toMatch(/attempt 1\/5 failed .*Resending the same request in 16\.5 s/);
  });

  test("a step that keeps failing is tried 5 times, 15/30/60/120 s apart, then stops", async () => {
    const clock = fakeClock(0);
    const pacer = createPacer({ minGapMs: DEFAULT_MIN_GAP_MS, ...clock.deps });
    let calls = 0;
    const run = pacer.send("live imports/live-0002.json", async () => {
      calls += 1;
      throw networkError("socket hang up", "ECONNRESET");
    });
    await expect(run).rejects.toBeInstanceOf(StepStoppedError);
    await expect(run).rejects.toMatchObject({ kind: "exhausted" });
    expect(calls).toBe(MAX_ATTEMPTS);
    expect(MAX_ATTEMPTS).toBe(5);
    expect(clock.waits).toEqual([...RETRY_DELAYS_MS]);
    expect(clock.waits).toEqual([15_000, 30_000, 60_000, 120_000]);
  });

  test("jitter adds at most a fifth of the delay", async () => {
    const clock = fakeClock(0.999);
    const pacer = createPacer({ minGapMs: 0, ...clock.deps });
    await pacer.send("x", async () => {
      throw serverError(502, "BAD_GATEWAY", "bad gateway");
    }).catch(() => undefined);
    expect(clock.waits).toEqual(RETRY_DELAYS_MS.map((ms) => ms + Math.floor(0.999 * 0.2 * ms)));
  });

  test("a retry waits at least 3 x the failed attempt when that is longer", async () => {
    const clock = fakeClock(0);
    const pacer = createPacer({ minGapMs: 0, ...clock.deps });
    let calls = 0;
    await pacer.send("slow", async () => {
      calls += 1;
      clock.advance(8_000);
      if (calls === 1) throw serverError(500, "INTERNAL_SERVER_ERROR", "overloaded");
      return 1;
    });
    expect(clock.waits).toEqual([24_000]);
  });

  test("a 4xx is never resent and its text is redacted", async () => {
    const clock = fakeClock();
    const pacer = createPacer({ minGapMs: DEFAULT_MIN_GAP_MS, ...clock.deps });
    let calls = 0;
    const run = pacer.send("history imports/history-0001.json", async () => {
      calls += 1;
      throw serverError(409, "CONFLICT", "Serial exists params: abc-secret");
    });
    await expect(run).rejects.toMatchObject({ kind: "refused" });
    const error = await run.catch((caught: Error) => caught);
    expect(error.message).toContain("not retried");
    expect(error.message).toContain("HTTP 409 CONFLICT");
    expect(error.message).not.toContain("abc-secret");
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(calls).toBe(1);
    expect(clock.waits).toEqual([]);
  });
});
