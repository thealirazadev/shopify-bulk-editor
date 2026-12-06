import { describe, expect, it } from "vitest";

import { readMultipartForm, UploadTooLargeError } from "./upload.server";

function upload(body: string, size = 1024) {
  const form = new FormData();
  form.set("file", new File([body.padEnd(size, "x")], "products.csv", { type: "text/csv" }));

  return new Request("https://example.com/app/import", { method: "POST", body: form });
}

describe("readMultipartForm", () => {
  it("returns the parsed form when the file fits", async () => {
    const form = await readMultipartForm(upload("handle,title\n", 100), 1024);
    const file = form.get("file");

    expect(file).toBeInstanceOf(File);
    expect((file as File).name).toBe("products.csv");
    expect((file as File).size).toBe(100);
  });

  it("rejects a file over the cap even when the body fits the overhead", async () => {
    await expect(readMultipartForm(upload("", 2048), 1024)).rejects.toBeInstanceOf(
      UploadTooLargeError,
    );
  });

  it("stops reading a body that runs past the cap", async () => {
    await expect(readMultipartForm(upload("", 200 * 1024), 1024)).rejects.toBeInstanceOf(
      UploadTooLargeError,
    );
  });

  it("rejects early on a declared content-length over the cap", async () => {
    const request = new Request("https://example.com/app/import", {
      method: "POST",
      body: "x",
      headers: { "content-length": String(10 * 1024 * 1024), "content-type": "text/plain" },
    });

    await expect(readMultipartForm(request, 1024)).rejects.toBeInstanceOf(UploadTooLargeError);
  });
});
