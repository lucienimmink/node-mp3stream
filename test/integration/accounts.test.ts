import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-accounts-"));
process.env.REFRESH_TOKEN_DB = path.join(directory, "tokens.db");
process.env.USERS_DB = path.join(directory, "users.db");
process.env.JWT_SECRET = "a-secret-for-the-account-tests-0123456789";

// The refresh tokens as an earlier version left them, without a session version.
const earlier = new DatabaseSync(process.env.REFRESH_TOKEN_DB);
earlier.exec("CREATE TABLE refresh_tokens (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at INTEGER NOT NULL)");
const { createHash } = await import("node:crypto");
const earlierToken = "a-token-from-before";
earlier
  .prepare("INSERT INTO refresh_tokens VALUES (?, ?, ?)")
  .run(createHash("sha256").update(earlierToken).digest("hex"), "earlier", Date.now() + 60_000);
earlier.close();

const [{ app }, refreshTokens, users, jwt] = await Promise.all([
  import("../../src/app.ts"),
  import("../../src/auth/refreshTokens.ts"),
  import("../../src/auth/users.ts"),
  import("../../src/auth/jwt.ts"),
]);

after(() => {
  refreshTokens.closeRefreshTokenStore();
  rmSync(directory, { recursive: true, force: true });
  for (const name of ["REFRESH_TOKEN_DB", "USERS_DB", "JWT_SECRET"]) delete process.env[name];
});

async function signedIn(name: string) {
  const version = users.sessionVersion(name);
  return {
    jwt: await jwt.generateJwt({ name, sessionVersion: version }),
    refreshToken: refreshTokens.issueRefreshToken(name, version),
  };
}
const login = async (token: string) => (await app.request("/login", { headers: { Authorization: `Bearer ${token}` } })).status;
const refresh = (refreshToken: string) =>
  app.request("/refresh-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken }),
  });

test("sessions from before this version keep working, until they are ended", async () => {
  await users.addUser("earlier", "password-1", false);
  const token = await jwt.generateJwt({ name: "earlier" });
  assert.equal(await login(token), 200);
  const answer = await refresh(earlierToken);
  assert.equal(answer.status, 200);
  const next = (await answer.json()) as { jwt: string; refreshToken: string };
  assert.equal(await login(next.jwt), 200);
  users.endSessions("earlier");
  assert.equal(await login(token), 401);
  assert.equal(await login(next.jwt), 401);
  assert.equal((await refresh(next.refreshToken)).status, 401);
});

test("another password ends the sessions of that account only", async () => {
  await users.addUser("anna", "password-1", false);
  await users.addUser("ben", "password-1", false);
  const anna = await signedIn("anna");
  const ben = await signedIn("ben");
  await users.setPassword("anna", "password-2");
  assert.equal(await users.checkUser("anna", "password-1"), false);
  assert.equal(await users.checkUser("anna", "password-2"), true);
  assert.equal(await login(anna.jwt), 401);
  assert.equal((await refresh(anna.refreshToken)).status, 401);
  assert.equal(await login(ben.jwt), 200);
  assert.equal((await refresh(ben.refreshToken)).status, 200);
  assert.equal(await login((await signedIn("anna")).jwt), 200);
});

test("sessions of a removed account do not come back with a new account of that name", async () => {
  await users.addUser("carl", "password-1", true, true);
  const before = await signedIn("carl");
  users.removeUser("carl");
  assert.equal(users.hasUser("carl"), false);
  assert.equal(await users.checkUser("carl", "password-1"), false);
  assert.equal(await login(before.jwt), 401);
  await users.addUser("carl", "password-2", false);
  assert.equal(await login(before.jwt), 401);
  assert.equal((await refresh(before.refreshToken)).status, 401);
  assert.equal(users.canUpload("carl"), false);
  assert.equal(await login((await signedIn("carl")).jwt), 200);
});

test("an unknown account is an error, and leaves nothing behind", async () => {
  assert.throws(() => users.endSessions("nobody"), users.UserNotFoundError);
  assert.throws(() => users.removeUser("nobody"), users.UserNotFoundError);
  await assert.rejects(users.setPassword("nobody", "password-1"), users.UserNotFoundError);
  assert.equal(users.sessionVersion("nobody"), 0);
});

test("an open event stream closes once the account is signed out", async (t) => {
  await users.addUser("dora", "password-1", false);
  const { jwt: token } = await signedIn("dora");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const response = await app.request("/stream", { headers: { Authorization: `Bearer ${token}` } });
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  t.mock.timers.tick(15_000);
  assert.match(new TextDecoder().decode((await reader.read()).value), /keep-alive/);
  users.endSessions("dora");
  t.mock.timers.tick(15_000);
  assert.equal((await reader.read()).done, true);
});

test("the command line signs an account out while the server runs", async () => {
  await users.addUser("emma", "password-1", false);
  const { jwt: token, refreshToken } = await signedIn("emma");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../../src/cli/users.ts", import.meta.url)), ...args], {
      env: process.env,
      encoding: "utf8",
    });
  const done = run("signout", "emma");
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /emma has to sign in again/);
  assert.equal(await login(token), 401);
  assert.equal((await refresh(refreshToken)).status, 401);
  for (const command of ["signout", "password", "remove"]) {
    const unknown = run(command, "nobody");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /There is no account named nobody/);
  }
});
