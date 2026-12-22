// Canceling a job from the job page (routes/app.jobs.$id.tsx). Test files cannot
// live in app/routes, where every module must be a route.

import type { PrismaClient } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setupTestDb } from "./worker/test-db";

const SHOP = "cancel.myshopify.com";
const queries: string[] = [];

vi.mock("~/shopify.server", () => ({
  authenticate: {
    admin: async () => ({
      session: { shop: SHOP },
      admin: {
        graphql: async (query: string) => {
          queries.push(query);
          return {
            json: async () => ({
              data: {
                bulkOperationCancel: {
                  bulkOperation: { id: "gid://shopify/BulkOperation/1", status: "CANCELING" },
                  userErrors: [],
                },
              },
            }),
          };
        },
      },
    }),
  },
  unauthenticated: {},
}));

let db: PrismaClient;
let cleanup: () => Promise<void>;
let action: (args: ActionFunctionArgs) => Promise<unknown>;

beforeAll(async () => {
  const setup = await setupTestDb();
  db = setup.db;
  cleanup = setup.cleanup;
  ({ action } = await import("./routes/app.jobs.$id"));
});

afterAll(async () => {
  await cleanup();
});

beforeEach(() => {
  queries.length = 0;
});

function cancel(id: string): Promise<unknown> {
  const body = new FormData();
  body.set("intent", "cancel");
  return action({
    request: new Request(`https://app.test/app/jobs/${id}`, { method: "POST", body }),
    params: { id },
    context: {},
  } as unknown as ActionFunctionArgs);
}

describe("cancel", () => {
  it("stops a running export's bulk query at Shopify", async () => {
    const job = await db.job.create({
      data: {
        shop: SHOP,
        type: "export",
        status: "running",
        bulkOperationGid: "gid://shopify/BulkOperation/1",
      },
    });

    await cancel(job.id);

    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("canceled");
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("bulkOperationCancel");
  });

  it("calls Shopify for nothing when the job is not an export", async () => {
    const job = await db.job.create({
      data: { shop: SHOP, type: "edit", status: "running" },
    });

    await cancel(job.id);

    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("canceled");
    expect(queries).toHaveLength(0);
  });

  it("leaves a finished export and its operation alone", async () => {
    const job = await db.job.create({
      data: {
        shop: SHOP,
        type: "export",
        status: "completed",
        bulkOperationGid: "gid://shopify/BulkOperation/2",
      },
    });

    await cancel(job.id);

    expect((await db.job.findUnique({ where: { id: job.id } }))?.status).toBe("completed");
    expect(queries).toHaveLength(0);
  });
});
