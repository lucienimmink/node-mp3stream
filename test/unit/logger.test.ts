import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import createLogger from "../../src/modules/logger.ts";

test("logger writes info and errors to main-branch log files", async () => {
  const originalDirectory = process.cwd();
  const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-logger-"));
  let logger: ReturnType<typeof createLogger> | undefined;

  try {
    process.chdir(temporaryDirectory);
    logger = createLogger("logger-test");
    const finished = once(logger, "finish");
    logger.info("info log test");
    logger.error("error log test");
    logger.end();
    await finished;

    const applicationLog = readFileSync("./logs/mp3stream.log", "utf8");
    const errorLog = readFileSync("./logs/error.log", "utf8");
    assert.match(applicationLog, /\[logger-test\] info: info log test/);
    assert.match(errorLog, /\[logger-test\] error: error log test/);
  } finally {
    if (logger && !logger.closed) logger.close();
    process.chdir(originalDirectory);
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
