import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import createLogger from "../platform/logger.ts";
import { publishSse } from "../platform/events.ts";
import { skipArguments } from "./lookupServices.ts";
import type { components } from "../generated/openapi/schema.d.ts";

type ScanStatus = "ready" | "scanning" | "looking-up" | "error";
type LookupProgress = components["schemas"]["LookupProgress"];
export interface LibraryScanProgress {
  progress?: string | number;
  status: ScanStatus;
  lookup?: LookupProgress;
}

const logger = createLogger("rescan");
const scannerFile = path.resolve("./node_modules/scanner.py/scanner.py");
/** The scanner writes its scanner.log where it runs: any user may write here, also in the container. */
const scannerDirectory = path.resolve("./logs");
const progressEvent = "library.scan-progress";
const pollIntervalMs = 1000;
/** The scanner writes its progress at least this often, with room for a slow file or lookup. */
const progressFreshMs = 5 * 60_000;
/** scanner.py's exit code when another scan holds its lock (EX_TEMPFAIL). */
const exitLocked = 75;
const lookupPrefix = "lookup:";

export interface ScanRuntime {
  checkPython(executable: string): Promise<void>;
  spawnScanner(executable: string, args: string[]): ChildProcess;
  /** How long to wait before trying a scan another scan's lock blocked again. */
  lockRetryMs?: number;
  /** How long to keep trying before a blocked scan is an error. */
  lockGiveUpMs?: number;
}

const defaultRuntime: ScanRuntime = {
  checkPython,
  spawnScanner: (executable, args) => {
    mkdirSync(scannerDirectory, { recursive: true });
    return spawn(executable, args, { cwd: scannerDirectory, stdio: ["ignore", "pipe", "pipe"] });
  },
};

/** A scan of the library (no folders), of some folders, or a MusicBrainz lookup without a scan. */
type Work = { kind: "scan"; folders?: string[] | undefined } | { kind: "lookup" };

interface Active {
  work: Work;
  runtime: ScanRuntime;
  /** The scanner process; undefined while waiting for another scan's lock. */
  child?: ChildProcess | undefined;
  /** When the scanner process started, in ms. */
  startedAt?: number;
  /** When another scan's lock first blocked this work. */
  blockedSince?: number;
  retryTimer?: NodeJS.Timeout | undefined;
}

let active: Active | undefined;
/** The scan to do once the running work is done: the library, or folders. */
let pending: { folders?: Set<string> } | undefined;
/** Whether a lookup waits for the running work. */
let pendingLookup = false;
let scanTimer: NodeJS.Timeout | undefined;
let scanStatus: ScanStatus | undefined;
let nextRuntime: ScanRuntime = defaultRuntime;

function getProgressFile(): string {
  return path.resolve(process.env.MUSICDB || "./public/data", "progress.txt");
}

/** What the lookup does, as scanner.py 3.3 writes it while the lookup runs. */
function getLookupProgressFile(): string {
  return path.resolve(process.env.MUSICDB || "./public/data", "lookup-progress.json");
}

const lookupSteps = new Set(["indexing", "reading", "searching"]);
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
const name = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;

/**
 * The scanner's lookup-progress.json, with only the fields and values the
 * spec allows; undefined when there is none, or one older than this scanner
 * process (left by a scanner that was stopped).
 */
function readLookupProgress(since: number | undefined): LookupProgress | undefined {
  const file = getLookupProgressFile();
  try {
    // a second's slack: some file systems keep whole seconds
    if (since !== undefined && statSync(file).mtimeMs < since - 1000) return undefined;
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof saved !== "object" || saved === null) return undefined;
    const value = saved as Record<string, unknown>;
    const done = count(value.done);
    const total = count(value.total);
    const found = count(value.found);
    if (typeof value.step !== "string" || !lookupSteps.has(value.step)) return undefined;
    if (done === undefined || total === undefined || found === undefined) return undefined;
    const source = name(value.source, 64);
    const current = name(value.current, 512);
    const unavailable = Array.isArray(value.unavailable)
      ? value.unavailable.map((entry) => name(entry, 64)).filter((entry) => entry !== undefined).slice(0, 8)
      : [];
    return {
      step: value.step as LookupProgress["step"],
      done,
      total,
      found,
      ...(source && { source }),
      ...(current && { current }),
      ...(unavailable.length && { unavailable }),
    };
  } catch {
    // none yet, or caught while it is replaced
    return undefined;
  }
}

