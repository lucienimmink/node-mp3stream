import type { Context, Next } from "hono";
import { AuthenticationRequiredError } from "../domain/errors.ts";
import { readJwtName } from "../modules/jwt.ts";

/** Context key under which bearerAuth stores the signed-in account's name. */
export const accountNameKey = "accountName";

export async function bearerAuth(c: Context, next: Next) {
  if (c.req.query("jwt") !== undefined) {
    throw new AuthenticationRequiredError("JWT query parameters are not permitted");
  }
  const authorization = c.req.header("authorization");
  const match = authorization?.match(/^Bearer\s+(\S+)$/i);
  const name = match?.[1] ? await readJwtName(match[1]) : null;
  if (name === null) {
    throw new AuthenticationRequiredError();
  }
  c.set(accountNameKey, name);
  await next();
}

export function accountName(c: Context): string | undefined {
  const name: unknown = c.get(accountNameKey);
  return typeof name === "string" && name !== "" ? name : undefined;
}
