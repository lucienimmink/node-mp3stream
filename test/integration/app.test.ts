import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import pkg from "../../package.json" with { type: "json" };

const refreshStoreDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-refresh-api-"));
process.env.REFRESH_TOKEN_DB = path.join(refreshStoreDirectory, "tokens.db");
process.env.USERS_DB = path.join(refreshStoreDirectory, "users.db");
process.env.PLUGINS_DIR = path.join(refreshStoreDirectory, "plugins");
process.env.UPLOADS_DIR = path.join(refreshStoreDirectory, "uploads");
const [{ app }, refreshTokens, jwt, libraryScan, users] = await Promise.all([
  import("../../src/app.ts"),
  import("../../src/auth/refreshTokens.ts"),
  import("../../src/auth/jwt.ts"),
  import("../../src/library/scan.ts"),
  import("../../src/auth/users.ts"),
]);
const { publishSse } = await import("../../src/platform/events.ts");
const { validPluginZip } = await import("../helpers/zip.ts");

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
  delete process.env.USERS_DB;
  delete process.env.PLUGINS_DIR;
  delete process.env.UPLOADS_DIR;
});

test("version is public", async () => {
  const response = await app.request("/version");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=0");
  assert.ok(response.headers.has("Expires"));
  // the version of package.json, so a bump does not break this test
  assert.equal((await response.json()).version, pkg.version);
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

    const proxied = await app.request("/api/media", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Host: "127.0.0.1:16882",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "music.example.org",
      },
      body: JSON.stringify({ path: "Epica\\Album\\track.flac", purpose: "browser" }),
    });
    assert.equal(proxied.status, 201);
    assert.match((await proxied.json()).url, /^https:\/\/music\.example\.org\/api\/media\//);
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
    const lookUp = async () => {
      const response = await app.request(`/image?mbid=${mbid}`, { headers: { Host: "localhost" } });
      return ((await response.json()) as { url: string }).url;
    };
    const { url } = (await lookupResponse.json()) as { url: string };
    assert.match(url, new RegExp(`^//localhost/data/cache/v\\d+/${mbid}\\.png$`));
    assert.equal(await lookUp(), url, "the address stays while the file does");

    for (const address of [url.replace("//localhost", ""), `/data/cache/${mbid}.png`]) {
      const image = await app.request(address);
      assert.equal(image.status, 200, address);
      assert.equal(image.headers.get("Content-Type"), "image/png");
      assert.equal(image.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    }

    // replaced under the same name: another address
    utimesSync(cachePath, new Date(), new Date(Date.now() + 5000));
    assert.notEqual(await lookUp(), url);
  } finally {
    rmSync(cachePath, { force: true });
  }
});

