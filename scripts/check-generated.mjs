import { execFileSync } from "node:child_process";

execFileSync(
  process.execPath,
  ["scripts/generate-openapi.mjs"],
  { stdio: "inherit" }
);

const diff = execFileSync(
  "git",
  ["--no-pager", "diff", "--exit-code", "--", "src/generated/openapi"],
  { encoding: "utf8" }
);
