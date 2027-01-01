import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

test("settings come from .env, unless the environment has them, and the file may be missing", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-env-"));
  const script = `await import(${JSON.stringify(new URL("../../src/platform/env.ts", import.meta.url).href)});
    console.log(JSON.stringify([process.env.FROM_FILE, process.env.FROM_BOTH]));`;
  const settings = () => {
    const { stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, FROM_BOTH: "environment" },
    });
    assert.notEqual(stdout, "", stderr);
    return JSON.parse(stdout);
  };
  try {
    assert.deepEqual(settings(), [null, "environment"]);
    writeFileSync(path.join(directory, ".env"), 'FROM_FILE="two words"\nFROM_BOTH=file\n');
    assert.deepEqual(settings(), ["two words", "environment"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