/** The scans still to do, kept so a restart finishes them. */
function getOutstandingFile(): string {
  return path.resolve(process.env.MUSICDB || "./public/data", "scan-pending.json");
}

/** Writes what the running and the waiting work still have to do; nothing left removes it. */
function saveOutstanding(): void {
  const file = getOutstandingFile();
  try {
    const scans = [
      active?.work.kind === "scan" ? { folders: active.work.folders } : undefined,
      pending && { folders: pending.folders && [...pending.folders] },
    ].filter((scan) => scan !== undefined);
    const lookup = active?.work.kind === "lookup" || pendingLookup;
    if (!scans.length && !lookup) {
      rmSync(file, { force: true });
      return;
    }
    const full = scans.some((scan) => !scan.folders);
    const folders = [...new Set(scans.flatMap((scan) => scan.folders ?? []))];
    // a scan of the library ends with a lookup of its own
    const saved = full ? {} : { ...(folders.length ? { folders } : {}), ...(lookup ? { lookup: true } : {}) };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(saved), "utf8");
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
  let lookup = false;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { folders?: unknown; lookup?: unknown };
    folders = Array.isArray(saved.folders) ? saved.folders.filter((folder): folder is string => typeof folder === "string") : undefined;
    lookup = saved.lookup === true;
  } catch {
    folders = undefined;
  }
  if (lookup && !folders?.length) {
    logger.info("Finishing the MusicBrainz lookup that a restart stopped");
    await startMusicBrainzLookup(runtime);
    return;
  }
  logger.info(folders?.length ? `Finishing the scan of ${folders.join(", ")} that a restart stopped` : "Finishing the library scan that a restart stopped");
  await startLibraryScan(runtime, folders?.length ? folders : undefined);
  if (lookup) await startMusicBrainzLookup(runtime);
}

function readProgressValue(): string | undefined {
  const progressFile = getProgressFile();
  if (!existsSync(progressFile)) return undefined;
  return readFileSync(progressFile, "utf8").trim();
}

function progressIsFresh(): boolean {
  try {
    return Date.now() - statSync(getProgressFile()).mtimeMs < progressFreshMs;
  } catch {
    return false;
  }
}

/** `lookup:42` is the lookup's progress, as a number; anything else the scan's, as written. */
function parseProgress(text: string): { lookup: boolean; progress: string | number } {
  if (!text.startsWith(lookupPrefix)) return { lookup: false, progress: text || 0 };
  const value = Number(text.slice(lookupPrefix.length));
  return { lookup: true, progress: Number.isFinite(value) ? value : 0 };
}

export function getLibraryScanProgress(): LibraryScanProgress {
  const text = readProgressValue();
  if (active) {
    const lookupOnly = active.work.kind === "lookup";
    // while another scan holds the lock, progress.txt is that scan's
    if (!active.child) return { status: lookupOnly ? "looking-up" : "scanning" };
    if (text === undefined) return { progress: 0, status: lookupOnly ? "looking-up" : "scanning" };
    const { lookup, progress } = parseProgress(text);
    if (lookup || lookupOnly) {
      const details = readLookupProgress(active.startedAt);
      return {
        progress: typeof progress === "number" ? progress : Number(progress) || 0,
        status: "looking-up",
        ...(details && { lookup: details }),
      };
    }
    // a 100 between the scan and its lookup is still the scan: ready comes when the scanner ends
    return { progress, status: "scanning" };
  }

  if (text === undefined) return { status: scanStatus === "error" ? "error" : "ready" };
  const { lookup, progress } = parseProgress(text);
  // a scan this server didn't start keeps the file fresh; an old one was left by a scan that failed or was stopped
  if (scanStatus === undefined && text !== "100" && !progressIsFresh()) return { status: "ready" };
  const status = scanStatus ?? (text === "100" ? "ready" : lookup ? "looking-up" : "scanning");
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
  if (!active?.child) return;
  scanTimer = setTimeout(() => {
    if (!active?.child) return;
    sendProgress(getLibraryScanProgress());
    scheduleProgressPoll();
  }, pollIntervalMs);
  scanTimer.unref();
}

