import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const generatedFiles = [
  "src/generated/openapi/openapi.json",
  "src/generated/openapi/schema.d.ts",
  "src/generated/openapi/manifest.json",
];
const snapshot = new Map(
  generatedFiles.map((file) => {
    try {
      return [file, readFileSync(file)];
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return [file, null];
      }
      throw error;
    }
  })
);

execFileSync(
  process.execPath,
  [
    "node_modules/@redocly/cli/bin/cli.js",
    "bundle",
    "api-spec/openapi.yaml",
    "--output",
    "src/generated/openapi/openapi.json",
  ],
  { stdio: "inherit" }
);
execFileSync(process.execPath, ["scripts/generate-openapi.mjs"], {
  stdio: "inherit",
});

const changedFiles = generatedFiles.filter((file) => {
  const previous = snapshot.get(file);
  try {
    const current = readFileSync(file);
    return previous === null || !previous.equals(current);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return previous !== null;
    }
    throw error;
  }
});
if (changedFiles.length > 0) {
  throw new Error(`Generated OpenAPI output is stale: ${changedFiles.join(", ")}`);
}
