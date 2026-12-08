import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MalformedUploadError, receiveUpload } from "@/lib/upload";

const tempDir = mkdtempSync(path.join(tmpdir(), "importline-upload-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

const BOUNDARY = "----uploadunit";
const CHUNK = Buffer.alloc(64 * 1024, "x");

/** A request whose body is `head`, then `repeat` filler chunks, then `tail`; counts bytes read. */
function streamingRequest(head: string, repeat: number, tail = "") {
  const read = { bytes: 0 };
  let sent = -1;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      let chunk: Buffer;
      if (sent === -1) chunk = Buffer.from(head);
      else if (sent < repeat) chunk = CHUNK;
      else if (sent === repeat && tail !== "") chunk = Buffer.from(tail);
      else {
        controller.close();
        return;
      }
      sent += 1;
      read.bytes += chunk.length;
      controller.enqueue(new Uint8Array(chunk));
    },
  });
  const request = new Request("http://localhost/api/imports", {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
    body,
    duplex: "half",
  } as RequestInit);
  return { request, read };
}

const LIMIT = 4 * 1024 * 1024;

describe("receiveUpload memory bounds", () => {
  it("rejects a body that never reaches its opening boundary without buffering it", async () => {
    const { request, read } = streamingRequest("", 256); // 16 MB with no boundary at all
    await expect(receiveUpload(request, { tempDir, maxBytes: LIMIT })).rejects.toBeInstanceOf(
      MalformedUploadError,
    );
    expect(read.bytes).toBeLessThan(1024 * 1024);
  });

  it("rejects an unbounded number of form fields", async () => {
    const fields = Array.from(
      { length: 1000 },
      (_, i) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="f${i}"\r\n\r\nvalue\r\n`,
    ).join("");
    const { request } = streamingRequest(fields, 0, `--${BOUNDARY}--\r\n`);
    await expect(receiveUpload(request, { tempDir, maxBytes: LIMIT })).rejects.toBeInstanceOf(
      MalformedUploadError,
    );
  });

  it("stops reading once the closing boundary has arrived", async () => {
    const head =
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\n\r\n` +
      `sku,name\r\nA,B\r\n--${BOUNDARY}--\r\n`;
    const { request, read } = streamingRequest(head, 256); // 16 MB epilogue
    const upload = await receiveUpload(request, { tempDir, maxBytes: LIMIT });
    expect(upload.file?.sizeBytes).toBe("sku,name\r\nA,B".length);
    expect(read.bytes).toBeLessThan(1024 * 1024);
  });
});
