import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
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

test("only the server's own user may read the accounts, also those of an earlier version", { skip: process.platform === "win32" }, async () => {
  const file = process.env.USERS_DB!;
  const mode = () => statSync(file).mode & 0o777;
  users.listUsers();
  assert.equal(mode(), 0o600);
  const earlier = path.join(directory, "earlier.db");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(earlier);
  database.exec("CREATE TABLE users (username TEXT, password TEXT)");
  database.close();
  chmodSync(earlier, 0o644);
  process.env.USERS_DB = earlier;
  try {
    users.migrateUsers();
    assert.equal(statSync(earlier).mode & 0o777, 0o600);
  } finally {
    process.env.USERS_DB = file;
  }
});

test("sign-ins are logged with their address, never with a password or an unknown name", async (t) => {
  const { ensureKeys, readPublicKey, crypto, cryptoAlgorithm } = await import("../../src/auth/keys.ts");
  await ensureKeys();
  await users.addUser("bert", "right-password", false);
  const key = await crypto.subtle.importKey("jwk", readPublicKey(), cryptoAlgorithm, false, ["encrypt"]);
  const lines: string[] = [];
  const { default: winston } = await import("winston");
  t.mock.method(winston.transports.File.prototype, "log", (entry: Record<symbol, string>, done: () => void) => {
    lines.push(entry[Symbol.for("message")]!);
    done();
  });
  const send = async (credentials: object) => {
    const encrypted = await crypto.subtle.encrypt(
      { name: cryptoAlgorithm.name },
      key,
      new TextEncoder().encode(JSON.stringify(credentials))
    );
    const response = await app.request(
      "/authenticate",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ encryptedPayload: Buffer.from(encrypted).toString("base64") }),
      },
      { incoming: { socket: { remoteAddress: "203.0.113.50" } } }
    );
    return response.status;
  };
  assert.equal(await send({ name: "bert", password: "right-password" }), 200);
  assert.equal(await send({ name: "bert", password: "wrong-password" }), 401);
  assert.equal(await send({ name: "typed-in-the-wrong-field", password: "wrong-password" }), 401);
  assert.equal(await send({ name: "bert" }), 401);
  const log = lines.join("\n");
  assert.match(log, /info: "bert" signed in from "203\.0\.113\.50"/);
  assert.match(log, /warn: Sign-in from "203\.0\.113\.50" refused: wrong name or password for "bert"/);
  assert.match(log, /refused: wrong name or password for an unknown account/);
  assert.match(log, /refused: no name or password/);
  assert.doesNotMatch(log, /right-password|wrong-password|typed-in-the-wrong-field/);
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

test("a signed-in account cannot send a JSON body that fills the memory", async () => {
  const { generateJwt } = await import("../../src/auth/jwt.ts");
  await users.addUser("carl", "password", false, true);
  const Authorization = `Bearer ${await generateJwt({ name: "carl" })}`;
  const send = (method: string, route: string, bytes: number, chunked = false) => {
    const text = JSON.stringify({ filler: "a".repeat(bytes) });
    const body = chunked ? new Blob([text]).stream() : text;
    return app.request(route, {
      method,
      headers: {
        Authorization,
        "Content-Type": "application/json",
        ...(!chunked && { "Content-Length": String(text.length) }),
      },
      body,
      ...(chunked && { duplex: "half" }),
    } as RequestInit);
  };
  const mebibyte = 1024 * 1024;
  for (const chunked of [false, true]) {
    const refused = await send("POST", "/api/media", mebibyte, chunked);
    assert.equal(refused.status, 413);
    assert.equal((await refused.json()).error.code, "PAYLOAD_TOO_LARGE");
  }
  assert.equal((await send("POST", "/api/uploads/some-upload-id-1234/commit", mebibyte)).status, 413);
  // long lists of tracks or files may be larger: these get as far as the check of what is in them
  const lists = [
    ["POST", "/api/uploads"],
    ["PUT", "/api/playback/clients/client-1234/now-playing"],
    ["PUT", "/api/playback/targets/some-target/media"],
    ["PUT", "/api/playback/targets/some-target/next"],
    ["POST", "/api/playback/targets/some-target/remote"],
  ] as const;
  for (const [method, route] of lists) {
    assert.equal((await send(method, route, 2 * mebibyte)).status, 400, route);
    assert.equal((await send(method, route, 16 * mebibyte)).status, 413, route);
  }
});
