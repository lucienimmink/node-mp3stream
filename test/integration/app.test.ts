import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const refreshStoreDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-refresh-api-"));
process.env.REFRESH_TOKEN_DB = path.join(refreshStoreDirectory, "tokens.db");
const [{ app }, refreshTokens, jwt, libraryScan] = await Promise.all([
  import("../../src/app.ts"),
  import("../../src/modules/refreshTokens.ts"),
  import("../../src/modules/jwt.ts"),
  import("../../src/modules/libraryScan.ts"),
]);
const { publishSse } = await import("../../src/modules/sseClients.ts");

async function readSseEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<string> {
  const decoder = new TextDecoder();
  let event = "";
  while (!event.includes("\n\n")) {
    let timer: NodeJS.Timeout;
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out waiting for an SSE event")),
          3000
        );
      }),
    ]).finally(() => clearTimeout(timer));
    if (result.done) throw new Error("SSE stream closed before sending an event");
    event += decoder.decode(result.value, { stream: true });
  }
  return event;
}

after(() => {
  refreshTokens.closeRefreshTokenStore();
  rmSync(refreshStoreDirectory, { recursive: true, force: true });
  delete process.env.REFRESH_TOKEN_DB;
});

test("version is public", async () => {
  const response = await app.request("/version");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=0");
  assert.ok(response.headers.has("Expires"));
  assert.equal((await response.json()).version, "6.0.1");
});

test("legacy jwt query parameter is rejected", async () => {
  const response = await app.request("/login?jwt=legacy");
  assert.equal(response.status, 401);
});

test("missing bearer token is rejected", async () => {
  const response = await app.request("/login");
  assert.equal(response.status, 401);
});

test("media resource accepts a Windows-style library path", async () => {
  const musicRoot = mkdtempSync(path.join(os.tmpdir(), "mp3stream-media-api-"));
  const previousMusicPath = process.env.MUSICPATH;
  const filePath = path.join(musicRoot, "Epica", "Album", "track.flac");
  process.env.MUSICPATH = musicRoot;

  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "media");
    const token = await jwt.generateJwt({ name: "test-user" });
    const response = await app.request("/api/media", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: "Epica\\Album\\track.flac",
        purpose: "browser",
      }),
    });

    assert.equal(response.status, 201);
    assert.match((await response.json()).url, /\/api\/media\/[A-Za-z0-9_-]+$/);
  } finally {
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    rmSync(musicRoot, { recursive: true, force: true });
  }
});

test("proxy route rejects restricted targets without returning 501", async () => {
  const token = await jwt.generateJwt({ name: "test-user" });
  const remote = encodeURIComponent("http://127.0.0.1/private");
  const response = await app.request(`/proxy?remote=${remote}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=0");
  assert.ok(response.headers.has("Expires"));
});

test("artwork upload makes an MBID-addressable cache entry", async () => {
  const mbid = randomUUID();
  const cachePath = path.join(process.cwd(), "public", "data", "cache", `${mbid}.png`);
  const token = await jwt.generateJwt({ name: "test-user" });
  const form = new FormData();
  form.append(
    "file",
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], `${mbid}.png`, {
      type: "image/png",
    })
  );

  try {
    const uploadResponse = await app.request("/image", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    assert.equal(uploadResponse.status, 201);
    assert.deepEqual(await uploadResponse.json(), { cachename: `${mbid}.png` });

    const lookupResponse = await app.request(`/image?mbid=${mbid}`, {
      headers: { Host: "localhost" },
    });
    assert.equal(lookupResponse.status, 200);
    assert.equal(
      (await lookupResponse.json()).url,
      `//localhost/data/cache/${mbid}.png`
    );
  } finally {
    rmSync(cachePath, { force: true });
  }
});

