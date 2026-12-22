import { PassThrough } from "node:stream";

import { createReadableStreamFromReadable } from "@react-router/node";
import { isbot } from "isbot";
import { renderToPipeableStream } from "react-dom/server";
import type { AppLoadContext, EntryContext } from "react-router";
import { ServerRouter } from "react-router";

import { logger } from "./lib/logger.server";
import { applyDocumentSecurityHeaders } from "./lib/security-headers";
import { addDocumentResponseHeaders } from "./shopify.server";
import { startWorker } from "./worker/worker.server";

// Start the in-process background worker once when the server module loads.
startWorker();

export const streamTimeout = 5000;

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  _loadContext: AppLoadContext,
) {
  addDocumentResponseHeaders(request, responseHeaders);
  // The package only sets frame-ancestors when the URL has a valid shop;
  // this covers every other document (login form, error pages).
  applyDocumentSecurityHeaders(responseHeaders);
  const userAgent = request.headers.get("user-agent");
  const callbackName = userAgent && isbot(userAgent) ? "onAllReady" : "onShellReady";

  return new Promise((resolve, reject) => {
    let didError = false;

    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={routerContext} url={request.url} />,
      {
        [callbackName]: () => {
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: didError ? 500 : responseStatusCode,
            }),
          );

          pipe(body);
        },
        onShellError(error) {
          reject(error);
        },
        onError(error) {
          didError = true;
          logger.error("unhandled render error", {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      },
    );

    setTimeout(abort, streamTimeout + 1000);
  });
}
