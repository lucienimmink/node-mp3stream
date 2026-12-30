import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { bearerAuth } from "../middleware/bearerAuth.ts";
import { validateJsonBody } from "../openapi/validation.ts";
import { crypto, cryptoAlgorithm, readPrivateKey, readPublicKey } from "../auth/keys.ts";
import { checkUser, hasUser, sessionVersion } from "../auth/users.ts";
import { generateJwt } from "../auth/jwt.ts";
import { SignInLimit } from "../auth/signInLimit.ts";
import { clientAddress } from "../platform/clientAddress.ts";
import createLogger from "../platform/logger.ts";
import { forLog } from "../platform/requestPath.ts";
import { issueRefreshToken, rotateRefreshToken } from "../auth/refreshTokens.ts";

const logger = createLogger("app");

export const authRoutes = new Hono();

const signInLimit = new SignInLimit();

/** Anyone can send these, so a body is refused before it fills the memory. Real ones are under 1 KB. */
const smallBody = bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.body(null, 413) });

function tooManySignIns(c: Context, wait: number) {
  c.header("Retry-After", String(wait));
  return c.json({ error: { code: "TOO_MANY_SIGN_INS", message: "Too many failed sign-ins. Try again later." } }, 429);
}

authRoutes.post("/authenticate", smallBody, validateJsonBody("authenticate"), async (c) => {
  const address = clientAddress(c);
  const startedAt = Date.now();
  const addressWait = signInLimit.fromAddress(address, startedAt);
  if (addressWait !== undefined) {
    logger.warn(`Sign-in refused: too many failed ones from ${forLog(address)}`);
    return tooManySignIns(c, addressWait);
  }
  let step = "reading the private key";
  try {
    const body = await c.req.json<{ encryptedPayload: string }>();
    const payloadBuffer = Buffer.from(body.encryptedPayload, "base64");
    const privateKey = await crypto.subtle.importKey("jwk", readPrivateKey(), cryptoAlgorithm, false, ["decrypt"]);
    step = "decrypting the credentials";
    const decrypted = await crypto.subtle.decrypt({ name: cryptoAlgorithm.name }, privateKey, payloadBuffer);
    step = "reading the credentials";
    const credentials = JSON.parse(new TextDecoder().decode(decrypted)) as { name?: unknown; password?: unknown };
    if (typeof credentials.name !== "string" || typeof credentials.password !== "string") {
      logger.warn(`Sign-in from ${forLog(address)} refused: no name or password`);
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
    }
    step = "checking the account";
    const accountWait = signInLimit.toAccount(credentials.name, startedAt);
    if (accountWait !== undefined) {
      logger.warn(`Sign-in from ${forLog(address)} refused: too many failed ones to one account`);
      return tooManySignIns(c, accountWait);
    }
    // Read before the password: a session that is ended meanwhile must not come out of this.
    const version = sessionVersion(credentials.name);
    if (!(await checkUser(credentials.name, credentials.password))) {
      // Not a name without an account: that may be a password, typed in the wrong field.
      const account = hasUser(credentials.name) ? forLog(credentials.name) : "an unknown account";
      logger.warn(`Sign-in from ${forLog(address)} refused: wrong name or password for ${account}`);
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
    }
    signInLimit.succeeded(address, credentials.name, startedAt);
    step = "issuing tokens";
    const jwt = await generateJwt({ name: credentials.name, sessionVersion: version });
    const refreshToken = issueRefreshToken(credentials.name, version);
    logger.info(`${forLog(credentials.name)} signed in from ${forLog(address)}`);
    return c.json({ jwt, refreshToken }, 200);
  } catch (error) {
    // Never the error's message: JSON.parse quotes the text it failed on, here a key or a password.
    logger.error(`Sign-in from ${forLog(address)} failed while ${step}: ${errorName(error)}`);
    return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
  }
});

authRoutes.post("/refresh-token", smallBody, validateJsonBody("refreshAccessToken"), async (c) => {
  const body = await c.req.json<{ refreshToken: string }>();
  const rotated = rotateRefreshToken(body.refreshToken);
  if (!rotated || rotated.sessionVersion < sessionVersion(rotated.username)) return c.body(null, 401);
  const jwt = await generateJwt({ name: rotated.username, sessionVersion: rotated.sessionVersion });
  return c.json({ jwt, refreshToken: rotated.refreshToken }, 200);
});

authRoutes.get("/login", bearerAuth, async (c) => c.json({ success: true }, 200));

authRoutes.get("/public-key", (c) => c.json(readPublicKey()));

/** What kind of error it was, without its message. */
function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return "code" in error && typeof error.code === "string" ? error.code : error.name;
}
