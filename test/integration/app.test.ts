import test from "node:test";
import assert from "node:assert/strict";
import { app } from "../../src/app.ts";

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