test("artwork lookup gives the thumbnail, unless the art is newer", async () => {
  const mbid = randomUUID();
  const cache = path.join(process.cwd(), "public", "data", "cache");
  const art = path.join(cache, `${mbid}.jpg`);
  const thumbnail = path.join(cache, "400", `${mbid}.webp`);
  const hadFolder = existsSync(path.dirname(thumbnail));
  const lookUp = async () => {
    const response = await app.request(`/image?mbid=${mbid}`, { headers: { Host: "localhost" } });
    return (await response.json()) as { url: string; thumbnail?: string };
  };
  mkdirSync(path.dirname(thumbnail), { recursive: true });
  try {
    writeFileSync(art, "large");
    assert.deepEqual(Object.keys(await lookUp()), ["url"], "there is none yet");

    writeFileSync(thumbnail, "small");
    const made = new Date(Date.now() + 5000);
    utimesSync(thumbnail, made, made);
    const found = await lookUp();
    assert.match(found.url, new RegExp(`/data/cache/v\\d+/${mbid}\\.jpg$`));
    assert.match(
      found.thumbnail ?? "",
      new RegExp(`^//localhost/data/cache/v\\d+/400/${mbid}\\.webp$`)
    );

    const image = await app.request((found.thumbnail ?? "").replace("//localhost", ""));
    assert.equal(image.status, 200);
    assert.equal(await image.text(), "small");
    assert.equal(image.headers.get("Content-Type"), "image/webp");
    assert.equal(image.headers.get("Cache-Control"), "public, max-age=31536000, immutable");

    const replaced = new Date(Date.now() + 10_000);
    utimesSync(art, replaced, replaced);
    assert.equal((await lookUp()).thumbnail, undefined, "of the art before");
  } finally {
    rmSync(art, { force: true });
    rmSync(thumbnail, { force: true });
    if (!hadFolder) rmSync(path.dirname(thumbnail), { recursive: true, force: true });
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
    ["node-music.v2.json", "{}"],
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

    const token = await jwt.generateJwt({ name: "test-user" });
    for (const collectionPath of [
      "/data/node-music.v2.json",
      "/data/node%2Dmusic.v2.json",
      "/data/./node-music.v2.json",
      "/data/cache/../node-music.v2.json",
      "/data/cache/%2e%2e/node-music.v2.json",
      "/%64ata/node-music.v2.json",
    ]) {
      for (const init of [
        {},
        { method: "HEAD" },
        { headers: { Range: "bytes=0-0" } },
        { headers: { "If-None-Match": "*" } },
        { headers: { Authorization: "Bearer not-a-token" } },
      ]) {
        const refused = await app.request(collectionPath, init);
        assert.equal(refused.status, 401, `${collectionPath} ${JSON.stringify(init)}`);
        assert.equal(refused.headers.get("Access-Control-Allow-Origin"), "*");
        assert.equal(refused.headers.get("ETag"), null);
      }
      const jsonResponse = await app.request(collectionPath, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(jsonResponse.status, 200, collectionPath);
      assert.equal(jsonResponse.headers.get("Cache-Control"), "private, max-age=0");
    }
    // a token in the address ends up in logs
    assert.equal((await app.request(`/data/node-music.v2.json?jwt=${token}`)).status, 401);
    // what an app on another site asks first
    const preflight = await app.request("/data/node-music.v2.json", { method: "OPTIONS" });
    assert.equal(preflight.status, 200);
    assert.match(preflight.headers.get("Access-Control-Allow-Headers") ?? "", /Authorization/);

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

test("a MusicBrainz lookup needs a token, and is accepted with one", async () => {
  const unauthorized = await app.request("/lookup", { method: "POST" });
  assert.equal(unauthorized.status, 401);

  const scanDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-lookup-"));
  const previousMusicPath = process.env.MUSICPATH;
  const previousMusicDb = process.env.MUSICDB;
  process.env.MUSICPATH = path.join(scanDirectory, "music");
  process.env.MUSICDB = path.join(scanDirectory, "database");
  // a scan in its lookup pass, which runs until the test ends it
  const fakeScanner = `
    const fs = require("node:fs");
    const path = require("node:path");
    fs.writeFileSync(path.join(process.env.MUSICDB, "progress.txt"), "lookup:10");
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `;
  let finish = () => {};
  try {
    await libraryScan.startLibraryScan({
      checkPython: async () => {},
      spawnScanner: () => {
        const child = spawn(process.execPath, ["-e", fakeScanner], { stdio: ["pipe", "pipe", "pipe"] });
        finish = () => child.stdin?.end();
        return child;
      },
    });
    const deadline = Date.now() + 3000;
    while (libraryScan.getLibraryScanProgress().status !== "looking-up" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(libraryScan.getLibraryScanProgress(), { progress: 10, status: "looking-up" });

    // the scan's own lookup does the work: accepted, and nothing waits
    const token = await jwt.generateJwt({ name: "test-user" });
    const response = await app.request("/lookup", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 202);

    finish();
    while (libraryScan.getLibraryScanProgress().status !== "ready" && Date.now() < deadline + 3000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(libraryScan.getLibraryScanProgress().status, "ready");
  } finally {
    finish();
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    if (previousMusicDb === undefined) delete process.env.MUSICDB;
    else process.env.MUSICDB = previousMusicDb;
    rmSync(scanDirectory, { recursive: true, force: true });
  }
});

test("the lookup's web services are turned off and on, and scans skip those that are off", async () => {
  const unauthorized = await app.request("/api/lookup/services");
  assert.equal(unauthorized.status, 401);

  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-services-"));
  const previous = {
    MUSICPATH: process.env.MUSICPATH,
    MUSICDB: process.env.MUSICDB,
    LISTENBRAINZ_TOKEN: process.env.LISTENBRAINZ_TOKEN,
    LASTFM_API_KEY: process.env.LASTFM_API_KEY,
  };
  process.env.MUSICPATH = path.join(directory, "music");
  process.env.MUSICDB = path.join(directory, "database");
  process.env.LISTENBRAINZ_TOKEN = "token";
  delete process.env.LASTFM_API_KEY;
  try {
    const token = await jwt.generateJwt({ name: "test-user" });
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const services = async (response: Response) => {
      assert.equal(response.status, 200);
      const body = (await response.json()) as { services: { id: string; available: boolean; enabled: boolean }[] };
      return body.services.map(({ id, available, enabled }) => `${id}:${available ? "available" : "unavailable"}:${enabled ? "on" : "off"}`);
    };

    assert.deepEqual(await services(await app.request("/api/lookup/services", { headers })), [
      "listenbrainz:available:on",
      "musicbrainz:available:on",
      "lastfm:unavailable:on",
    ]);
    const put = (body: unknown) =>
      app.request("/api/lookup/services", { method: "PUT", headers, body: JSON.stringify(body) });
    assert.deepEqual(await services(await put({ musicbrainz: false, lastfm: false })), [
      "listenbrainz:available:on",
      "musicbrainz:available:off",
      "lastfm:unavailable:off",
    ]);
    // one not named keeps its choice
    assert.deepEqual(await services(await put({ lastfm: true })), [
      "listenbrainz:available:on",
      "musicbrainz:available:off",
      "lastfm:unavailable:on",
    ]);
    assert.equal((await put({})).status, 400);
    assert.equal((await put({ discogs: false })).status, 400);
    assert.equal((await put({ musicbrainz: "no" })).status, 400);
    // kept in secure, which is never served
    assert.ok(existsSync(path.join(process.env.MUSICDB, "secure", "lookup-services.json")));

    let args: string[] = [];
    await libraryScan.startMusicBrainzLookup({
      checkPython: async () => {},
      spawnScanner: (_executable, scannerArgs) => {
        args = scannerArgs.slice(4);
        return spawn(process.execPath, ["-e", ""], { stdio: ["ignore", "pipe", "pipe"] });
      },
    });
    assert.deepEqual(args, ["--skip", "musicbrainz", "--lookup-only"]);
    const deadline = Date.now() + 3000;
    while (libraryScan.getLibraryScanProgress().status === "looking-up" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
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
  assert.match(response.headers.get("Access-Control-Allow-Methods") ?? "", /\bDELETE\b/);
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
  const cacheLink = path.join(dataDirectory, "cache", `${linkName}.txt`);
  mkdirSync(path.dirname(cacheLink), { recursive: true });
  symlinkSync(path.join(secureDirectory, secretName), cacheLink);
  const thumbnailLink = path.join(dataDirectory, "cache", "400", `${linkName}.txt`);
  const hadThumbnails = existsSync(path.dirname(thumbnailLink));
  mkdirSync(path.dirname(thumbnailLink), { recursive: true });
  symlinkSync(path.join(secureDirectory, secretName), thumbnailLink);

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
      `/data/cache/v1/../../secure/${secretName}`,
      `/data/cache/v1/%2e%2e%2fsecure%2f${secretName}`,
      `/data/cache/v1/${linkName}.txt`,
      `/data/cache/v1/400/../../secure/${secretName}`,
      `/data/cache/v1/400/%2e%2e%2f%2e%2e%2fsecure%2f${secretName}`,
      `/data/cache/v1/400/${linkName}.txt`,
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
    rmSync(cacheLink, { force: true });
    rmSync(thumbnailLink, { force: true });
    if (!hadThumbnails) rmSync(path.dirname(thumbnailLink), { recursive: true, force: true });
  }
});

test("scanner.py's state, lock and lookup progress and the scans to do are never served", async () => {
  const dataDirectory = path.resolve("./public/data");
  mkdirSync(dataDirectory, { recursive: true });
  const createdFixtures: string[] = [];
  const names = [
    ".scanner-state.json",
    ".scanner-state.json.partial",
    ".scanner.lock",
    "lookup-progress.json",
    "lookup-progress.json.partial",
    "scan-pending.json",
  ];
  for (const name of names) {
    const fixturePath = path.join(dataDirectory, name);
    if (!existsSync(fixturePath)) {
      writeFileSync(fixturePath, "{}");
      createdFixtures.push(fixturePath);
    }
  }
  try {
    for (const name of names) {
      for (const attempt of [`/data/${name}`, `/data/${name.toUpperCase()}`, `/data/cache/../${name}`]) {
        const response = await app.request(attempt);
        assert.equal(response.status, 404, `${attempt} must be refused`);
      }
    }
  } finally {
    for (const fixturePath of createdFixtures) rmSync(fixturePath, { force: true });
  }
});

async function pluginRequest(
  pathName: string,
  token: string | undefined,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return app.request(pathName, { ...init, headers });
}

function pluginUpload(zip: Buffer): FormData {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(zip)], "plugin.zip", { type: "application/zip" }));
  return form;
}

test("plugins: list, install, serve, enable, disable and remove", async () => {
  await users.addUser("plugin-owner", "owner-password", true);
  await users.addUser("plugin-listener", "listener-password", false);
  const owner = await jwt.generateJwt({ name: "plugin-owner" });
  const listener = await jwt.generateJwt({ name: "plugin-listener" });

  const sse = await pluginRequest("/stream", owner);
  assert.ok(sse.body);
  const reader = sse.body.getReader();
  try {
    await readSseEvent(reader); // the initial scan progress

    // No token, then an account that may not manage plugins.
    assert.equal((await pluginRequest("/api/plugins", undefined)).status, 401);
    assert.equal((await pluginRequest("/api/plugins", undefined, { method: "POST", body: pluginUpload(validPluginZip()) })).status, 401);
    const forbidden = await pluginRequest("/api/plugins", listener, { method: "POST", body: pluginUpload(validPluginZip()) });
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).error.code, "PLUGIN_FORBIDDEN");

    const emptyList = await pluginRequest("/api/plugins", listener);
    assert.equal(emptyList.status, 200);
    assert.deepEqual(await emptyList.json(), { canManage: false, plugins: [] });

    // Install: new plugins start disabled.
    const installed = await pluginRequest("/api/plugins", owner, { method: "POST", body: pluginUpload(validPluginZip()) });
    assert.equal(installed.status, 201);
    const plugin = await installed.json();
    assert.equal(plugin.enabled, false);
    assert.equal(plugin.baseUrl, "/plugins/lyrics/1.0.0/");
    assert.equal(plugin.manifest.id, "lyrics");
    const installedEvent = await readSseEvent(reader);
    assert.match(installedEvent, /event: plugins\.changed/);
    assert.match(installedEvent, /"data":\{"change":"installed","id":"lyrics","version":"1\.0\.0"\}/);

    const again = await pluginRequest("/api/plugins", owner, { method: "POST", body: pluginUpload(validPluginZip()) });
    assert.equal(again.status, 409);
    assert.equal((await again.json()).error.code, "PLUGIN_ALREADY_INSTALLED");

    const invalid = await pluginRequest("/api/plugins", owner, {
      method: "POST",
      body: pluginUpload(validPluginZip({ id: "Bad Id" }, [{ name: "page.html", data: "" }])),
    });
    assert.equal(invalid.status, 400);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.error.code, "PLUGIN_INVALID");
    assert.ok(invalidBody.error.details.problems.length >= 2);

    assert.equal((await pluginRequest("/plugins/lyrics/1.0.0/lyrics.js", undefined)).status, 404, "disabled plugins are not served");

    const listed = await pluginRequest("/api/plugins", owner);
    const list = await listed.json();
    assert.equal(list.canManage, true);
    assert.equal(list.plugins.length, 1);
    assert.deepEqual(
      await (await pluginRequest("/api/plugins", listener)).json(),
      { canManage: false, plugins: [] },
      "other accounts do not see disabled plugins"
    );

    // Enable.
    assert.equal((await pluginRequest("/api/plugins/lyrics/enabled", listener, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    })).status, 403);
    const enabled = await pluginRequest("/api/plugins/lyrics/enabled", owner, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enabled.status, 200);
    assert.equal((await enabled.json()).enabled, true);
    assert.match(await readSseEvent(reader), /"change":"enabled","id":"lyrics","version":"1\.0\.0"/);
    const listenerList = await (await pluginRequest("/api/plugins", listener)).json();
    assert.equal(listenerList.plugins.length, 1, "other accounts see enabled plugins");
    assert.equal(listenerList.plugins[0].enabled, true);
    assert.equal((await pluginRequest("/api/plugins/nothing/enabled", owner, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    })).status, 404);

    // Serve, without a token.
    const script = await pluginRequest("/plugins/lyrics/1.0.0/lyrics.js", undefined);
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("Content-Type"), "text/javascript");
    assert.equal(script.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(script.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.equal(script.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(await script.text(), /export default function activate/);
    const nested = await pluginRequest("/plugins/lyrics/1.0.0/pages/lyrics-page.js", undefined);
    assert.equal(nested.status, 200);
    const icon = await pluginRequest("/plugins/lyrics/1.0.0/icon.svg", undefined);
    assert.equal(icon.headers.get("Content-Type"), "image/svg+xml");
    assert.equal(icon.headers.get("Content-Security-Policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox");

    for (const attempt of [
      "/plugins/lyrics/9.9.9/lyrics.js",
      "/plugins/unknown/1.0.0/lyrics.js",
      "/plugins/lyrics/1.0.0/missing.js",
      "/plugins/lyrics/1.0.0/%2e%2e/%2e%2e/plugins.json",
      "/plugins/lyrics/1.0.0/..%2f..%2fplugins.json",
      "/plugins/lyrics/1.0.0/pages%5c..%5c..%5c..%5cplugins.json",
      "/data/plugins/plugins.json",
      "/data/plugins/lyrics/1.0.0/lyrics.js",
      "/data/%70lugins/lyrics/1.0.0/lyrics.js",
    ]) {
      assert.equal((await pluginRequest(attempt, undefined)).status, 404, attempt);
    }

    // Disable.
    const disabled = await pluginRequest("/api/plugins/lyrics/enabled", owner, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disabled.status, 200);
    assert.match(await readSseEvent(reader), /"change":"disabled"/);
    assert.equal((await pluginRequest("/plugins/lyrics/1.0.0/lyrics.js", undefined)).status, 404);

    // Remove.
    assert.equal((await pluginRequest("/api/plugins/lyrics", listener, { method: "DELETE" })).status, 403);
    assert.equal((await pluginRequest("/api/plugins/lyrics", undefined, { method: "DELETE" })).status, 401);
    const removed = await pluginRequest("/api/plugins/lyrics", owner, { method: "DELETE" });
    assert.equal(removed.status, 204);
    assert.match(await readSseEvent(reader), /"data":\{"change":"removed","id":"lyrics"\}/);
    assert.equal((await pluginRequest("/api/plugins/lyrics", owner, { method: "DELETE" })).status, 404);

    // The right is read from the database on every request.
    users.setCanManagePlugins("plugin-owner", false);
    assert.equal((await pluginRequest("/api/plugins", owner, { method: "POST", body: pluginUpload(validPluginZip()) })).status, 403);
    assert.equal((await (await pluginRequest("/api/plugins", owner)).json()).canManage, false);
  } finally {
    await reader.cancel();
  }
});

test("uploads need the upload right, resume, and preview before they are saved", async () => {
  const musicRoot = mkdtempSync(path.join(os.tmpdir(), "mp3stream-upload-api-"));
  const previousMusicPath = process.env.MUSICPATH;
  process.env.MUSICPATH = musicRoot;
  try {
    await users.addUser("uploader", "uploader-password", false, true);
    await users.addUser("listener-only", "listener-password", false, false);
    const uploader = await jwt.generateJwt({ name: "uploader" });
    const listener = await jwt.generateJwt({ name: "listener-only" });
    const call = (url: string, token: string | undefined, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return app.request(url, { ...init, headers });
    };
    const json = (body: unknown) => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    assert.equal((await call("/api/uploads", undefined)).status, 401);
    const denied = await (await call("/api/uploads", listener)).json();
    assert.equal(denied.canUpload, false);
    assert.deepEqual(denied.uploads, []);

    const bytes = Buffer.from("OggS fake ogg");
    const sha256 = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
    const files = [{ relativePath: "A/1.ogg", kind: "audio", size: bytes.length, sha256 }];
    assert.equal((await call("/api/uploads", listener, json({ files }))).status, 403);
    assert.equal((await call("/api/uploads", uploader, json({ files: [] }))).status, 400, "the contract wants a file");

    const created = await call("/api/uploads", uploader, json({ files }));
    assert.equal(created.status, 201);
    const upload = await created.json();
    const fileUrl = `/api/uploads/${upload.uploadId}/files/${upload.files[0].fileId}`;

    const first = await call(fileUrl, uploader, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes 0-3/${bytes.length}` },
      body: bytes.subarray(0, 4),
    });
    assert.equal(first.status, 200);
    const head = await call(fileUrl, uploader, { method: "HEAD" });
    assert.equal(head.headers.get("Upload-Offset"), "4");
    const rest = await call(fileUrl, uploader, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` },
      body: bytes.subarray(4),
    });
    assert.equal(rest.status, 200);
    assert.equal((await rest.json()).received, bytes.length);

    const listed = await (await call("/api/uploads", uploader)).json();
    assert.equal(listed.canUpload, true);
    assert.equal(listed.uploads.length, 1);
    assert.equal((await call(`/api/uploads/${upload.uploadId}`, listener, { method: "DELETE" })).status, 403);

    const scheme = await (await call("/api/uploads/naming-scheme", listener)).json();
    assert.equal(scheme.tracks, scheme.defaults.tracks);
    const badScheme = await call("/api/uploads/naming-scheme", uploader, {
      ...json({ tracks: "$nope()", singleFile: "%album%" }),
      method: "PUT",
    });
    assert.equal(badScheme.status, 400);
    assert.equal((await badScheme.json()).error.code, "UPLOAD_INVALID");

    assert.equal((await call(`/api/uploads/${upload.uploadId}`, uploader, { method: "DELETE" })).status, 204);
    assert.equal((await call(fileUrl, uploader, { method: "HEAD" })).status, 404);
  } finally {
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    rmSync(musicRoot, { recursive: true, force: true });
  }
});

test("without a collector, telemetry is off", async () => {
  const headers = {
    Authorization: `Bearer ${await jwt.generateJwt({ name: "test-user" })}`,
    "Content-Type": "application/json",
  };
  const status = await app.request("/api/telemetry", { headers });
  assert.deepEqual(await status.json(), { enabled: false });
  const report = await app.request("/api/telemetry", { method: "POST", headers, body: "{}" });
  assert.equal(report.status, 404);
  assert.equal((await app.request("/api/telemetry")).status, 401);
});
