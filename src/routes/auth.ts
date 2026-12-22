import { Hono } from "hono";
import { bearerAuth } from "../middleware/bearerAuth.ts";
import { validateJsonBody } from "../openapi/validation.ts";
import { crypto, cryptoAlgorithm, readPrivateKey, readPublicKey } from "../auth/keys.ts";
import { checkUser } from "../auth/users.ts";
import { generateJwt } from "../auth/jwt.ts";
import createLogger from "../platform/logger.ts";
import { issueRefreshToken, rotateRefreshToken } from "../auth/refreshTokens.ts";

const logger = createLogger("app");

export const authRoutes = new Hono();

authRoutes.post("/authenticate", validateJsonBody("authenticate"), async (c) => {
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
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
    }
    step = "checking the account";
    if (!(await checkUser(credentials.name, credentials.password))) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
    }
    step = "issuing tokens";
    const jwt = await generateJwt({ name: credentials.name });
    const refreshToken = issueRefreshToken(credentials.name);
    return c.json({ jwt, refreshToken }, 200);
  } catch (error) {
    // Never the error's message: JSON.parse quotes the text it failed on, here a key or a password.
    logger.error(`Sign-in failed while ${step}: ${errorName(error)}`);
    return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
  }
});

authRoutes.post("/refresh-token", validateJsonBody("refreshAccessToken"), async (c) => {
  const body = await c.req.json<{ refreshToken: string }>();
  const rotated = rotateRefreshToken(body.refreshToken);
  if (!rotated) return c.body(null, 401);
  const jwt = await generateJwt({ name: rotated.username });
  return c.json({ jwt, refreshToken: rotated.refreshToken }, 200);
});

authRoutes.get("/login", bearerAuth, async (c) => c.json({ success: true }, 200));

authRoutes.get("/public-key", (c) => c.json(readPublicKey()));

/** What kind of error it was, without its message. */
function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return "code" in error && typeof error.code === "string" ? error.code : error.name;
}
