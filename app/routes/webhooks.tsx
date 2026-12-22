import type { ActionFunctionArgs } from "react-router";

import db from "~/db.server";
import { logger } from "~/lib/logger.server";
import { redactShopData } from "~/lib/shop-redact.server";
import {
  actionForTopic,
  bulkOperationGidFromPayload,
  payloadMatchesShop,
  scopeFromPayload,
} from "~/lib/webhook-topics";
import { authenticate } from "~/shopify.server";
import { completeExportByGid } from "~/worker/export.server";

const ACTIVE_JOB_STATUSES = ["queued", "running", "staging", "staged", "draft"];

// Single endpoint for every registered webhook topic. authenticate.webhook
// verifies the HMAC signature before this runs; an invalid signature never
// reaches the dispatch logic below (the package returns 401 itself).
export async function action({ request }: ActionFunctionArgs) {
  const { topic, shop, payload } = await authenticate.webhook(request);

  const webhookAction = actionForTopic(topic);

  logger.info("webhook received", { shop, topic });

  if (!payloadMatchesShop(webhookAction, payload, shop)) {
    // Retrying cannot change a signed body, so acknowledge and do nothing.
    logger.warn("webhook shop does not match its payload; ignored", { shop, topic });

    return new Response(null, { status: 200 });
  }

  try {
    switch (webhookAction) {
      case "uninstall": {
        await db.session.deleteMany({ where: { shop } });
        await db.job.updateMany({
          where: { shop, status: { in: ACTIVE_JOB_STATUSES } },
          data: { status: "canceled" },
        });
        logger.info("cleaned up after uninstall", { shop, topic });
        break;
      }

      case "update-scope": {
        const scope = scopeFromPayload(payload);

        if (scope === null) {
          logger.warn("scopes update without a current scope list; ignored", { shop, topic });
          break;
        }

        await db.session.updateMany({ where: { shop }, data: { scope } });
        break;
      }

      case "bulk-finish": {
        const gid = bulkOperationGidFromPayload(payload);
        if (gid) {
          // Completing an export downloads the whole result and writes the CSV,
          // which for a large catalogue takes longer than the 5 seconds Shopify
          // waits for an answer; a slow answer counts as a failed delivery and
          // is retried. Answer now and finish in the background. If this
          // process dies first, the worker's export poller completes the job.
          void completeExportByGid(shop, gid).catch((error: unknown) => {
            logger.error("export completion from webhook failed", {
              shop,
              topic,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
        logger.info("bulk operation finished webhook handled", { shop, topic });
        break;
      }

      case "acknowledge-data-request":
      case "acknowledge-customer-redact": {
        // No customer PII stored by this app; acknowledge the request.
        logger.info("compliance topic acknowledged", { shop, topic });
        break;
      }

      case "shop-redact": {
        const removed = await redactShopData(db, shop);
        logger.info("deleted all shop data", { shop, topic, ...removed });
        break;
      }

      default: {
        logger.warn("unhandled webhook topic acknowledged", { shop, topic });
      }
    }

    return new Response(null, { status: 200 });
  } catch (error) {
    logger.error("webhook processing failed", {
      shop,
      topic,
      error: error instanceof Error ? error.message : String(error),
    });

    return Response.json({ error: "processing failed" }, { status: 500 });
  }
}
