// Cost-aware pacing from the Admin GraphQL `extensions.cost` block. The pure
// core (computeWaitSeconds, nextEstimate, retryDelayMs, classifyClientError) is
// unit-tested; the pacer is a thin stateful wrapper used by the worker. See
// docs/architecture.md.

import { logger } from "~/lib/logger.server";

export interface ThrottleStatus {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
}

export interface CostExtension {
  actualQueryCost?: number | null;
  requestedQueryCost?: number | null;
  throttleStatus: ThrottleStatus;
}

// Default assumed cost for an operation before its actual cost is observed.
export const DEFAULT_ESTIMATE = 50;

// Seconds to wait before a call costing `estimate` given the last known budget.
export function computeWaitSeconds(status: ThrottleStatus | null, estimate: number): number {
  if (!status) return 0;
  if (status.currentlyAvailable >= estimate) return 0;
  if (status.restoreRate <= 0) return 0;
  return (estimate - status.currentlyAvailable) / status.restoreRate;
}

// Fold an observed cost into the running estimate for an operation. A THROTTLED
// response carries no actual cost (the query never ran) but does carry the
// requested cost, which is the better guess for the retry than the default.
export function nextEstimate(
  observed: number | null | undefined,
  requested?: number | null,
): number {
  if (observed != null && observed > 0) return observed;
  if (requested != null && requested > 0) return requested;
  return DEFAULT_ESTIMATE;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ThrottlerOptions {
  // Injected in tests so retries and pacing run without real delays.
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

// Per-run pacer. One worker processes one job at a time, so a single pacer per
// apply run holds all the state it needs.
export function createThrottler(options: ThrottlerOptions = {}) {
  const pause = options.sleep ?? sleep;
  const random = options.random ?? Math.random;
  let lastStatus: ThrottleStatus | null = null;
  const estimates = new Map<string, number>();

  return {
    // Sleep if the last known budget cannot cover the next call of `op`.
    async beforeCall(op: string): Promise<void> {
      const estimate = estimates.get(op) ?? DEFAULT_ESTIMATE;
      const waitSeconds = computeWaitSeconds(lastStatus, estimate);
      if (waitSeconds > 0) {
        await pause(Math.ceil(waitSeconds * 1000));
      }
    },

    // Record the cost block returned by a call so the next call paces itself.
    record(op: string, cost: CostExtension | undefined): void {
      if (!cost) return;
      lastStatus = cost.throttleStatus;
      estimates.set(op, nextEstimate(cost.actualQueryCost, cost.requestedQueryCost));
    },

    // Back off before a retry that the cost block cannot pace (HTTP 429/5xx,
    // network failure, or a THROTTLED error without a cost block).
    async backoff(attempt: number, policy: RetryPolicy, retryAfterMs?: number): Promise<void> {
      const delay = retryDelayMs(attempt, policy, random, retryAfterMs);
      if (delay > 0) await pause(delay);
    },
  };
}

export type Throttler = ReturnType<typeof createThrottler>;

// ---------------------------------------------------------------------------
// Transport. A narrow admin-client interface so worker functions can be driven
// by a mocked client in tests (docs/testing.md).

export interface GraphQLError {
  message: string;
  extensions?: { code?: string };
}

export interface GraphQLBody {
  data?: unknown;
  errors?: GraphQLError[];
  extensions?: { cost?: CostExtension };
}

export interface WorkerAdmin {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<{ json: () => Promise<GraphQLBody> }>;
}

// ---------------------------------------------------------------------------
// Retries. The Shopify client used in production (`unauthenticated.admin`)
// does not hand back a body with `errors`: it throws. A 200 response carrying
// GraphQL errors (THROTTLED included) becomes a GraphqlQueryError whose `body`
// holds `errors.graphQLErrors` and the cost block; a 429 becomes an
// HttpThrottlingError with `response.retryAfter`; a 5xx an HttpInternalError;
// and a dropped connection an HttpRequestError. Those classes are not exported
// by the app package, so failures are classified by shape. Every mutation the
// worker sends writes absolute values or set-style tag deltas, so re-sending
// one after an ambiguous transport failure cannot compound a change.

export interface RetryPolicy {
  // Total attempts, including the first.
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
};

// Capped exponential backoff with full jitter for the retry after `attempt`
// (1-based). A server-provided Retry-After is honoured as a floor.
export function retryDelayMs(
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
  retryAfterMs?: number,
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  const jittered = Math.floor(random() * ceiling);
  if (retryAfterMs != null && retryAfterMs > 0) {
    return Math.min(policy.maxDelayMs, Math.max(jittered, retryAfterMs));
  }
  return jittered;
}

// Shopify signals rate limiting with a THROTTLED error code (older responses
// only carry the word in the message).
function isThrottled(errors: GraphQLError[]): boolean {
  return errors.some((err) => err.extensions?.code === "THROTTLED" || /throttl/i.test(err.message));
}

// Shopify occasionally answers 200 with an INTERNAL_SERVER_ERROR GraphQL error;
// like a 5xx it is worth another attempt.
function isInternal(errors: GraphQLError[]): boolean {
  return errors.some((err) => err.extensions?.code === "INTERNAL_SERVER_ERROR");
}

export type ClientFailure =
  // A response body with GraphQL errors, rebuilt from the thrown error.
  | { kind: "body"; body: GraphQLBody }
  // Rate limited, a 5xx, or no response at all: safe to retry.
  | { kind: "transient"; message: string; retryAfterMs?: number }
  // Anything else (4xx, programming errors): retrying cannot help.
  | { kind: "fatal"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const NETWORK_ERROR =
  /no response available|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i;

// Classify an error thrown by `admin.graphql` (see the block comment above).
export function classifyClientError(error: unknown): ClientFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (!isRecord(error)) return { kind: "fatal", message };

  const body = error.body;
  if (isRecord(body) && isRecord(body.errors) && Array.isArray(body.errors.graphQLErrors)) {
    return {
      kind: "body",
      body: {
        data: body.data,
        errors: body.errors.graphQLErrors as GraphQLError[],
        extensions: isRecord(body.extensions)
          ? (body.extensions as GraphQLBody["extensions"])
          : undefined,
      },
    };
  }

  const response = error.response;
  if (isRecord(response) && typeof response.code === "number") {
    if (response.code === 429) {
      const retryAfter = Number(response.retryAfter);
      return {
        kind: "transient",
        message,
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
      };
    }
    if (response.code >= 500) return { kind: "transient", message };
    return { kind: "fatal", message };
  }

  const name = error.constructor?.name;
  if (name === "HttpRequestError" || NETWORK_ERROR.test(message)) {
    return { kind: "transient", message };
  }
  return { kind: "fatal", message };
}

function errorsMessage(errors: GraphQLError[]): string {
  return errors.map((err) => err.message).join("; ");
}

// Execute a GraphQL call, pace it from the last cost block, and return typed
// data. Rate limiting, 5xx responses and network failures are retried with
// backoff up to `policy.maxAttempts`; any other GraphQL error or a missing data
// payload throws. Per-item `userErrors` are inspected by the caller.
export async function runGraphql<TData>(
  admin: WorkerAdmin,
  throttle: Throttler,
  op: string,
  query: string,
  variables?: Record<string, unknown>,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): Promise<TData> {
  let lastMessage = "GraphQL call failed.";

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    const isLast = attempt === policy.maxAttempts;
    await throttle.beforeCall(op);

    let body: GraphQLBody;
    try {
      const response = await admin.graphql(query, variables ? { variables } : undefined);
      body = await response.json();
    } catch (error) {
      const failure = classifyClientError(error);
      if (failure.kind === "fatal") throw new Error(failure.message);
      if (failure.kind === "transient") {
        lastMessage = failure.message;
        if (isLast) break;
        logger.warn("graphql call retrying", { op, attempt, reason: "transient" });
        await throttle.backoff(attempt, policy, failure.retryAfterMs);
        continue;
      }
      body = failure.body;
    }

    const cost = body.extensions?.cost;
    throttle.record(op, cost);

    if (body.errors && body.errors.length > 0) {
      lastMessage = errorsMessage(body.errors);
      const throttled = isThrottled(body.errors);
      if (!throttled && !isInternal(body.errors)) throw new Error(lastMessage);
      if (isLast) break;
      logger.warn("graphql call retrying", {
        op,
        attempt,
        reason: throttled ? "throttled" : "internal",
      });
      // A THROTTLED response's cost block already lets beforeCall wait out the
      // shortfall; without one there is nothing to pace from, so back off.
      if (!(throttled && cost)) await throttle.backoff(attempt, policy);
      continue;
    }
    if (body.data == null) {
      throw new Error("GraphQL response contained no data.");
    }
    return body.data as TData;
  }

  throw new Error(`${lastMessage} (gave up after ${policy.maxAttempts} attempts)`);
}