test("artwork lookup returns 404 when an MBID is not cached", async () => {
  const response = await app.request(`/image?mbid=${randomUUID()}`);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("static artwork and JSON files have appropriate cache headers", async () => {
  const imageName = `${randomUUID()}.jpg`;
  const dataDirectory = path.join(process.cwd(), "public", "data");
  const imagePath = path.join(dataDirectory, "cache", imageName);
  mkdirSync(path.dirname(imagePath), { recursive: true });
  writeFileSync(imagePath, "image");

  // These files are gitignored, so they are absent on a clean checkout (CI).
  // Create them only when missing and remove only what this test created.
  const createdFixtures: string[] = [];
  for (const [name, content] of [
    ["node-music.json", "{}"],
    ["progress.txt", "0"],
  ] as const) {
    const fixturePath = path.join(dataDirectory, name);
    if (!existsSync(fixturePath)) {
      writeFileSync(fixturePath, content);
      createdFixtures.push(fixturePath);
    }
  }

  try {
    const imageResponse = await app.request(`/data/cache/${imageName}`);
    assert.equal(imageResponse.status, 200);
    assert.equal(
      imageResponse.headers.get("Cache-Control"),
      "public, max-age=31536000, immutable"
    );
    assert.ok(
      Date.parse(imageResponse.headers.get("Expires") ?? "") >
        Date.now() + 364 * 24 * 60 * 60 * 1000
    );

    const jsonResponse = await app.request("/data/node-music.json");
    assert.equal(jsonResponse.status, 200);
    assert.equal(jsonResponse.headers.get("Cache-Control"), "public, max-age=0");
    assert.ok(jsonResponse.headers.has("Expires"));

    const progressResponse = await app.request("/data/progress.txt");
    assert.equal(progressResponse.status, 200);
    assert.equal(progressResponse.headers.get("Cache-Control"), "public, max-age=0");
    assert.ok(progressResponse.headers.has("Expires"));
  } finally {
    rmSync(imagePath, { force: true });
    for (const fixturePath of createdFixtures) rmSync(fixturePath, { force: true });
  }
});

test("rescan is not accepted when scanner configuration is missing", async () => {
  const originalMusicPath = process.env.MUSICPATH;
  const originalMusicDb = process.env.MUSICDB;
  delete process.env.MUSICPATH;
  delete process.env.MUSICDB;
  try {
    const token = await jwt.generateJwt({ name: "test-user" });
    const response = await app.request("/rescan", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 500);
  } finally {
    if (originalMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = originalMusicPath;
    if (originalMusicDb === undefined) delete process.env.MUSICDB;
    else process.env.MUSICDB = originalMusicDb;
  }
});

test("SSE sends initial progress and broadcasts named progress events", async () => {
  const token = await jwt.generateJwt({ name: "test-user" });
  const response = await app.request("/stream", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  assert.equal(response.headers.get("Content-Type"), "text/event-stream");
  assert.equal(response.headers.get("Connection"), null);
  assert.equal(response.headers.get("Transfer-Encoding"), null);
  assert.equal(response.headers.get("X-Accel-Buffering"), "no");

  const reader = response.body.getReader();
  try {
    const initialEvent = await readSseEvent(reader);
    assert.match(initialEvent, /event: library\.scan-progress/);
    assert.match(initialEvent, /"status":"(?:ready|scanning|error)"/);

    await publishSse("library.scan-progress", {
      progress: "42",
      status: "scanning",
    });
    const progressEvent = await readSseEvent(reader);
    assert.match(progressEvent, /event: library\.scan-progress/);
    assert.match(progressEvent, /"progress":"42"/);
    assert.match(progressEvent, /"eventId":"\d+"/);

    const scanDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-sse-scan-"));
    const previousMusicPath = process.env.MUSICPATH;
    const previousMusicDb = process.env.MUSICDB;
    process.env.MUSICPATH = path.join(scanDirectory, "music");
    process.env.MUSICDB = path.join(scanDirectory, "database");
    const fakeScanner = `
      const fs = require("node:fs");
      const path = require("node:path");
      fs.writeFileSync(path.join(process.env.MUSICDB, "progress.txt"), "100");
    `;
    try {
      await libraryScan.startLibraryScan({
        checkPython: async () => {},
        spawnScanner: () =>
          spawn(process.execPath, ["-e", fakeScanner], {
            stdio: ["ignore", "pipe", "pipe"],
          }),
      });

      const scanningEvent = await readSseEvent(reader);
      assert.match(scanningEvent, /"status":"scanning"/);
      const readyEvent = await readSseEvent(reader);
      assert.match(readyEvent, /"progress":"100"/);
      assert.match(readyEvent, /"status":"ready"/);
    } finally {
      if (previousMusicPath === undefined) delete process.env.MUSICPATH;
      else process.env.MUSICPATH = previousMusicPath;
      if (previousMusicDb === undefined) delete process.env.MUSICDB;
      else process.env.MUSICDB = previousMusicDb;
      rmSync(scanDirectory, { recursive: true, force: true });
    }
  } finally {
    await reader.cancel();
  }
});

test("refresh endpoint rejects an unknown refresh token", async () => {
  const response = await app.request("/refresh-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: "invalid-token" }),
  });
  assert.equal(response.status, 401);
});

test("refresh endpoint returns a new JWT and rotates the refresh token", async () => {
  const oldRefreshToken = refreshTokens.issueRefreshToken("test-user");
  const response = await app.request("/refresh-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: oldRefreshToken }),
  });
  assert.equal(response.status, 200);
  const tokens = await response.json() as { jwt: string; refreshToken: string };
  assert.equal(await jwt.validateJwt(tokens.jwt), true);
  assert.notEqual(tokens.refreshToken, oldRefreshToken);

  const reuseResponse = await app.request("/refresh-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: oldRefreshToken }),
  });
  assert.equal(reuseResponse.status, 401);
});

test("CORS allows requests from all origins", async () => {
  const response = await app.request("/version", {
    method: "OPTIONS",
    headers: {
      Origin: "https://unlisted.example",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Private-Network": "true",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(response.headers.get("Access-Control-Allow-Private-Network"), "true");

  const getResponse = await app.request("/version", {
    headers: { Origin: "https://another-unlisted.example" },
  });
  assert.equal(getResponse.status, 200);
  assert.equal(getResponse.headers.get("Access-Control-Allow-Origin"), "*");
});

test("files in public/data/secure can never be fetched over HTTP", async () => {
  const secureDirectory = path.resolve("./public/data/secure");
  const dataDirectory = path.resolve("./public/data");
  const id = randomUUID();
  const secretName = `test-secret-${id}.txt`;
  const publicName = `test-public-${id}.txt`;
  const linkName = `test-link-${id}`;
  mkdirSync(secureDirectory, { recursive: true });
  writeFileSync(path.join(secureDirectory, secretName), "top secret");
  writeFileSync(path.join(dataDirectory, publicName), "public");
  symlinkSync(secureDirectory, path.join(dataDirectory, linkName), "dir");

  try {
    const control = await app.request(`/data/${publicName}`);
    assert.equal(control.status, 200, "ordinary public files are still served");

    const attempts = [
      `/data/secure/${secretName}`,
      "/data/secure",
      "/data/secure/",
      "/data/secure/jwt-secret",
      "/data/secure/users.db",
      `/data/SECURE/${secretName}`,
      `/data/%73ecure/${secretName}`,
      `/data%2Fsecure%2F${secretName}`,
      `/data/%2573ecure/${secretName}`,
      `/data/cache/../secure/${secretName}`,
      `/data/cache/%2e%2e/secure/${secretName}`,
      `/data/secure\\${secretName}`,
      `/data//secure/${secretName}`,
      `/data/./secure/${secretName}`,
      `/data/${linkName}/${secretName}`,
    ];
    for (const attempt of attempts) {
      for (const method of ["GET", "HEAD"]) {
        const response = await app.request(attempt, { method });
        assert.equal(response.status, 404, `${method} ${attempt} must be refused`);
        if (method === "GET") assert.doesNotMatch(await response.text(), /top secret/);
      }
    }
  } finally {
    rmSync(path.join(secureDirectory, secretName), { force: true });
    rmSync(path.join(dataDirectory, publicName), { force: true });
    rmSync(path.join(dataDirectory, linkName), { force: true });
  }
});
