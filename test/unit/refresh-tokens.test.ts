import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RefreshTokenStore } from "../../src/modules/refreshTokens.ts";

test("refresh tokens rotate once and remain durable", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-refresh-"));
  const databasePath = path.join(directory, "tokens.db");
  let store = new RefreshTokenStore(databasePath);
  const initial = store.issue("alice");
  store.close();

  store = new RefreshTokenStore(databasePath);
  const rotated = store.rotate(initial);
  assert.equal(rotated?.username, "alice");
  assert.ok(rotated?.refreshToken);
  assert.equal(store.rotate(initial), null);
  assert.equal(store.rotate(rotated.refreshToken)?.username, "alice");
  store.close();

  rmSync(directory, { recursive: true, force: true });
});
