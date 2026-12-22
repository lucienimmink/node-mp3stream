import fs from "node:fs";
import path from "node:path";
import { Crypto } from "@peculiar/webcrypto";
import createLogger from "../platform/logger.ts";

export const crypto = new Crypto();
export const cryptoAlgorithm = { name: "RSA-OAEP", hash: "SHA-512" } as const;

const logger = createLogger("crypto");

/** The key pair sign-in encrypts with; kept with the other secrets, in the data volume. */
export function keyPaths(directory = path.resolve("./public/data/secure")) {
  return {
    publicKey: path.join(directory, "public-key.json"),
    privateKey: path.join(directory, "private-key.json"),
  };
}

/** Where versions before 8.3 kept the key pair: the working folder, outside the data volume. */
export const legacyKeyPaths = () => ({
  publicKey: path.resolve("./.public-key.json"),
  privateKey: path.resolve("./.private-key.json"),
});

const bothExist = (paths: { publicKey: string; privateKey: string }) =>
  fs.existsSync(paths.publicKey) && fs.existsSync(paths.privateKey);

/**
 * Makes sure the key pair exists: moves it from where earlier versions kept it,
 * so apps that have the public key can still sign in, or generates a new one.
 */
export async function ensureKeys(paths = keyPaths(), legacy = legacyKeyPaths()): Promise<void> {
  if (bothExist(paths)) return;
  fs.mkdirSync(path.dirname(paths.privateKey), { recursive: true });
  if (bothExist(legacy)) {
    fs.copyFileSync(legacy.publicKey, paths.publicKey);
    fs.copyFileSync(legacy.privateKey, paths.privateKey);
    fs.chmodSync(paths.privateKey, 0o600);
    fs.rmSync(legacy.publicKey);
    fs.rmSync(legacy.privateKey);
    logger.info(`Moved the sign-in key pair to ${path.dirname(paths.privateKey)}`);
    return;
  }
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: cryptoAlgorithm.name, hash: cryptoAlgorithm.hash, publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 4096 },
    true,
    ["encrypt", "decrypt"]
  );
  fs.writeFileSync(paths.publicKey, JSON.stringify(await crypto.subtle.exportKey("jwk", publicKey)));
  fs.writeFileSync(paths.privateKey, JSON.stringify(await crypto.subtle.exportKey("jwk", privateKey)), { mode: 0o600 });
  logger.info("Generated a new sign-in key pair");
}

export function readPublicKey(paths = keyPaths()): JsonWebKey {
  return JSON.parse(fs.readFileSync(paths.publicKey, "utf8")) as JsonWebKey;
}

export function readPrivateKey(paths = keyPaths()): JsonWebKey {
  return JSON.parse(fs.readFileSync(paths.privateKey, "utf8")) as JsonWebKey;
}
