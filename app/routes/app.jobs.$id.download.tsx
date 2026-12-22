import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";

import type { LoaderFunctionArgs } from "react-router";

import db from "~/db.server";
import { exportFilePath } from "~/lib/export-files.server";
import { logger } from "~/lib/logger.server";
import { authenticate } from "~/shopify.server";

// Authenticated resource route that streams a finished export CSV. The storage
// directory is never web-exposed directly; downloads only happen here.
export async function loader({ request, params }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const job = await db.job.findFirst({
    where: { id: params.id, shop: session.shop, type: "export" },
  });

  if (!job || !job.resultPath) {
    throw new Response("Export not available.", { status: 404 });
  }

  // The file is read from the path derived from the job id, the same one the
  // export wrote and the cleanup deletes, rather than from the stored string.
  // It is streamed: a large catalogue's CSV runs to tens of megabytes, and
  // reading it whole into memory for every download is not needed.
  const path = exportFilePath(job.id);
  try {
    const { size } = await stat(path);
    const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
    return new Response(body, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Length": String(size),
        "Content-Disposition": `attachment; filename="products-export-${job.id}.csv"`,
      },
    });
  } catch (error) {
    logger.warn("export download unavailable", {
      shop: session.shop,
      jobId: job.id,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new Response("This export is no longer available.", { status: 404 });
  }
}
