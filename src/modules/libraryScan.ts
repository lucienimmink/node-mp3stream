import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import createLogger from "./logger.ts";
import { publishSse } from "./sseClients.ts";

type ScanStatus = "ready" | "scanning" | "error";
export interface LibraryScanProgress {
  progress?: string | number;
  status: ScanStatus;
}

const logger = createLogger("rescan");
const scannerFile = path.resolve("./node_modules/scanner.py/scanner.py");
const progressEvent = "library.scan-progress";
const pollIntervalMs = 1000;

export interface ScanRuntime {
  checkPython(executable: string): Promise<void>;
  spawnScanner(executable: string, args: string[]): ChildProcess;
}

const defaultRuntime: ScanRuntime = {
  checkPython,
  spawnScanner: (executable, args) =>
    spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] }),
};

let activeScan: ChildProcess | undefined;
/** The folders the running scan scans; undefined for the whole library. */
let activeFolders: string[] | undefined;
/** What to scan once the running scan is done: the library, or folders. */
let pending: { folders?: Set<string> } | undefined;
let scanTimer: NodeJS.Timeout | undefined;
let scanStatus: ScanStatus | undefined;

function getProgressFile(): string {
  return path.resolve(process.env.MUSICDB || "./public/data", "progress.txt");
}

/** The scans still to do, kept so a restart finishes them. */
function getOutstandingFile(): string {
  return path.resolve(process.env.MUSICDB || "./public/data", "scan-pending.json");
}

