import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crypto, cryptoAlgorithm, ensureKeys, keyPaths, readPrivateKey, readPublicKey } from "../../src/auth/keys.ts";

const withDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-keys-"));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("ensureKeys moves the key pair from the working folder into the secure folder", () =>
  withDirectory(async (directory) => {
    const legacy = { publicKey: path.join(directory, ".public-key.json"), privateKey: path.join(directory, ".private-key.json") };
    writeFileSync(legacy.publicKey, '{"kty":"public"}');
    writeFileSync(legacy.privateKey, '{"kty":"private"}');
    const paths = keyPaths(path.join(directory, "secure"));

    await ensureKeys(paths, legacy);

    assert.equal(readFileSync(paths.publicKey, "utf8"), '{"kty":"public"}');
    assert.equal(readFileSync(paths.privateKey, "utf8"), '{"kty":"private"}');
    assert.equal(existsSync(legacy.publicKey), false);
    assert.equal(existsSync(legacy.privateKey), false);
  }));

test("ensureKeys generates a key pair that decrypts what its public key encrypts", () =>
  withDirectory(async (directory) => {
    const legacy = { publicKey: path.join(directory, "none.json"), privateKey: path.join(directory, "none-either.json") };
    const paths = keyPaths(path.join(directory, "secure"));

    await ensureKeys(paths, legacy);

    if (process.platform !== "win32") assert.equal(statSync(paths.privateKey).mode & 0o777, 0o600);
    const publicKey = await crypto.subtle.importKey("jwk", readPublicKey(paths), cryptoAlgorithm, false, ["encrypt"]);
    const privateKey = await crypto.subtle.importKey("jwk", readPrivateKey(paths), cryptoAlgorithm, false, ["decrypt"]);
    const encrypted = await crypto.subtle.encrypt({ name: cryptoAlgorithm.name }, publicKey, new TextEncoder().encode("secret"));
    const decrypted = await crypto.subtle.decrypt({ name: cryptoAlgorithm.name }, privateKey, encrypted);
    assert.equal(new TextDecoder().decode(decrypted), "secret");

    const before = readFileSync(paths.privateKey, "utf8");
    await ensureKeys(paths, legacy);
    assert.equal(readFileSync(paths.privateKey, "utf8"), before);
  }));
