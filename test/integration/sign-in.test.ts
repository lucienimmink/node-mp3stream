import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import bcrypt from "bcryptjs";

const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-sign-in-"));
// The sign-in key pair is made in the working folder: here, not in the one of this repository.
const workingFolder = process.cwd();
process.chdir(directory);
process.env.REFRESH_TOKEN_DB = path.join(directory, "tokens.db");
process.env.USERS_DB = path.join(directory, "users.db");
const [{ app }, refreshTokens, users, { maxPerAddress, maxPerAccount }] = await Promise.all([
  import("../../src/app.ts"),
  import("../../src/auth/refreshTokens.ts"),
  import("../../src/auth/users.ts"),
  import("../../src/auth/signInLimit.ts"),
]);

after(() => {
  refreshTokens.closeRefreshTokenStore();
  process.chdir(workingFolder);
  rmSync(directory, { recursive: true, force: true });
  delete process.env.REFRESH_TOKEN_DB;
  delete process.env.USERS_DB;
});

/** A sign-in that cannot be decrypted: it fails before the account is looked at. */
const signIn = (remoteAddress: string, forwardedFor?: string) =>
  app.request(
    "/authenticate",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(forwardedFor && { "X-Forwarded-For": forwardedFor }) },
      body: JSON.stringify({ encryptedPayload: "AAAA" }),
    },
    { incoming: { socket: { remoteAddress } } }
  );

test("failed sign-ins from one address are refused after a while, also when made at once", async () => {
  const answers = await Promise.all(Array.from({ length: maxPerAddress + 5 }, () => signIn("203.0.113.10")));
  assert.equal(answers.filter(({ status }) => status === 401).length, maxPerAddress);
  const refused = answers.find(({ status }) => status === 429)!;
  assert.ok(Number(refused.headers.get("Retry-After")) > 0);
  assert.equal((await refused.json()).error.code, "TOO_MANY_SIGN_INS");
  assert.equal((await signIn("203.0.113.11")).status, 401);
});

test("behind a proxy the address it adds counts, not one the client made up", async () => {
  for (let i = 0; i < maxPerAddress; i++) await signIn("::ffff:172.17.0.1", `198.51.100.${i}, 203.0.113.20`);
  assert.equal((await signIn("172.17.0.1", "198.51.100.99, 203.0.113.20")).status, 429);
  assert.equal((await signIn("172.17.0.1", "203.0.113.21")).status, 401);
});

test("X-Forwarded-For from the internet does not count", async () => {
  for (let i = 0; i < maxPerAddress; i++) await signIn("203.0.113.30", `198.51.100.${i}`);
  assert.equal((await signIn("203.0.113.30", "198.51.100.99")).status, 429);
});

for (const route of ["/authenticate", "/refresh-token"]) {
  test(`${route} refuses a large body`, async () => {
    const response = await app.request(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ encryptedPayload: "A".repeat(20_000) }),
    });
    assert.equal(response.status, 413);
  });
}

test("an unknown name takes a password check too, and is always refused", async (t) => {
  await users.addUser("anna", "right", false);
  const compare = t.mock.method(bcrypt, "compare");
  assert.equal(await users.checkUser("anna", "right"), true);
  assert.equal(await users.checkUser("anna", "wrong"), false);
  assert.equal(await users.checkUser("nobody", "right"), false);
  assert.equal(compare.mock.callCount(), 3);
});

test("a real sign-in works, and wrong passwords for one account run out from any address", async () => {
  const { ensureKeys, readPublicKey, crypto, cryptoAlgorithm } = await import("../../src/auth/keys.ts");
  await ensureKeys();
  const key = await crypto.subtle.importKey("jwk", readPublicKey(), cryptoAlgorithm, false, ["encrypt"]);
  const encrypted = async (password: string) =>
    Buffer.from(
      await crypto.subtle.encrypt(
        { name: cryptoAlgorithm.name },
        key,
        new TextEncoder().encode(JSON.stringify({ name: "anna", password }))
      )
    ).toString("base64");
  const send = async (payload: string, remoteAddress: string) =>
    app.request(
      "/authenticate",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ encryptedPayload: payload }) },
      { incoming: { socket: { remoteAddress } } }
    );
  const right = await encrypted("right");
  for (let i = 0; i < maxPerAddress + 2; i++) assert.equal((await send(right, "203.0.113.40")).status, 200);
  const wrong = await encrypted("wrong");
  const answers = await Promise.all(Array.from({ length: maxPerAccount + 1 }, (_, i) => send(wrong, `198.51.100.${i}`)));
  assert.equal(answers.filter(({ status }) => status === 429).length, 1);
  assert.equal((await send(right, "203.0.113.41")).status, 429);
});
