import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sign, verify } from "hono/jwt";
import { sessionVersion } from "./users.ts";

const secretPath = path.resolve("./public/data/secure/jwt-secret");

export function getJwtSecret(): string {
  if (process.env.JWT_SECRET !== undefined) {
    if (process.env.JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");
    return process.env.JWT_SECRET;
  }
  fs.mkdirSync(path.dirname(secretPath), { recursive: true, mode: 0o700 });
  try {
    const secret = fs.readFileSync(secretPath, "utf8").trim();
    if (secret.length >= 32) return secret;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  const secret = randomBytes(32).toString("base64url");
  try {
    fs.writeFileSync(secretPath, secret, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  return fs.readFileSync(secretPath, "utf8").trim();
}

export async function generateJwt(payload: Record<string, unknown>): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000);
  return sign({ ...payload, iat: issuedAt, exp: issuedAt + 24 * 60 * 60 }, getJwtSecret(), "HS256");
}

async function verifiedPayload(token: string): Promise<Record<string, unknown> | null> {
  if (!token || token.length > 8192) return null;
  let decoded: Record<string, unknown>;
  try {
    decoded = await verify(token, getJwtSecret(), "HS256");
    const now = Math.floor(Date.now() / 1000);
    const valid = typeof decoded.iat === "number" &&
      typeof decoded.exp === "number" &&
      decoded.iat <= now &&
      decoded.exp > now &&
      decoded.exp > decoded.iat;
    if (!valid) return null;
  } catch {
    return null;
  }
  // Outside the try: a database that cannot be read is an error, not a bad token.
  const issuedWith = typeof decoded.sessionVersion === "number" ? decoded.sessionVersion : 0;
  if (typeof decoded.name === "string" && issuedWith < sessionVersion(decoded.name)) return null;
  return decoded;
}

export async function validateJwt(token: string): Promise<boolean> {
  return (await verifiedPayload(token)) !== null;
}

/** The account name in a valid token, or null when the token is not valid. */
export async function readJwtName(token: string): Promise<string | null> {
  const payload = await verifiedPayload(token);
  if (payload === null) return null;
  return typeof payload.name === "string" ? payload.name : "";
}
