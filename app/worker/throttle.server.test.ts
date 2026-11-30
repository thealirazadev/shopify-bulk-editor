import { describe, expect, it } from "vitest";

import {
  classifyClientError,
  computeWaitSeconds,
  createThrottler,
  nextEstimate,
  retryDelayMs,
  runGraphql,
  DEFAULT_ESTIMATE,
  DEFAULT_RETRY_POLICY,
} from "./throttle.server";
import type { GraphQLBody, WorkerAdmin } from "./throttle.server";

const OK_STATUS = { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 100 };

function respond(body: GraphQLBody): { json: () => Promise<GraphQLBody> } {
  return { json: async () => body };
}

const throttledBody: GraphQLBody = {
  errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
  extensions: { cost: { throttleStatus: OK_STATUS } },
};

describe("computeWaitSeconds", () => {
  it("does not wait when no status is known yet", () => {
    expect(computeWaitSeconds(null, 50)).toBe(0);
  });

  it("does not wait when the budget already covers the estimate", () => {
    const status = { maximumAvailable: 1000, currentlyAvailable: 200, restoreRate: 100 };
    expect(computeWaitSeconds(status, 50)).toBe(0);
    expect(computeWaitSeconds(status, 200)).toBe(0);
  });

  it("waits for the shortfall divided by the restore rate", () => {
    const status = { maximumAvailable: 1000, currentlyAvailable: 20, restoreRate: 100 };
    // Need 70, have 20, restore 100/s -> (70-20)/100 = 0.5s
    expect(computeWaitSeconds(status, 70)).toBeCloseTo(0.5, 5);
  });

  it("does not divide by a zero restore rate", () => {
    const status = { maximumAvailable: 1000, currentlyAvailable: 0, restoreRate: 0 };
    expect(computeWaitSeconds(status, 50)).toBe(0);
  });
});

describe("nextEstimate", () => {
  it("falls back to the default when no cost was observed", () => {
    expect(nextEstimate(null)).toBe(DEFAULT_ESTIMATE);
    expect(nextEstimate(undefined)).toBe(DEFAULT_ESTIMATE);
    expect(nextEstimate(0)).toBe(DEFAULT_ESTIMATE);
  });

  it("uses the observed cost when present", () => {
    expect(nextEstimate(12)).toBe(12);
    expect(nextEstimate(12, 80)).toBe(12);
  });

  it("uses the requested cost when a throttled call reported no actual cost", () => {
    expect(nextEstimate(null, 80)).toBe(80);
    expect(nextEstimate(0, 80)).toBe(80);
  });
});

// Shapes of the errors @shopify/shopify-api throws from admin.graphql. The
// classes are not exported by the app package, so these mirror their fields.
class GraphqlQueryError extends Error {
  constructor(public body: Record<string, unknown>) {
    super("GraphQL operation failed");
  }
}
class HttpThrottlingError extends Error {
  response: Record<string, unknown>;
  constructor(retryAfter?: number) {
    super("Shopify is throttling requests");
    this.response = { code: 429, statusText: "Too Many Requests", body: {}, retryAfter };
  }
}
class HttpInternalError extends Error {
  response = { code: 502, statusText: "Bad Gateway", body: {} };
  constructor() {
    super("Shopify internal error");
  }
}
class HttpResponseError extends Error {
  response = { code: 403, statusText: "Forbidden", body: {} };
  constructor() {
    super("Received an error response (403 Forbidden) from Shopify");
  }
}
class HttpRequestError extends Error {
  constructor() {
    super("Http request error, no response available: fetch failed");
  }
}

// The thrown form of a THROTTLED 200 response, as the production client builds it.
function thrownThrottled(): GraphqlQueryError {
  return new GraphqlQueryError({
    errors: {
      message: "An error occurred while fetching from the API.",
      graphQLErrors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    },
    extensions: {
      cost: {
        requestedQueryCost: 120,
        actualQueryCost: null,
        throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 20, restoreRate: 50 },
      },
    },
  });
}

function okBody(data: unknown): GraphQLBody {
  return { data, extensions: { cost: { actualQueryCost: 10, throttleStatus: OK_STATUS } } };
}

// An admin whose successive calls throw or answer from `script` in order.
function scriptedAdmin(script: (() => GraphQLBody)[]): WorkerAdmin & { calls: number } {
  const admin = {
    calls: 0,
    graphql: async () => {
      const step = script[Math.min(admin.calls, script.length - 1)];
      admin.calls += 1;
      const body = step();
      return respond(body);
    },
  };
  return admin;
}

function recordingThrottler() {
  const sleeps: number[] = [];
  const throttle = createThrottler({
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
  });
  return { throttle, sleeps };
}

describe("retryDelayMs", () => {
  const policy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 8000 };

  it("grows exponentially with full jitter", () => {
    expect(retryDelayMs(1, policy, () => 0.999)).toBe(999);
    expect(retryDelayMs(2, policy, () => 0.999)).toBe(1998);
    expect(retryDelayMs(3, policy, () => 0.5)).toBe(2000);
    expect(retryDelayMs(1, policy, () => 0)).toBe(0);
  });

  it("caps the delay", () => {
    expect(retryDelayMs(10, policy, () => 0.999)).toBe(7992);
  });

  it("treats Retry-After as a floor, still within the cap", () => {
    expect(retryDelayMs(1, policy, () => 0, 3000)).toBe(3000);
    expect(retryDelayMs(1, policy, () => 0, 60_000)).toBe(8000);
  });
});

