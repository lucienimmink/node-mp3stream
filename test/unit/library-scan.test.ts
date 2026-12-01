import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  getLibraryScanProgress,
  startLibraryScan,
  type ScanRuntime,
} from "../../src/modules/libraryScan.ts";

test("library scan starts the scanner and updates progress", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-scan-"));
  const musicPath = path.join(directory, "music");
  const databasePath = path.join(directory, "database");
  const previousMusicPath = process.env.MUSICPATH;
  const previousMusicDb = process.env.MUSICDB;
  process.env.MUSICPATH = musicPath;
  process.env.MUSICDB = databasePath;

  const scannerScript = `
    const fs = require("node:fs");
    const path = require("node:path");
    fs.writeFileSync(path.join(process.env.MUSICDB, "progress.txt"), "100");
    process.stdout.write("test scan complete");
  `;
  const runtime: ScanRuntime = {
    checkPython: async (executable) => {
      assert.equal(executable, process.env.PYTHON_EXECUTABLE || (process.platform === "win32" ? "python" : "python3"));
    },
    spawnScanner: (executable, args) => {
      assert.ok(executable);
      assert.equal(args[0], path.resolve("node_modules/scanner.py/scanner.py"));
      assert.equal(args[1], musicPath);
      assert.equal(args[2], "--destpath");
      assert.equal(args[3], databasePath);
      return spawn(process.execPath, ["-e", scannerScript], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
  };

  try {
    await startLibraryScan(runtime);
    assert.equal(getLibraryScanProgress().status, "scanning");

    const deadline = Date.now() + 3000;
    while (getLibraryScanProgress().status !== "ready" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.deepEqual(getLibraryScanProgress(), {
      progress: "100",
      status: "ready",
    });
  } finally {
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    if (previousMusicDb === undefined) delete process.env.MUSICDB;
    else process.env.MUSICDB = previousMusicDb;
    rmSync(directory, { recursive: true, force: true });
  }
});
