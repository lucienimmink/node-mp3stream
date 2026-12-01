import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const refreshStoreDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-refresh-api-"));
process.env.REFRESH_TOKEN_DB = path.join(refreshStoreDirectory, "tokens.db");
const [{ app }, refreshTokens, jwt] = await Promise.all([
  import("../../src/app.ts"),
  import("../../src/modules/refreshTokens.ts"),
  import("../../src/modules/jwt.ts"),
]);

after(() => {
  refreshTokens.closeRefreshTokenStore();
  rmSync(refreshStoreDirectory, { recursive: true, force: true });
  delete process.env.REFRESH_TOKEN_DB;
});

test("version is public", async () => {
  const response = await app.request("/version");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).version, "5.11.0");
});

test("legacy jwt query parameter is rejected", async () => {
  const response = await app.request("/login?jwt=legacy");
  assert.equal(response.status, 401);
});

test("missing bearer token is rejected", async () => {
  const response = await app.request("/login");
  assert.equal(response.status, 401);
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

test("private-network preflight is allowed for configured origins", async () => {
  const response = await app.request("/version", {
    method: "OPTIONS",
    headers: {
      Origin: "https://www.jsmusicdb.com",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Private-Network": "true",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://www.jsmusicdb.com");
  assert.equal(response.headers.get("Access-Control-Allow-Private-Network"), "true");
});