describe("classifyClientError", () => {
  it("rebuilds the body of a GraphqlQueryError, cost block included", () => {
    const failure = classifyClientError(thrownThrottled());
    expect(failure.kind).toBe("body");
    if (failure.kind !== "body") return;
    expect(failure.body.errors?.[0].extensions?.code).toBe("THROTTLED");
    expect(failure.body.extensions?.cost?.requestedQueryCost).toBe(120);
  });

  it("treats 429 as transient and converts Retry-After to milliseconds", () => {
    expect(classifyClientError(new HttpThrottlingError(2))).toEqual({
      kind: "transient",
      message: "Shopify is throttling requests",
      retryAfterMs: 2000,
    });
  });

  it("treats 5xx and dropped connections as transient", () => {
    expect(classifyClientError(new HttpInternalError()).kind).toBe("transient");
    expect(classifyClientError(new HttpRequestError()).kind).toBe("transient");
    expect(classifyClientError(new TypeError("fetch failed")).kind).toBe("transient");
  });

  it("treats 4xx and unknown errors as fatal", () => {
    expect(classifyClientError(new HttpResponseError()).kind).toBe("fatal");
    expect(classifyClientError(new Error("boom")).kind).toBe("fatal");
    expect(classifyClientError("boom").kind).toBe("fatal");
  });
});

describe("runGraphql THROTTLED handling", () => {
  it("retries after a THROTTLED error, then returns the data", async () => {
    let calls = 0;
    const admin: WorkerAdmin = {
      graphql: async () => {
        calls += 1;
        if (calls === 1) return respond(throttledBody);
        return respond({
          data: { ok: true },
          extensions: { cost: { actualQueryCost: 10, throttleStatus: OK_STATUS } },
        });
      },
    };

    const result = await runGraphql<{ ok: boolean }>(
      admin,
      createThrottler(),
      "test",
      "query { ok }",
    );

    expect(calls).toBe(2);
    expect(result.ok).toBe(true);
  });

  it("fails the call when THROTTLED persists through every attempt", async () => {
    let calls = 0;
    const admin: WorkerAdmin = {
      graphql: async () => {
        calls += 1;
        return respond(throttledBody);
      },
    };

    await expect(runGraphql(admin, createThrottler(), "test", "query { ok }")).rejects.toThrow(
      /throttl.*gave up after 4 attempts/i,
    );
    expect(calls).toBe(DEFAULT_RETRY_POLICY.maxAttempts);
  });

  it("retries a THROTTLED error thrown by the client, paced from its cost block", async () => {
    const admin = scriptedAdmin([
      () => {
        throw thrownThrottled();
      },
      () => okBody({ ok: true }),
    ]);
    const { throttle, sleeps } = recordingThrottler();

    const result = await runGraphql<{ ok: boolean }>(admin, throttle, "test", "query { ok }");

    expect(result.ok).toBe(true);
    expect(admin.calls).toBe(2);
    // Requested 120, 20 available, restoring 50/s -> (120 - 20) / 50 = 2s.
    expect(sleeps).toEqual([2000]);
  });
});

describe("runGraphql transient failures", () => {
  it("backs off and retries a 5xx, then returns the data", async () => {
    const admin = scriptedAdmin([
      () => {
        throw new HttpInternalError();
      },
      () => {
        throw new HttpRequestError();
      },
      () => okBody({ ok: true }),
    ]);
    const { throttle, sleeps } = recordingThrottler();

    const result = await runGraphql<{ ok: boolean }>(admin, throttle, "test", "query { ok }");

    expect(result.ok).toBe(true);
    expect(admin.calls).toBe(3);
    // random() = 0.5 against ceilings of 1s and 2s.
    expect(sleeps).toEqual([500, 1000]);
  });

  it("honours Retry-After on a 429", async () => {
    const admin = scriptedAdmin([
      () => {
        throw new HttpThrottlingError(5);
      },
      () => okBody({ ok: true }),
    ]);
    const { throttle, sleeps } = recordingThrottler();

    await runGraphql(admin, throttle, "test", "query { ok }");

    expect(sleeps).toEqual([5000]);
  });

  it("retries an INTERNAL_SERVER_ERROR GraphQL error", async () => {
    const admin = scriptedAdmin([
      () => ({
        errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }],
      }),
      () => okBody({ ok: true }),
    ]);
    const { throttle } = recordingThrottler();

    await expect(runGraphql(admin, throttle, "test", "query { ok }")).resolves.toEqual({
      ok: true,
    });
    expect(admin.calls).toBe(2);
  });

  it("gives up after the policy's attempts", async () => {
    const admin = scriptedAdmin([
      () => {
        throw new HttpInternalError();
      },
    ]);
    const { throttle, sleeps } = recordingThrottler();
    const policy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 };

    await expect(
      runGraphql(admin, throttle, "test", "query { ok }", undefined, policy),
    ).rejects.toThrow("Shopify internal error (gave up after 3 attempts)");
    expect(admin.calls).toBe(3);
    expect(sleeps).toHaveLength(2);
  });

  it("does not retry a 4xx or a non-transient GraphQL error", async () => {
    const forbidden = scriptedAdmin([
      () => {
        throw new HttpResponseError();
      },
    ]);
    await expect(
      runGraphql(forbidden, recordingThrottler().throttle, "test", "query { ok }"),
    ).rejects.toThrow(/403/);
    expect(forbidden.calls).toBe(1);

    const invalid = scriptedAdmin([
      () => {
        throw new GraphqlQueryError({
          errors: { graphQLErrors: [{ message: "Field 'nope' doesn't exist" }] },
        });
      },
    ]);
    await expect(
      runGraphql(invalid, recordingThrottler().throttle, "test", "query { nope }"),
    ).rejects.toThrow("Field 'nope' doesn't exist");
    expect(invalid.calls).toBe(1);
  });
});
