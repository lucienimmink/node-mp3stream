import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  getLibraryScanProgress,
  resumeLibraryScan,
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

test("a folder scan names its folders, and scans asked for meanwhile wait and join", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-scan-"));
  const previousMusicPath = process.env.MUSICPATH;
  const previousMusicDb = process.env.MUSICDB;
  process.env.MUSICPATH = path.join(directory, "music");
  process.env.MUSICDB = path.join(directory, "database");

  const runs: string[][] = [];
  const finish: (() => void)[] = [];
  const runtime: ScanRuntime = {
    checkPython: async () => {},
    spawnScanner: (_executable, args) => {
      runs.push(args.slice(4));
      // a scan that runs until the test lets it end
      const child = spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      finish.push(() => child.stdin?.end());
      return child;
    },
  };
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!check() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(check());
  };

  try {
    await startLibraryScan(runtime, ["Opeth/Damnation"]);
    await startLibraryScan(runtime, ["Opeth/Deliverance"]);
    await startLibraryScan(runtime, ["Opeth/Ghost Reveries", "Opeth/Deliverance"]);
    assert.deepEqual(runs, [["--only", "Opeth/Damnation"]]);

    finish[0]!();
    await until(() => runs.length === 2);
    assert.deepEqual(runs[1], ["--only", "Opeth/Deliverance", "--only", "Opeth/Ghost Reveries"]);

    // a full scan asked for meanwhile wins over waiting folders
    await startLibraryScan(runtime, ["Ulver/Shadows"]);
    await startLibraryScan(runtime);
    finish[1]!();
    await until(() => runs.length === 3);
    assert.deepEqual(runs[2], []);

    // and a full scan does not wait for another full scan
    await startLibraryScan(runtime);
    finish[2]!();
    await until(() => getLibraryScanProgress().status === "ready");
    assert.equal(runs.length, 3);
  } finally {
    for (const end of finish) end();
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    if (previousMusicDb === undefined) delete process.env.MUSICDB;
    else process.env.MUSICDB = previousMusicDb;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a scan that a restart stopped is finished at startup", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-scan-"));
  const previousMusicPath = process.env.MUSICPATH;
  const previousMusicDb = process.env.MUSICDB;
  const database = path.join(directory, "database");
  process.env.MUSICPATH = path.join(directory, "music");
  process.env.MUSICDB = database;
  const outstanding = path.join(database, "scan-pending.json");

  const runs: string[][] = [];
  let finish = () => {};
  const runtime: ScanRuntime = {
    checkPython: async () => {},
    spawnScanner: (_executable, args) => {
      runs.push(args.slice(4));
      const child = spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      finish = () => child.stdin?.end();
      return child;
    },
  };
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!check() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(check());
  };

  try {
    // nothing was left to do
    await resumeLibraryScan(runtime);
    assert.deepEqual(runs, []);

    // a running scan is remembered until it is done
    await startLibraryScan(runtime, ["Opeth/Damnation"]);
    assert.deepEqual(JSON.parse(readFileSync(outstanding, "utf8")), { folders: ["Opeth/Damnation"] });
    await startLibraryScan(runtime, ["Ulver/Shadows"]);
    assert.deepEqual(JSON.parse(readFileSync(outstanding, "utf8")), { folders: ["Opeth/Damnation", "Ulver/Shadows"] });
    finish();
    // finish ends the latest scan, so the waiting one has to have started
    await until(() => runs.length === 2);
    finish();
    await until(() => !existsSync(outstanding));

    // what a restart stopped
    mkdirSync(database, { recursive: true });
    writeFileSync(outstanding, JSON.stringify({ folders: ["Opeth/Deliverance"] }));
    runs.length = 0;
    await resumeLibraryScan(runtime);
    assert.deepEqual(runs, [["--only", "Opeth/Deliverance"]]);
    finish();
    // the scan still writes to MUSICDB when it ends
    await until(() => !existsSync(outstanding));
  } finally {
    finish();
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    if (previousMusicDb === undefined) delete process.env.MUSICDB;
    else process.env.MUSICDB = previousMusicDb;
    rmSync(directory, { recursive: true, force: true });
  }
});
