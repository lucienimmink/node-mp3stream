import nodeCrypto from "node:crypto";
import { promisify } from "node:util";
import bcrypt from "bcryptjs";

/** What a new hash costs: 64 MiB, more than OWASP asks for. Each hash says its own, so this can be changed. */
const cost = { memory: 64 * 1024, passes: 3, parallelism: 1 };
const saltBytes = 16;
const hashBytes = 32;

let last: Promise<unknown> = Promise.resolve();

/** One hash at a time: many sign-ins at once must not take 64 MiB each. */
function argon2id(password: string, salt: Buffer, tagLength: number, { memory, passes, parallelism }: typeof cost) {
  const result = last.then(() =>
    promisify(nodeCrypto.argon2)("argon2id", { message: password, nonce: salt, tagLength, memory, passes, parallelism })
  );
  last = result.catch(() => undefined);
  return result;
}

const base64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");

/** The usual text form of an Argon2 hash, that other software reads too. */
const format = (salt: Buffer, hash: Buffer) =>
  `$argon2id$v=19$m=${cost.memory},t=${cost.passes},p=${cost.parallelism}$${base64(salt)}$${base64(hash)}`;

const pattern = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** Belongs to no account and fits no password: takes the time of a real one. */
const nobody = format(Buffer.alloc(saltBytes), Buffer.alloc(hashBytes));

export async function hashPassword(password: string): Promise<string> {
  const salt = nodeCrypto.randomBytes(saltBytes);
  return format(salt, await argon2id(password, salt, hashBytes, cost));
}

async function fitsArgon2(password: string, stored: string): Promise<boolean> {
  const [, memory, passes, parallelism, salt, hash] = pattern.exec(stored) ?? [];
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await argon2id(password, Buffer.from(salt, "base64"), expected.length, {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
  });
  return nodeCrypto.timingSafeEqual(actual, expected);
}

/** Made by version 9.1.1 or earlier, with bcrypt. */
export const isOldHash = (stored: string) => stored.startsWith("$2");

/**
 * Whether the password fits the stored hash; `stored` is undefined for a name without an account.
 * As long as any account has an old hash (`anyOldHash`), every check does the work of both kinds:
 * the time it takes would otherwise tell which names exist, or which have not signed in lately.
 */
export async function checkPassword(
  password: string,
  stored: string | undefined,
  anyOldHash: string | undefined
): Promise<boolean> {
  const old = stored !== undefined && isOldHash(stored);
  const fitsNew = await fitsArgon2(password, stored === undefined || old ? nobody : stored);
  const oldHash = old ? stored : anyOldHash;
  const fitsOld = oldHash !== undefined && (await bcrypt.compare(password, oldHash));
  return old ? fitsOld : stored !== undefined && fitsNew;
}
