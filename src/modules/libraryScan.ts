import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
let scanTimer: NodeJS.Timeout | undefined;
let scanStatus: ScanStatus | undefined;

function getProgressFile(): string {
  return path.resolve(process.env.MUSICDB || "./public/data", "progress.txt");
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

export async function startLibraryScan(
  runtime: ScanRuntime = defaultRuntime
): Promise<void> {
  if (activeScan) {
    logger.info("A music library scan is already running");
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
  ]);
  activeScan = child;
  scanStatus = "scanning";

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => logger.info(chunk.trimEnd()));
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => logger.error(chunk.trimEnd()));

  child.once("error", (error) => {
    if (activeScan !== child) return;
    logger.error(`Unable to start music scan: ${error.message}`);
    activeScan = undefined;
    scanStatus = "error";
    if (scanTimer) clearTimeout(scanTimer);
    sendProgress({ ...getLibraryScanProgress(), status: "error" });
  });

  child.once("close", (code, signal) => {
    if (activeScan !== child) return;
    activeScan = undefined;
    if (scanTimer) clearTimeout(scanTimer);

    if (code === 0) {
      scanStatus = "ready";
      logger.info("Music library scan completed");
      sendProgress(getLibraryScanProgress());
      return;
    }

    scanStatus = "error";
    logger.error(
      `Music library scan failed (exit code ${code ?? "unknown"}${signal ? `, signal ${signal}` : ""})`
    );
    sendProgress({ ...getLibraryScanProgress(), status: "error" });
  });

  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });

  sendProgress({ progress: 0, status: "scanning" });
  scheduleProgressPoll();
}
