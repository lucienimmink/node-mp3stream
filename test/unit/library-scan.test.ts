import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  getLibraryScanProgress,
  resumeLibraryScan,
  startLibraryScan,
  startMusicBrainzLookup,
  type ScanRuntime,
} from "../../src/library/scan.ts";

test("the progress a failed scan left before a restart is not a scan that runs", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-scan-"));
  const previousMusicDb = process.env.MUSICDB;
  process.env.MUSICDB = directory;
  const file = path.join(directory, "progress.txt");
  try {
    // a scan started outside the server writes it now
    writeFileSync(file, "42");
    assert.deepEqual(getLibraryScanProgress(), { progress: "42", status: "scanning" });
    const before = new Date(Date.now() - 6 * 60_000);
    for (const left of ["0", "42", "lookup:10"]) {
      writeFileSync(file, left);
      utimesSync(file, before, before);
      assert.deepEqual(getLibraryScanProgress(), { status: "ready" });
    }
  } finally {
    if (previousMusicDb === undefined) delete process.env.MUSICDB;
    else process.env.MUSICDB = previousMusicDb;
    rmSync(directory, { recursive: true, force: true });
  }
});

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

/**
 * A scanner the test drives: each line on stdin is either `progress <text>`,
 * written to progress.txt, or `exit <code>`.
 */
const drivenScanner = `
  const fs = require("node:fs");
  const path = require("node:path");
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\\n")) >= 0) {
      const [command, ...rest] = buffer.slice(0, index).split(" ");
      buffer = buffer.slice(index + 1);
      if (command === "progress") fs.writeFileSync(path.join(process.env.MUSICDB, "progress.txt"), rest.join(" "));
      if (command === "lookup") fs.writeFileSync(path.join(process.env.MUSICDB, "lookup-progress.json"), rest.join(" "));
      if (command === "exit") process.exit(Number(rest[0]));
    }
  });
`;

interface DrivenRun {
  args: string[];
  send(line: string): void;
}

