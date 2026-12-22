import type { Context, Next } from "hono";
import { canManagePlugins } from "../auth/users.ts";
import { accountName } from "./bearerAuth.ts";

/** Runs after bearerAuth. The right is read from the database, not from the JWT. */
export async function requirePluginManager(c: Context, next: Next) {
  if (!canManagePlugins(accountName(c))) {
    return c.json({ error: { code: "PLUGIN_FORBIDDEN", message: "This account may not manage plugins." } }, 403);
  }
  await next();
}
