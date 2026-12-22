import fs from "node:fs";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { accountName, bearerAuth } from "../middleware/bearerAuth.ts";
import { requirePluginManager } from "../middleware/requirePluginManager.ts";
import { validateJsonBody } from "../openapi/validation.ts";
import { canManagePlugins } from "../auth/users.ts";
import createLogger from "../platform/logger.ts";
import {
  getPluginStore,
  maxPluginZipBytes,
  PluginConflictError,
  PluginInvalidError,
  PluginNotFoundError,
} from "../plugins/store.ts";
import { forLog } from "../platform/requestPath.ts";

const logger = createLogger("app");

export const pluginRoutes = new Hono();

const pluginNotFound = (c: Context) =>
  c.json({ error: { code: "PLUGIN_NOT_FOUND", message: "Plugin was not found." } }, 404);
const pluginInvalid = (c: Context, problems: string[]) =>
  c.json({ error: { code: "PLUGIN_INVALID", message: "The plugin was not installed", details: { problems } } }, 400);

pluginRoutes.get("/api/plugins", bearerAuth, async (c) => {
  const canManage = canManagePlugins(accountName(c));
  const plugins = await getPluginStore().list();
  // Only plugin managers see disabled plugins: like the 404 for their files, this keeps
  // other accounts from learning which plugins a server has.
  return c.json({ canManage, plugins: canManage ? plugins : plugins.filter((plugin) => plugin.enabled) }, 200);
});

pluginRoutes.post(
  "/api/plugins",
  bearerAuth,
  requirePluginManager,
  bodyLimit({
    maxSize: maxPluginZipBytes + 16 * 1024,
    onError: (c) => c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "The plugin zip is too large" } }, 413),
  }),
  async (c) => {
    const user = accountName(c) ?? "";
    if (!c.req.header("content-type")?.toLowerCase().startsWith("multipart/form-data;")) {
      return c.json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the zip as multipart/form-data" } }, 415);
    }
    let form: Awaited<ReturnType<typeof c.req.parseBody>>;
    try {
      form = await c.req.parseBody({ all: true });
    } catch (error) {
      logger.warn(`Unable to parse plugin upload by ${forLog(user)}: ${error instanceof Error ? error.message : String(error)}`);
      return pluginInvalid(c, ["The upload could not be read as multipart/form-data"]);
    }
    const uploaded = form.file;
    if (
      Object.keys(form).length !== 1 ||
      !uploaded ||
      Array.isArray(uploaded) ||
      typeof uploaded === "string" ||
      !(uploaded instanceof File)
    ) {
      return pluginInvalid(c, ["The upload must have exactly one field, file, holding the zip"]);
    }
    if (uploaded.size > maxPluginZipBytes) {
      return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "The plugin zip is too large" } }, 413);
    }
    try {
      const { plugin, change } = await getPluginStore().install(new Uint8Array(await uploaded.arrayBuffer()), user);
      return c.json(plugin, change === "installed" ? 201 : 200);
    } catch (error) {
      if (error instanceof PluginInvalidError) {
        logger.warn(`Plugin upload by ${forLog(user)} rejected: ${forLog(error.problems.join("; "))}`);
        return pluginInvalid(c, error.problems);
      }
      if (error instanceof PluginConflictError) {
        return c.json({ error: { code: "PLUGIN_ALREADY_INSTALLED", message: error.message } }, 409);
      }
      throw error;
    }
  }
);

pluginRoutes.put(
  "/api/plugins/:pluginId/enabled",
  bearerAuth,
  requirePluginManager,
  validateJsonBody("setPluginEnabled"),
  async (c) => {
    const { enabled } = await c.req.json<{ enabled: boolean }>();
    try {
      return c.json(await getPluginStore().setEnabled(c.req.param("pluginId") ?? "", enabled, accountName(c) ?? ""), 200);
    } catch (error) {
      if (error instanceof PluginNotFoundError) return pluginNotFound(c);
      throw error;
    }
  }
);

pluginRoutes.delete("/api/plugins/:pluginId", bearerAuth, requirePluginManager, async (c) => {
  try {
    await getPluginStore().remove(c.req.param("pluginId") ?? "", accountName(c) ?? "");
    return c.body(null, 204);
  } catch (error) {
    if (error instanceof PluginNotFoundError) return pluginNotFound(c);
    throw error;
  }
});

// Public: plugin files are code and assets, loaded with import(), which cannot send a token.
pluginRoutes.get("/plugins/:pluginId/:version/*", async (c) => {
  const match = /^\/plugins\/([^/]+)\/([^/]+)\/(.+)$/.exec(new URL(c.req.url).pathname);
  const file = match && (await getPluginStore().resolveFile(match[1]!, match[2]!, match[3]!));
  if (!file) return c.text("Not Found", 404);
  const headers: Record<string, string> = {
    "Content-Type": file.contentType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=31536000, immutable",
    Expires: new Date(Date.now() + 31536000 * 1000).toUTCString(),
  };
  if (file.contentType === "image/svg+xml") {
    // An SVG opened on its own must not be able to run script on this origin.
    headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  }
  return c.body(new Uint8Array(await fs.promises.readFile(file.filePath)), 200, headers);
});
