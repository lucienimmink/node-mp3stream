import test, { after } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import bcrypt from "bcryptjs";
import { checkPassword, hashPassword } from "../../src/auth/passwords.ts";
import * as users from "../../src/auth/users.ts";

const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-passwords-"));
after(() => {
  rmSync(directory, { recursive: true, force: true });
  delete process.env.USERS_DB;
});

/** The accounts as version 9.1.1 left them, all with the password "right-<name>". */
async function earlierAccounts(...names: string[]) {
  const file = path.join(directory, `${names.join("-")}.db`);
  using database = new DatabaseSync(file);
  database.exec("CREATE TABLE users (username TEXT, password TEXT)");
  for (const name of names) {
    database.prepare("INSERT INTO users VALUES (?, ?)").run(name, await bcrypt.hash(`right-${name}`, 4));
  }
  process.env.USERS_DB = file;
  return (name: string) => {
    using reader = new DatabaseSync(file);
    return String(reader.prepare("SELECT password FROM users WHERE username = ?").get(name)?.password);
  };
}

test("a hash is Argon2id with a salt of its own, and fits only its password", async () => {
  const hash = await hashPassword("pässword");
  assert.match(hash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$[^$=]{22}\$[^$=]{43}$/);
  assert.notEqual(await hashPassword("pässword"), hash);
  assert.equal(await checkPassword("pässword", hash, undefined), true);
  assert.equal(await checkPassword("password", hash, undefined), false);
  assert.equal(await checkPassword("pässword", undefined, undefined), false);
});

test("a hash is checked with the cost and the length it says, and a damaged one is refused", async () => {
  // made with the argon2 reference implementation: echo -n password | argon2 somesalt -id -t 2 -k 65536 -p 1 -l 32
  const known = "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc";
  assert.equal(await checkPassword("password", known, undefined), true);
  assert.equal(await checkPassword("Password", known, undefined), false);
  for (const damaged of ["", "$argon2id$", known.replace("argon2id", "argon2i")]) {
    assert.equal(await checkPassword("password", damaged, undefined), false);
  }
});

test("an account of an earlier version gets a new hash when it signs in, and stays signed in", async () => {
  const stored = await earlierAccounts("anna", "ben");
  const before = stored("anna");
  assert.equal(await users.checkUser("anna", "wrong"), false);
  assert.equal(stored("anna"), before);
  assert.equal(await users.checkUser("anna", "right-anna"), true);
  assert.match(stored("anna"), /^\$argon2id\$/);
  assert.match(stored("ben"), /^\$2/);
  assert.equal(users.sessionVersion("anna"), 0);
  const converted = stored("anna");
  assert.equal(await users.checkUser("anna", "right-anna"), true);
  assert.equal(await users.checkUser("anna", "wrong"), false);
  assert.equal(stored("anna"), converted);
});

test("a password changed during a sign-in with the old one is not put back", async (t) => {
  const stored = await earlierAccounts("carl");
  const compare = bcrypt.compare.bind(bcrypt);
  t.mock.method(bcrypt, "compare", async (password: string, hash: string) => {
    const fits = await compare(password, hash);
    await users.setPassword("carl", "another");
    return fits;
  });
  await users.checkUser("carl", "right-carl");
  const now = stored("carl");
  t.mock.restoreAll();
  assert.equal(await checkPassword("another", now, undefined), true);
});

test("every name takes the same work, while old hashes are left and after", async (t) => {
  await earlierAccounts("dora", "emma");
  await users.addUser("finn", "right-finn", false);
  const argon2 = t.mock.method(nodeCrypto, "argon2");
  const compare = t.mock.method(bcrypt, "compare");
  const work = async (name: string) => {
    argon2.mock.resetCalls();
    compare.mock.resetCalls();
    assert.equal(await users.checkUser(name, "wrong"), false);
    return [argon2.mock.callCount(), compare.mock.callCount()];
  };
  for (const name of ["dora", "finn", "nobody"]) assert.deepEqual(await work(name), [1, 1], name);
  assert.equal(await users.checkUser("dora", "right-dora"), true);
  assert.equal(await users.checkUser("emma", "right-emma"), true);
  for (const name of ["dora", "finn", "nobody"]) assert.deepEqual(await work(name), [1, 0], name);
});
