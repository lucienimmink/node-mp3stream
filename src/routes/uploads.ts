import { Hono, type Context } from "hono";
import { accountName, bearerAuth } from "../middleware/bearerAuth.ts";
import { limitJsonBody, maxJsonListBytes, validateJsonBody } from "../openapi/validation.ts";
import { canUpload } from "../auth/users.ts";
import { startLibraryScan } from "../library/scan.ts";
import createLogger from "../platform/logger.ts";
import { publishSse } from "../platform/events.ts";
import { WRITABLE_TAG_TYPES } from "../library/tags.ts";
import { ACCEPTED_TYPES, getUploadStore, UploadError, type UploadFileRequest } from "../uploads/store.ts";

const logger = createLogger("app");

export const uploadRoutes = new Hono();

export const uploadStore = () =>
  getUploadStore({
    onProgress: (account, progress) => {
      void publishSse("uploads.progress", progress, account);
    },
    onCommitted: async (folders) => {
      try {
        // only what the upload changed; the rest of the library stays as scanned
        await startLibraryScan(undefined, folders);
      } catch (error) {
        logger.error(`Unable to scan after an upload: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });

const uploadError = (c: Context, error: unknown) => {
  if (!(error instanceof UploadError)) throw error;
  return c.json(
    { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } },
    error.status
  );
};

const requireUploader = async (c: Context, next: () => Promise<void>) => {
  if (!canUpload(accountName(c))) {
    return c.json({ error: { code: "UPLOAD_FORBIDDEN", message: "This account may not upload." } }, 403);
  }
  await next();
};

uploadRoutes.get("/api/uploads", bearerAuth, async (c) => {
  const account = accountName(c) ?? "";
  const store = uploadStore();
  const allowed = canUpload(account);
  return c.json({
    canUpload: allowed,
    maxFileSize: store.maxFileSize,
    acceptedTypes: [...ACCEPTED_TYPES],
    writableTagTypes: [...WRITABLE_TAG_TYPES],
    cueSheets: true,
    uploads: allowed ? await store.list(account) : [],
  }, 200);
});

uploadRoutes.post("/api/uploads", bearerAuth, requireUploader, validateJsonBody("createUpload", maxJsonListBytes), async (c) => {
  const { files, sendAll } = await c.req.json<{ files: UploadFileRequest[]; sendAll?: boolean }>();
  try {
    return c.json(await uploadStore().create(accountName(c) ?? "", files, { sendAll: sendAll === true }), 201);
  } catch (error) {
    return uploadError(c, error);
  }
});

uploadRoutes.get("/api/uploads/naming-scheme", bearerAuth, async (c) => c.json(await uploadStore().namingScheme(), 200));

uploadRoutes.put("/api/uploads/naming-scheme", bearerAuth, requireUploader, validateJsonBody("setNamingScheme"), async (c) => {
  try {
    return c.json(await uploadStore().setNamingScheme(await c.req.json()), 200);
  } catch (error) {
    return uploadError(c, error);
  }
});

uploadRoutes.delete("/api/uploads/:uploadId", bearerAuth, requireUploader, async (c) => {
  try {
    await uploadStore().cancel(accountName(c) ?? "", c.req.param("uploadId") ?? "");
    return c.body(null, 204);
  } catch (error) {
    return uploadError(c, error);
  }
});

// HEAD in the API; Hono answers HEAD with this GET handler, without a body.
uploadRoutes.get("/api/uploads/:uploadId/files/:fileId", bearerAuth, async (c) => {
  try {
    const offset = await uploadStore().offset(accountName(c) ?? "", c.req.param("uploadId") ?? "", c.req.param("fileId") ?? "");
    return c.body(null, 200, { "Upload-Offset": String(offset), "Cache-Control": "no-store" });
  } catch (error) {
    if (error instanceof UploadError) return c.body(null, error.status === 403 ? 404 : error.status);
    throw error;
  }
});

uploadRoutes.put("/api/uploads/:uploadId/files/:fileId", bearerAuth, requireUploader, async (c) => {
  try {
    const status = await uploadStore().receive(
      accountName(c) ?? "",
      c.req.param("uploadId") ?? "",
      c.req.param("fileId") ?? "",
      c.req.raw.body,
      c.req.header("content-range")
    );
    return c.json(status, 200);
  } catch (error) {
    return uploadError(c, error);
  }
});

uploadRoutes.post("/api/uploads/:uploadId/commit", bearerAuth, requireUploader, limitJsonBody(), async (c) => {
  const options = { dryRun: false, overwrite: false };
  if (c.req.header("content-type")?.split(";")[0] === "application/json") {
    try {
      const body = (await c.req.json()) as Record<string, unknown> | null;
      for (const key of ["dryRun", "overwrite"] as const) {
        if (!body || typeof body !== "object" || !(key in body)) continue;
        const value = body[key];
        if (typeof value !== "boolean") {
          return c.json({ error: { code: "INVALID_REQUEST", message: `${key} must be true or false` } }, 400);
        }
        options[key] = value;
      }
    } catch {
      return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid JSON body" } }, 400);
    }
  }
  try {
    return c.json(
      await uploadStore().commit(accountName(c) ?? "", c.req.param("uploadId") ?? "", options.dryRun, options.overwrite),
      200
    );
  } catch (error) {
    return uploadError(c, error);
  }
});