function drivenSetup(options: Partial<ScanRuntime> = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-scan-"));
  const previousMusicPath = process.env.MUSICPATH;
  const previousMusicDb = process.env.MUSICDB;
  const database = path.join(directory, "database");
  process.env.MUSICPATH = path.join(directory, "music");
  process.env.MUSICDB = database;
  const runs: DrivenRun[] = [];
  const runtime: ScanRuntime = {
    checkPython: async () => {},
    spawnScanner: (_executable, args) => {
      const child = spawn(process.execPath, ["-e", drivenScanner], { stdio: ["pipe", "pipe", "pipe"] });
      // a child that has exited closes its stdin: writing to it then fails with EPIPE (at once on Windows)
      child.stdin?.on("error", () => {});
      const send = (line: string) => {
        if (child.exitCode !== null || child.signalCode !== null || !child.stdin?.writable) return;
        child.stdin.write(`${line}\n`);
      };
      runs.push({ args: args.slice(4), send });
      return child;
    },
    ...options,
  };
  const until = async (check: () => boolean, message?: string) => {
    const deadline = Date.now() + 5000;
    while (!check() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(check(), message);
  };
  const outstanding = () => {
    const file = path.join(database, "scan-pending.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  };
  const cleanup = async () => {
    // end whatever still runs, so the next test starts with an idle queue
    for (let i = 0; i < 20 && getLibraryScanProgress().status !== "ready" && getLibraryScanProgress().status !== "error"; i++) {
      runs.at(-1)?.send("exit 0");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    if (previousMusicDb === undefined) delete process.env.MUSICDB;
    else process.env.MUSICDB = previousMusicDb;
    rmSync(directory, { recursive: true, force: true });
  };
  return { runs, runtime, until, outstanding, cleanup };
}

test("a scan reports its lookup pass as looking-up, and is ready only when the scanner ends", async () => {
  const { runs, runtime, until, cleanup } = drivenSetup();
  try {
    await startLibraryScan(runtime);
    runs[0]!.send("progress 42.50");
    await until(() => getLibraryScanProgress().progress === "42.50");
    assert.deepEqual(getLibraryScanProgress(), { progress: "42.50", status: "scanning" });

    // the scan is done and the collection written, but the lookup is still to come
    runs[0]!.send("progress 100");
    await until(() => getLibraryScanProgress().progress === "100");
    assert.deepEqual(getLibraryScanProgress(), { progress: "100", status: "scanning" });

    runs[0]!.send("progress lookup:0");
    await until(() => getLibraryScanProgress().status === "looking-up");
    assert.deepEqual(getLibraryScanProgress(), { progress: 0, status: "looking-up" });
    runs[0]!.send("progress lookup:42");
    await until(() => getLibraryScanProgress().progress === 42);
    assert.deepEqual(getLibraryScanProgress(), { progress: 42, status: "looking-up" });

    runs[0]!.send("progress 100");
    await until(() => getLibraryScanProgress().progress === "100");
    assert.equal(getLibraryScanProgress().status, "scanning");
    runs[0]!.send("exit 0");
    await until(() => getLibraryScanProgress().status === "ready");
    assert.deepEqual(getLibraryScanProgress(), { progress: "100", status: "ready" });
  } finally {
    await cleanup();
  }
});

test("a lookup runs the scanner with --lookup-only and reports looking-up from the start", async () => {
  const { runs, runtime, until, outstanding, cleanup } = drivenSetup();
  try {
    await startMusicBrainzLookup(runtime);
    assert.deepEqual(runs.map((run) => run.args), [["--lookup-only"]]);
    assert.deepEqual(getLibraryScanProgress(), { progress: 0, status: "looking-up" });
    assert.deepEqual(outstanding(), { lookup: true });

    // scanner.py truncates progress.txt, and writes 100 when there is nothing to look up
    runs[0]!.send("progress 100");
    await until(() => getLibraryScanProgress().progress === 100);
    assert.equal(getLibraryScanProgress().status, "looking-up");
    runs[0]!.send("exit 0");
    await until(() => getLibraryScanProgress().status === "ready");
    assert.equal(outstanding(), undefined);
  } finally {
    await cleanup();
  }
});

test("a lookup tells what it does, as the scanner writes it", async () => {
  const { runs, runtime, until, cleanup } = drivenSetup();
  try {
    await startMusicBrainzLookup(runtime);
    runs[0]!.send("progress lookup:37");
    runs[0]!.send(`lookup ${JSON.stringify({ step: "indexing", done: 0, total: 3260, found: 0, source: "canonical data" })}`);
    await until(() => getLibraryScanProgress().lookup !== undefined);
    assert.deepEqual(getLibraryScanProgress(), {
      progress: 37,
      status: "looking-up",
      lookup: { step: "indexing", done: 0, total: 3260, found: 0, source: "canonical data" },
    });

    const searching = {
      step: "searching",
      done: 812,
      total: 3260,
      found: 640,
      source: "ListenBrainz",
      current: "Opeth – Damnation",
      unavailable: ["MusicBrainz"],
    };
    runs[0]!.send(`lookup ${JSON.stringify({ ...searching, extra: "not in the spec" })}`);
    await until(() => getLibraryScanProgress().lookup?.step === "searching");
    assert.deepEqual(getLibraryScanProgress().lookup, searching);

    // what the spec does not allow is not sent
    runs[0]!.send(`lookup ${JSON.stringify({ step: "guessing", done: 1, total: 2, found: 0 })}`);
    await until(() => getLibraryScanProgress().lookup === undefined);
    runs[0]!.send("lookup not json");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(getLibraryScanProgress().lookup, undefined);

    runs[0]!.send("exit 0");
    await until(() => getLibraryScanProgress().status === "ready");
    assert.equal(getLibraryScanProgress().lookup, undefined);
  } finally {
    await cleanup();
  }
});

test("the lookup progress a stopped scanner left is not sent", async () => {
  const { runs, runtime, until, cleanup } = drivenSetup();
  try {
    mkdirSync(process.env.MUSICDB!, { recursive: true });
    const file = path.join(process.env.MUSICDB!, "lookup-progress.json");
    writeFileSync(file, JSON.stringify({ step: "searching", done: 5, total: 9, found: 1 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    await startMusicBrainzLookup(runtime);
    runs[0]!.send("progress lookup:10");
    await until(() => getLibraryScanProgress().progress === 10);
    assert.deepEqual(getLibraryScanProgress(), { progress: 10, status: "looking-up" });
  } finally {
    await cleanup();
  }
});

test("lookups share the queue with scans", async () => {
  const { runs, runtime, until, outstanding, cleanup } = drivenSetup();
  const args = () => runs.map((run) => run.args);
  try {
    // a lookup during a scan waits for it; a second one is dropped
    await startLibraryScan(runtime, ["Opeth/Damnation"]);
    await startMusicBrainzLookup(runtime);
    await startMusicBrainzLookup(runtime);
    assert.deepEqual(outstanding(), { folders: ["Opeth/Damnation"], lookup: true });
    // a scan asked for meanwhile goes first
    await startLibraryScan(runtime, ["Ulver/Shadows"]);
    runs[0]!.send("exit 0");
    await until(() => runs.length === 2);
    assert.deepEqual(runs[1]!.args, ["--only", "Ulver/Shadows"]);
    runs[1]!.send("exit 0");
    await until(() => runs.length === 3);
    assert.deepEqual(runs[2]!.args, ["--lookup-only"]);

    // a scan asked for during a lookup waits for it
    await startLibraryScan(runtime);
    assert.equal(getLibraryScanProgress().status, "looking-up");
    assert.deepEqual(outstanding(), {});
    runs[2]!.send("exit 0");
    await until(() => runs.length === 4);
    assert.deepEqual(runs[3]!.args, []);

    // a lookup during the scan's own lookup pass is dropped
    runs[3]!.send("progress lookup:5");
    await until(() => getLibraryScanProgress().status === "looking-up");
    await startMusicBrainzLookup(runtime);
    assert.deepEqual(outstanding(), {});
    runs[3]!.send("exit 0");
    await until(() => getLibraryScanProgress().status === "ready");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(runs.length, 4);

    // a waiting scan of the library makes a waiting lookup unnecessary
    await startLibraryScan(runtime, ["Opeth/Deliverance"]);
    await startMusicBrainzLookup(runtime);
    await startLibraryScan(runtime);
    assert.deepEqual(outstanding(), {});
    runs[4]!.send("exit 0");
    await until(() => runs.length === 6);
    assert.deepEqual(runs[5]!.args, []);
    // and no lookup follows it: the scan did its own
    runs[5]!.send("exit 0");
    await until(() => getLibraryScanProgress().status === "ready");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(args().slice(4), [["--only", "Opeth/Deliverance"], []]);
  } finally {
    await cleanup();
  }
});

test("a waiting lookup is finished after a restart", async () => {
  const { runs, runtime, until, outstanding, cleanup } = drivenSetup();
  try {
    mkdirSync(process.env.MUSICDB!, { recursive: true });
    writeFileSync(path.join(process.env.MUSICDB!, "scan-pending.json"), JSON.stringify({ lookup: true }));
    await resumeLibraryScan(runtime);
    assert.deepEqual(runs.map((run) => run.args), [["--lookup-only"]]);
    runs[0]!.send("exit 0");
    await until(() => outstanding() === undefined);

    writeFileSync(path.join(process.env.MUSICDB!, "scan-pending.json"), JSON.stringify({ folders: ["Opeth/Damnation"], lookup: true }));
    await resumeLibraryScan(runtime);
    assert.deepEqual(runs[1]!.args, ["--only", "Opeth/Damnation"]);
    runs[1]!.send("exit 0");
    await until(() => runs.length === 3);
    assert.deepEqual(runs[2]!.args, ["--lookup-only"]);
  } finally {
    await cleanup();
  }
});

test("a scan another scan's lock blocks stays pending and starts again", async () => {
  const { runs, runtime, until, outstanding, cleanup } = drivenSetup({ lockRetryMs: 300 });
  try {
    await startLibraryScan(runtime, ["Opeth/Damnation"]);
    runs[0]!.send("exit 75");
    await until(() => getLibraryScanProgress().progress === undefined);
    // the other scan's progress is not ours
    assert.deepEqual(getLibraryScanProgress(), { status: "scanning" });
    assert.deepEqual(outstanding(), { folders: ["Opeth/Damnation"] });

    await until(() => runs.length === 2, "the scan is started again");
    assert.deepEqual(runs[1]!.args, ["--only", "Opeth/Damnation"]);
    runs[1]!.send("exit 0");
    await until(() => getLibraryScanProgress().status === "ready");
    assert.equal(outstanding(), undefined);
  } finally {
    await cleanup();
  }
});

test("a scan the lock blocks for too long is an error", async () => {
  const { runs, runtime, until, outstanding, cleanup } = drivenSetup({ lockRetryMs: 50, lockGiveUpMs: 0 });
  try {
    await startLibraryScan(runtime);
    runs[0]!.send("exit 75");
    await until(() => getLibraryScanProgress().status === "error");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(runs.length, 1);
    assert.equal(outstanding(), undefined);
  } finally {
    await cleanup();
  }
});
