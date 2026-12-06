// Multipart parsing with a hard byte cap. React Router 7 dropped Remix's upload
// handlers, and request.formData() alone would buffer any body size, so the
// stream is read up to the cap before the platform parser sees it.

/** Room for multipart boundaries and part headers on top of the file itself. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export class UploadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Upload exceeds ${maxBytes} bytes`);
    this.name = "UploadTooLargeError";
  }
}

export async function readMultipartForm(request: Request, maxFileBytes: number): Promise<FormData> {
  const maxBodyBytes = maxFileBytes + MULTIPART_OVERHEAD_BYTES;

  if (Number(request.headers.get("content-length") ?? 0) > maxBodyBytes) {
    throw new UploadTooLargeError(maxFileBytes);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;

  if (request.body) {
    const reader = request.body.getReader();

    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      total += next.value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel();
        throw new UploadTooLargeError(maxFileBytes);
      }
      chunks.push(next.value);
    }
  }

  const form = await new Response(new Blob(chunks), {
    headers: { "content-type": request.headers.get("content-type") ?? "" },
  }).formData();

  for (const value of form.values()) {
    if (value instanceof File && value.size > maxFileBytes) {
      throw new UploadTooLargeError(maxFileBytes);
    }
  }

  return form;
}
