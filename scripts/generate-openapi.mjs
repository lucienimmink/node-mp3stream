import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const specPath = "api-spec/openapi.yaml";
const outputDirectory = "src/generated/openapi";
const outputPath = path.join(outputDirectory, "schema.d.ts");
const manifestPath = path.join(outputDirectory, "manifest.json");

mkdirSync(outputDirectory, { recursive: true });
execFileSync(
  process.execPath,
  ["tools/openapi/node_modules/openapi-typescript/bin/cli.js", specPath, "--output", outputPath],
  { stdio: "inherit" }
);

let schema = readFileSync(outputPath, "utf8");
schema = `/**\n * THIS FILE IS GENERATED.\n * DO NOT EDIT.\n * Source: ${specPath}\n */\n${schema}`;
writeFileSync(outputPath, schema);

const specCommit = execFileSync("git", ["-C", "api-spec", "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
const generatorPackage = JSON.parse(
  readFileSync("tools/openapi/node_modules/openapi-typescript/package.json", "utf8")
);
const manifest = {
  specCommit,
  generatedAt: execFileSync("git", ["-C", "api-spec", "show", "-s", "--format=%cI", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  generator: "openapi-typescript",
  generatorVersion: generatorPackage.version,
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