/** Writes what the running and the waiting scan still have to do; nothing left removes it. */
function saveOutstanding(): void {
  const file = getOutstandingFile();
  try {
    const running = activeScan ? { folders: activeFolders } : undefined;
    const work = [running, pending].filter((scan) => scan !== undefined);
    if (!work.length) {
      rmSync(file, { force: true });
      return;
    }
    const full = work.some((scan) => !scan.folders);
    const folders = [...new Set(work.flatMap((scan) => [...(scan.folders ?? [])]))];
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(full ? {} : { folders }), "utf8");
  } catch (error) {
    logger.error(`Unable to remember the scans to do: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Finishes the scans a restart stopped, as a scan of only uploaded folders
 * would otherwise leave their files out of the collection.
 */
export async function resumeLibraryScan(runtime: ScanRuntime = defaultRuntime): Promise<void> {
  const file = getOutstandingFile();
  if (!existsSync(file)) return;
  let folders: string[] | undefined;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { folders?: unknown };
    folders = Array.isArray(saved.folders) ? saved.folders.filter((folder): folder is string => typeof folder === "string") : undefined;
  } catch {
    folders = undefined;
  }
  logger.info(folders ? `Finishing the scan of ${folders.join(", ")} that a restart stopped` : "Finishing the library scan that a restart stopped");
  await startLibraryScan(runtime, folders?.length ? folders : undefined);
}

function readProgressValue(): string | undefined {
  const progressFile = getProgressFile();
  if (!existsSync(progressFile)) return undefined;
  return readFileSync(progressFile, "utf8").trim();
}

export function getLibraryScanProgress(): LibraryScanProgress {
  const progress = readProgressValue();
  const status =
    scanStatus ??
    (progress === undefined || progress === "100" ? "ready" : "scanning");

  if (progress === undefined) {
    return status === "scanning" ? { progress: 0, status } : { status };
  }
  return { progress, status };
}

async function checkPython(executable: string): Promise<void> {
  const version = await new Promise<string>((resolve, reject) => {
    execFile(executable, ["--version"], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout || stderr);
    });
  });

  if (!/^Python 3(?:\.|$)/.test(version.trim())) {
    throw new Error(`Python 3 is required; found: ${version.trim() || "unknown version"}`);
  }
}

function sendProgress(data: LibraryScanProgress): void {
  void publishSse(progressEvent, data);
}

function scheduleProgressPoll(): void {
  if (!activeScan) return;
  scanTimer = setTimeout(() => {
    if (!activeScan) return;
    const progress = getLibraryScanProgress();
    sendProgress(progress);
    if (progress.status !== "ready") scheduleProgressPoll();
  }, pollIntervalMs);
  scanTimer.unref();
}

let nextRuntime: ScanRuntime = defaultRuntime;

/** Starts the scan that waited for the one that just ended. */
function startPending(): void {
  const next = pending;
  pending = undefined;
  if (!next) return;
  startLibraryScan(nextRuntime, next.folders && [...next.folders]).catch((error: unknown) => {
    logger.error(`Unable to start the waiting scan: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/**
 * Scans the music library, or with `folders` (relative to MUSICPATH) only
 * those, keeping the rest of node-music.json. One scan runs at a time: a
 * scan asked for while one runs waits for it, and waiting folder scans join.
 */
export async function startLibraryScan(
  runtime: ScanRuntime = defaultRuntime,
  folders?: string[]
): Promise<void> {
  const only = folders && [...new Set(folders)];
  if (only && !only.length) return;
  if (activeScan) {
    if (!only && !activeFolders) {
      logger.info("A music library scan is already running");
      return;
    }
    // the whole library wins over folders; folders join
    pending =
      !only || (pending && !pending.folders)
        ? {}
        : { folders: new Set([...(pending?.folders ?? []), ...only]) };
    logger.info(only ? `Scanning ${only.join(", ")} after the running scan` : "Scanning the music library after the running scan");
    nextRuntime = runtime;
    saveOutstanding();
    return;
  }

  const musicPath = process.env.MUSICPATH;
  const databasePath = process.env.MUSICDB;
  if (!musicPath || !databasePath) {
    throw new Error(`MUSICPATH (${musicPath || "not set"}) and MUSICDB (${databasePath || "not set"}) must be configured before scanning`);
  }

  const python =
    process.env.PYTHON_EXECUTABLE ||
    (process.platform === "win32" ? "python" : "python3");

  try {
    await runtime.checkPython(python);
  } catch (error) {
    logger.error(
      `Python 3 is required to scan files: ${error instanceof Error ? error.message : String(error)}`
    );
    throw error;
  }

  logger.info("Python 3 is installed; starting music library scan");

  mkdirSync(databasePath, { recursive: true });
  writeFileSync(getProgressFile(), "0", "utf8");

  const child = runtime.spawnScanner(python, [
    scannerFile,
    musicPath,
    "--destpath",
    databasePath,
    ...(only ?? []).flatMap((folder) => ["--only", folder]),
  ]);
  activeScan = child;
  activeFolders = only;
  saveOutstanding();
  if (only) logger.info(`Scanning only ${only.join(", ")}`);
  scanStatus = "scanning";

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => logger.info(chunk.trimEnd()));
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => logger.error(chunk.trimEnd()));

  child.once("error", (error) => {
    if (activeScan !== child) return;
    logger.error(`Unable to start music scan: ${error.message}`);
    activeScan = undefined;
    activeFolders = undefined;
    saveOutstanding();
    scanStatus = "error";
    if (scanTimer) clearTimeout(scanTimer);
    sendProgress({ ...getLibraryScanProgress(), status: "error" });
    startPending();
  });

  child.once("close", (code, signal) => {
    if (activeScan !== child) return;
    activeScan = undefined;
    activeFolders = undefined;
    saveOutstanding();
    if (scanTimer) clearTimeout(scanTimer);

    if (code === 0) {
      scanStatus = "ready";
      logger.info("Music library scan completed");
      sendProgress(getLibraryScanProgress());
    } else {
      scanStatus = "error";
      logger.error(
        `Music library scan failed (exit code ${code ?? "unknown"}${signal ? `, signal ${signal}` : ""})`
      );
      sendProgress({ ...getLibraryScanProgress(), status: "error" });
    }
    startPending();
  });

  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });

  sendProgress({ progress: 0, status: "scanning" });
  scheduleProgressPoll();
}
