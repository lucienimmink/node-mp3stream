import fs from "node:fs";
import type { Context, Next } from "hono";
import * as Ajv2020Module from "ajv/dist/2020.js";
import * as addFormatsModule from "ajv-formats";

const Ajv2020 = Ajv2020Module.default as unknown as new (options: { allErrors: boolean; strict: boolean }) => {
  compile(schema: object): (data: unknown) => boolean;
};
const addFormats = addFormatsModule.default as unknown as (validator: unknown) => void;

const document = JSON.parse(fs.readFileSync(new URL("../generated/openapi/openapi.json", import.meta.url), "utf8")) as any;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

export async function rejectLegacyJwt(c: Context, next: Next) {
  if (c.req.query("jwt") !== undefined) {
    return c.json({ error: { code: "UNAUTHORIZED", message: "JWT query parameters are not permitted" } }, 401);
  }
  await next();
}

export function validateJsonBody(operationId: string) {
  const operation = Object.values(document.paths as Record<string, any>)
    .flatMap((pathItem: any) => ["get", "post", "put", "delete", "patch"].map((method) => pathItem[method]).filter(Boolean))
    .find((operation: any) => operation.operationId === operationId);
  const requestBody = operation?.requestBody;
  const schema = requestBody?.content?.["application/json"]?.schema;
  // Compile once per route: compiling per request re-processes the whole spec and grows Ajv's cache without bound.
  const validate = schema ? ajv.compile({ ...document, ...schema }) : undefined;

  return async (c: Context, next: Next) => {
    if (!requestBody) return next();
    const contentType = c.req.header("content-type")?.split(";")[0];
    if (contentType !== "application/json" || !c.req.raw.body) {
      return c.json({ error: { code: "INVALID_REQUEST", message: "Content-Type must be application/json" } }, 400);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid JSON body" } }, 400);
    }
    if (validate) {
      if (!validate(body)) {
        return c.json({ error: { code: "INVALID_REQUEST", message: "Request body does not match the API contract" } }, 400);
      }
    }
    await next();
  };
}