function describe(work: Work): string {
  if (work.kind === "lookup") return "MusicBrainz lookup";
  return work.folders ? `scan of ${work.folders.join(", ")}` : "music library scan";
}

/** Starts the work that waited for the work that just ended: a scan first, then a lookup. */
function startPending(): void {
  const next = pending;
  pending = undefined;
  if (next) {
    if (!next.folders) pendingLookup = false;
    run(nextRuntime, { kind: "scan", folders: next.folders && [...next.folders] }).catch((error: unknown) => {
      logger.error(`Unable to start the waiting scan: ${error instanceof Error ? error.message : String(error)}`);
    });
    return;
  }
  if (pendingLookup) {
    pendingLookup = false;
    run(nextRuntime, { kind: "lookup" }).catch((error: unknown) => {
      logger.error(`Unable to start the waiting lookup: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/** Ends the running work; with `error`, reports it as failed. */
function finish(status: "ready" | "error"): void {
  active = undefined;
  saveOutstanding();
  if (scanTimer) clearTimeout(scanTimer);
  scanStatus = status;
  sendProgress(status === "error" ? { ...getLibraryScanProgress(), status } : getLibraryScanProgress());
  startPending();
}

/**
 * Scans the music library, or with `folders` (relative to MUSICPATH) only
 * those, keeping the rest of the collection. One scanner runs at a time: a
 * scan asked for while one runs waits for it, and waiting folder scans join.
 */
export async function startLibraryScan(
  runtime: ScanRuntime = defaultRuntime,
  folders?: string[]
): Promise<void> {
  const only = folders && [...new Set(folders)];
  if (only && !only.length) return;
  if (active) {
    if (!only && active.work.kind === "scan" && !active.work.folders) {
      logger.info("A music library scan is already running");
      return;
    }
    // the whole library wins over folders; folders join
    pending =
      !only || (pending && !pending.folders)
        ? {}
        : { folders: new Set([...(pending?.folders ?? []), ...only]) };
    // the scan of the library ends with a lookup of its own
    if (!pending.folders) pendingLookup = false;
    logger.info(only ? `Scanning ${only.join(", ")} after the running ${describe(active.work)}` : `Scanning the music library after the running ${describe(active.work)}`);
    nextRuntime = runtime;
    saveOutstanding();
    return;
  }
  await run(runtime, { kind: "scan", folders: only });
}

/**
 * Looks up missing MusicBrainz IDs for the collection without scanning. It
 * shares the queue with scans: during a scan it waits, and it is dropped
 * when the work it would do is already running or waiting.
 */
export async function startMusicBrainzLookup(runtime: ScanRuntime = defaultRuntime): Promise<void> {
  if (active) {
    const lookupRuns =
      active.work.kind === "lookup" ||
      (active.child !== undefined && readProgressValue()?.startsWith(lookupPrefix));
    if (lookupRuns) {
      logger.info("A MusicBrainz lookup is already running");
      return;
    }
    if (pendingLookup || (pending && !pending.folders)) {
      logger.info("A MusicBrainz lookup already waits for the running scan");
      return;
    }
    pendingLookup = true;
    logger.info(`Looking up MusicBrainz IDs after the running ${describe(active.work)}`);
    nextRuntime = runtime;
    saveOutstanding();
    return;
  }
  await run(runtime, { kind: "lookup" });
}

function scannerArguments(work: Work, musicPath: string, databasePath: string): string[] {
  // the web services turned off in the lookup's settings
  const base = [scannerFile, path.resolve(musicPath), "--destpath", path.resolve(databasePath), ...skipArguments()];
  if (work.kind === "lookup") return [...base, "--lookup-only"];
  return [...base, ...(work.folders ?? []).flatMap((folder) => ["--only", folder])];
}

async function run(runtime: ScanRuntime, work: Work): Promise<void> {
  const musicPath = process.env.MUSICPATH;
  const databasePath = process.env.MUSICDB;
  if (!musicPath || !databasePath) {
    throw new Error(`MUSICPATH (${musicPath || "not set"}) and MUSICDB (${databasePath || "not set"}) must be configured before scanning`);
  }

  const configured = process.env.PYTHON_EXECUTABLE;
  // a path, not a name to look up: the scanner runs in another folder
  const python = configured
    ? /[\\/]/.test(configured) ? path.resolve(configured) : configured
    : process.platform === "win32" ? "python" : "python3";

  try {
    await runtime.checkPython(python);
  } catch (error) {
    logger.error(
      `Python 3 is required to scan files: ${error instanceof Error ? error.message : String(error)}`
    );
    throw error;
  }

  logger.info(`Python 3 is installed; starting ${describe(work)}`);
  const current: Active = { work, runtime };
  active = current;
  saveOutstanding();
  await spawnScanner(current, python, musicPath, databasePath);
}

async function spawnScanner(current: Active, python: string, musicPath: string, databasePath: string): Promise<void> {
  const { work, runtime } = current;
  mkdirSync(databasePath, { recursive: true });
  writeFileSync(getProgressFile(), work.kind === "lookup" ? `${lookupPrefix}0` : "0", "utf8");

  const child = runtime.spawnScanner(python, scannerArguments(work, musicPath, databasePath));
  current.child = child;
  current.startedAt = Date.now();
  scanStatus = work.kind === "lookup" ? "looking-up" : "scanning";

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => logger.info(chunk.trimEnd()));
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => logger.error(chunk.trimEnd()));

  child.once("error", (error) => {
    if (active !== current || current.child !== child) return;
    logger.error(`Unable to start the ${describe(work)}: ${error.message}`);
    finish("error");
  });

  child.once("close", (code, signal) => {
    if (active !== current || current.child !== child) return;
    if (scanTimer) clearTimeout(scanTimer);

    if (code === exitLocked) {
      blocked(current, python, musicPath, databasePath);
    } else if (code === 0) {
      logger.info(`The ${describe(work)} completed`);
      finish("ready");
    } else {
      logger.error(
        `The ${describe(work)} failed (exit code ${code ?? "unknown"}${signal ? `, signal ${signal}` : ""})`
      );
      finish("error");
    }
  });

  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });

  sendProgress(getLibraryScanProgress());
  scheduleProgressPoll();
}

/** Another scan of the same collection holds the scanner's lock: try again in a while. */
function blocked(current: Active, python: string, musicPath: string, databasePath: string): void {
  const retryMs = current.runtime.lockRetryMs ?? 60_000;
  const giveUpMs = current.runtime.lockGiveUpMs ?? 60 * 60_000;
  current.child = undefined;
  current.blockedSince ??= Date.now();
  if (Date.now() - current.blockedSince >= giveUpMs) {
    logger.error(`Another scan of the library held its lock for too long; the ${describe(current.work)} is given up`);
    finish("error");
    return;
  }
  logger.warn("Another scan of the library is running; trying again in a minute");
  sendProgress(getLibraryScanProgress());
  current.retryTimer = setTimeout(() => {
    current.retryTimer = undefined;
    if (active !== current) return;
    spawnScanner(current, python, musicPath, databasePath).catch((error: unknown) => {
      logger.error(`Unable to start the ${describe(current.work)} again: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, retryMs);
  current.retryTimer.unref();
}

/**
 * Removes node-music.json, left from a scan with scanner.py 2, once scanner.py 3
 * wrote node-music.v2.json: an old client then gets a 404, not an old collection.
 */
export function removeStaleCollection(): void {
  const database = path.resolve(process.env.MUSICDB || "./public/data");
  const stale = path.join(database, "node-music.json");
  if (!existsSync(path.join(database, "node-music.v2.json")) || !existsSync(stale)) return;
  try {
    rmSync(stale, { force: true });
    logger.info("Removed node-music.json from an earlier scanner: the collection is node-music.v2.json");
  } catch (error) {
    logger.error(`Unable to remove node-music.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}
