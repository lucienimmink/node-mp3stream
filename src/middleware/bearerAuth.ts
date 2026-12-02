import type { Context, Next } from "hono";
import { AuthenticationRequiredError } from "../domain/errors.ts";
import { validateJwt } from "../modules/jwt.ts";

export async function bearerAuth(c: Context, next: Next) {
  if (c.req.query("jwt") !== undefined) {
    throw new AuthenticationRequiredError("JWT query parameters are not permitted");
  }
  const authorization = c.req.header("authorization");
  const match = authorization?.match(/^Bearer\s+(\S+)$/i);
  if (!match?.[1] || !(await validateJwt(match[1]))) {
    throw new AuthenticationRequiredError();
  }
  await next();
}
