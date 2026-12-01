import fs from "node:fs";
import { Crypto } from "@peculiar/webcrypto";

export const crypto = new Crypto();
export const cryptoAlgorithm = { name: "RSA-OAEP", hash: "SHA-512" } as const;

export function doKeysExist(): boolean {
  return fs.existsSync("./.public-key.json") && fs.existsSync("./.private-key.json");
}

export async function generateKeys(): Promise<void> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: cryptoAlgorithm.name, hash: cryptoAlgorithm.hash, publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 4096 },
    true,
    ["encrypt", "decrypt"]
  );
  fs.writeFileSync("./.public-key.json", JSON.stringify(await crypto.subtle.exportKey("jwk", publicKey)));
  fs.writeFileSync("./.private-key.json", JSON.stringify(await crypto.subtle.exportKey("jwk", privateKey)));
}
