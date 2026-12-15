import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import YAML from "yaml";
import { operationImplementations } from "../../src/openapi/registry.ts";

test("every operation has a unique operationId", () => {
  const spec = YAML.parse(fs.readFileSync("api-spec/openapi.yaml", "utf8"));
  const operationIds: string[] = [];
  for (const pathItem of Object.values(spec.paths) as any[]) {
    for (const method of ["get", "post", "put", "delete", "patch", "options", "head", "trace"]) {
      if (pathItem[method]?.operationId) operationIds.push(pathItem[method].operationId);
    }
  }
  assert.equal(new Set(operationIds).size, operationIds.length);
  assert.equal(operationIds.length, 35);
});

test("every operation in the spec is implemented", () => {
  const spec = YAML.parse(fs.readFileSync("api-spec/openapi.yaml", "utf8"));
  const operationIds: string[] = [];
  for (const pathItem of Object.values(spec.paths) as any[]) {
    for (const method of ["get", "post", "put", "delete", "patch", "options", "head", "trace"]) {
      if (pathItem[method]?.operationId) operationIds.push(pathItem[method].operationId);
    }
  }
  assert.deepEqual(Object.keys(operationImplementations).sort(), operationIds.sort());
});
