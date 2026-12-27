import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { chooseEncoding, collection } from "../../src/middleware/collection.ts";

const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-collection-"));
const file = path.join(directory, "node-music.v2.json");
const first = JSON.stringify({ tracks: Array(500).fill("the same track") });
after(() => rmSync(directory, { recursive: true, force: true }));

let app: Hono;
beforeEach(() => {
  writeFileSync(file, first);
  app = new Hono();
  app.use("/c", collection(file));
  app.get("/c", (c) => c.text("as it is"));
});
const get = (headers: Record<string, string> = {}, method = "GET") =>
  app.request("/c", { headers, method });
const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

test("the encoding follows what the client takes", () => {
  assert.equal(chooseEncoding("gzip, deflate, br, zstd"), "br");
  assert.equal(chooseEncoding("gzip"), "gzip");
  assert.equal(chooseEncoding("br;q=0, gzip;q=0.5"), "gzip");
  assert.equal(chooseEncoding("*"), "br");
  assert.equal(chooseEncoding("identity"), undefined);
  assert.equal(chooseEncoding(undefined), undefined);
});

test("the collection is compressed, and the same once unpacked", async () => {
  const br = await get({ "Accept-Encoding": "gzip, br" });
  assert.equal(br.headers.get("Content-Encoding"), "br");
  assert.equal(br.headers.get("Content-Type"), "application/json");
  assert.equal(br.headers.get("Vary"), "Accept-Encoding");
  const body = await bytes(br);
  assert.equal(br.headers.get("Content-Length"), String(body.length));
  assert.ok(body.length < first.length / 5);
  assert.equal(brotliDecompressSync(body).toString(), first);
  const gz = await get({ "Accept-Encoding": "gzip" });
  assert.equal(gunzipSync(await bytes(gz)).toString(), first);
});

test("a client without compression, or that asks for a range, gets the file", async () => {
  for (const headers of [{}, { "Accept-Encoding": "br", Range: "bytes=0-9" }]) {
    const response = await get(headers);
    assert.equal(response.headers.get("Content-Encoding"), null);
    assert.equal(await response.text(), "as it is");
  }
});

test("a client that has it gets a 304, until a scan writes it again", async () => {
  const response = await get({ "Accept-Encoding": "br" });
  const etag = response.headers.get("ETag")!;
  const modified = response.headers.get("Last-Modified")!;
  for (const headers of [
    { "If-None-Match": etag },
    { "If-None-Match": `"other", ${etag.replace("W/", "")}` },
    { "If-Modified-Since": modified },
  ] as Record<string, string>[]) {
    const again = await get({ "Accept-Encoding": "br", ...headers });
    assert.equal(again.status, 304);
    assert.equal(again.headers.get("ETag"), etag);
    assert.equal((await bytes(again)).length, 0);
  }
  // the tag goes before the date
  const other = await get({ "If-None-Match": '"other"', "If-Modified-Since": modified });
  assert.equal(other.status, 200);

  const second = first.replace("same", "next");
  writeFileSync(file, second);
  const changed = await get({ "Accept-Encoding": "br", "If-None-Match": etag });
  assert.equal(changed.status, 200);
  assert.equal(brotliDecompressSync(await bytes(changed)).toString(), second);
});

test("HEAD has the headers only, and no collection goes on to the next", async () => {
  const head = await get({ "Accept-Encoding": "br" }, "HEAD");
  assert.equal(head.headers.get("Content-Encoding"), "br");
  assert.equal((await bytes(head)).length, 0);
  rmSync(file);
  const none = await get({ "Accept-Encoding": "br" });
  assert.equal(none.headers.get("ETag"), null);
  assert.equal(await none.text(), "as it is");
});
