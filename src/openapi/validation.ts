import fs from "node:fs";
import YAML from "yaml";
import type { Context, Next } from "hono";
import * as Ajv2020Module from "ajv/dist/2020.js";
import * as addFormatsModule from "ajv-formats";

const Ajv2020 = Ajv2020Module.default as unknown as new (options: { allErrors: boolean; strict: boolean }) => {
  compile(schema: object): (data: unknown) => boolean;
};
const addFormats = addFormatsModule.default as unknown as (validator: unknown) => void;

const document = YAML.parse(fs.readFileSync("./api-spec/openapi.yaml", "utf8")) as any;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

export async function rejectLegacyJwt(c: Context, next: Next) {
  if (c.req.query("jwt") !== undefined) {
    return c.json({ error: { code: "UNAUTHORIZED", message: "JWT query parameters are not permitted" } }, 401);
  }
  await next();
}

export function validateJsonBody(operationId: string) {
  return async (c: Context, next: Next) => {
    const operation = Object.values(document.paths as Record<string, any>)
      .flatMap((pathItem: any) => ["get", "post", "put", "delete", "patch"].map((method) => pathItem[method]).filter(Boolean))
      .find((operation: any) => operation.operationId === operationId);
    const requestBody = operation?.requestBody;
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
    const schema = requestBody.content?.["application/json"]?.schema;
    if (schema) {
      const validate = ajv.compile({ ...document, ...schema });
      if (!validate(body)) {
        return c.json({ error: { code: "INVALID_REQUEST", message: "Request body does not match the API contract" } }, 400);
      }
    }
    await next();
  };
}
