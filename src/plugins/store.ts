import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import yauzl from "yauzl";
import * as Ajv2020Module from "ajv/dist/2020.js";
import * as addFormatsModule from "ajv-formats";
import type { components } from "../generated/openapi/schema.d.ts";
import createLogger from "../platform/logger.ts";
import { forLog, isInside, realpathOrNull, resolveRequestPath } from "../platform/requestPath.ts";
import { publishSse } from "../platform/events.ts";

/**
 * Plugin storage. node-mp3stream never runs plugin code: it checks the zip, keeps the files
 * under public/data/plugins and serves them through GET /plugins/…
 *
 *   public/data/plugins/
 *   ├── plugins.json         which plugins are installed and enabled
 *   ├── {id}/{version}/      the unpacked zip
 *   └── .incoming/           uploads being unpacked, never served
 */

export type PluginManifest = components["schemas"]["PluginManifest"];
export type Plugin = components["schemas"]["Plugin"];
export type PluginsChange = components["schemas"]["PluginsChangedEventData"];

export const maxPluginZipBytes = 5 * 1024 * 1024;
export const maxPluginEntries = 200;
export const maxPluginUnpackedBytes = 20 * 1024 * 1024;
const maxPluginFilePathLength = 512;
const defaultRetireDelayMs = 60 * 60 * 1000;
const stateFileName = "plugins.json";
const incomingDirectoryName = ".incoming";

/** The content type table of the spec: only these extensions may be in a plugin. */
export const pluginContentTypes: Readonly<Record<string, string>> = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown",
};

const pluginIdPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const pluginVersionPattern =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

export function isPluginId(value: string): boolean {
  return value.length >= 2 && value.length <= 64 && pluginIdPattern.test(value);
}

export function isPluginVersion(value: string): boolean {
  return value.length <= 64 && pluginVersionPattern.test(value);
}

export class PluginInvalidError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super("The plugin was not installed");
    this.problems = problems;
  }
}

export class PluginConflictError extends Error {}
export class PluginNotFoundError extends Error {}

const logger = createLogger("plugins");

// ---------------------------------------------------------------------------
// Manifest validation against PluginManifest from the bundled spec, compiled once.

const Ajv2020 = Ajv2020Module.default as unknown as new (options: Record<string, unknown>) => {
  compile(schema: object): ((data: unknown) => boolean) & { errors?: AjvError[] | null };
};
const addFormats = addFormatsModule.default as unknown as (validator: unknown) => void;

interface AjvError {
  instancePath: string;
  keyword: string;
  message?: string;
  params: Record<string, unknown>;
}

/** Ajv implements OpenAPI's discriminator, but not its mapping: the oneOf branches say the same thing. */
function withoutDiscriminatorMappings(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutDiscriminatorMappings);
  if (node === null || typeof node !== "object") return node;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "discriminator" && value && typeof value === "object") {
      const { mapping: _mapping, ...rest } = value as Record<string, unknown>;
      copy[key] = rest;
    } else {
      copy[key] = withoutDiscriminatorMappings(value);
    }
  }
  return copy;
}

let manifestValidator: (((data: unknown) => boolean) & { errors?: AjvError[] | null }) | undefined;

function getManifestValidator() {
  if (!manifestValidator) {
    const document = JSON.parse(
      fs.readFileSync(new URL("../generated/openapi/openapi.json", import.meta.url), "utf8")
    ) as { components: unknown };
    const ajv = new Ajv2020({ allErrors: true, strict: false, discriminator: true });
    addFormats(ajv);
    manifestValidator = ajv.compile({
      components: withoutDiscriminatorMappings(document.components),
      $ref: "#/components/schemas/PluginManifest",
    });
  }
  return manifestValidator;
}

function describeInstancePath(instancePath: string): string {
  return instancePath
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
    .map((segment, index) => (/^\d+$/.test(segment) ? `[${segment}]` : index === 0 ? segment : `.${segment}`))
    .join("");
}

function describeAjvError(error: AjvError): string {
  const where = describeInstancePath(error.instancePath);
  let message = error.message ?? "is not valid";
  if (error.keyword === "additionalProperties") {
    message = `must not have the property ${String(error.params.additionalProperty)}`;
  } else if (error.keyword === "pattern" && error.params.pattern === pluginVersionPattern.source) {
    message = "must be a semantic version without build metadata, such as 1.2.0";
  } else if (error.keyword === "pattern") {
    message = `must match ${String(error.params.pattern)}`;
  }
  return `plugin.json: ${where ? `${where} ` : ""}${message}`;
}

/** What the schema cannot say: defaults inside their range, and keys used once. */
function settingProblems(manifest: PluginManifest): string[] {
  const problems: string[] = [];
  const seenKeys = new Set<string>();
  (manifest.contributes?.settings ?? []).forEach((setting, index) => {
    const where = `plugin.json: contributes.settings[${index}]`;
    if (seenKeys.has(setting.key)) problems.push(`${where} uses the key ${setting.key} again`);
    seenKeys.add(setting.key);
    if (setting.type === "number") {
      if (setting.min > setting.max) problems.push(`${where} min must not be more than max`);
      if (setting.default < setting.min || setting.default > setting.max) {
        problems.push(`${where} default must be between min and max`);
      }
    } else if (setting.type === "choice") {
      if (!setting.options.includes(setting.default)) problems.push(`${where} default must be one of options`);
    } else if (setting.type === "text") {
      if (setting.maxLength !== undefined && setting.default.length > setting.maxLength) {
        problems.push(`${where} default must not be longer than maxLength`);
      }
    }
  });
  return problems;
}

// ---------------------------------------------------------------------------
// Checking a zip. Nothing is written until every entry has been checked.

export interface CheckedPlugin {
  manifest: PluginManifest;
  /** File contents by relative path. */
  files: Map<string, Buffer>;
}

function nameProblems(name: string, isDirectory: boolean): string[] {
  const label = JSON.stringify(name);
  if (name === "") return ["An entry in the zip has no name"];
  const problems: string[] = [];
  if (name.includes("\0")) problems.push(`${label}: names must not contain NUL`);
  if (name.includes("\\")) problems.push(`${label}: names must use / and not \\`);
  if (name.startsWith("/")) problems.push(`${label}: names must be relative, not absolute`);
  if (/^[a-zA-Z]:/.test(name)) problems.push(`${label}: names must not start with a drive letter`);
  const segments = (isDirectory ? name.slice(0, -1) : name).split("/");
  if (segments.includes("..")) problems.push(`${label}: names must not contain ..`);
  else if (!name.startsWith("/") && segments.some((segment) => segment === "" || segment === ".")) {
    problems.push(`${label}: names must not contain empty or . segments`);
  }
  if (name.length > maxPluginFilePathLength) {
    problems.push(`${label}: names must not be longer than ${maxPluginFilePathLength} characters`);
  }
  return problems;
}

function nextEntry(zip: yauzl.ZipFile): Promise<yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      zip.off("entry", onEntry);
      zip.off("end", onEnd);
      zip.off("error", onError);
    };
    const onEntry = (entry: yauzl.Entry) => { cleanup(); resolve(entry); };
    const onEnd = () => { cleanup(); resolve(null); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    zip.on("entry", onEntry);
    zip.on("end", onEnd);
    zip.on("error", onError);
    zip.readEntry();
  });
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Reads every entry of the zip, counting the bytes that really come out rather than trusting
 * the headers. Returns the files, or null when reading had to stop early.
 */
async function readZipEntries(
  zipBytes: Buffer,
  problems: string[]
): Promise<{ files: Map<string, Buffer>; directories: string[] } | null> {
  let zip: yauzl.ZipFile;
  try {
    zip = await yauzl.fromBufferPromise(zipBytes, {
      lazyEntries: true,
      autoClose: false,
      // Names are decoded and checked here, so every bad name is reported instead of only the first.
      decodeStrings: false,
      validateEntrySizes: true,
    });
  } catch (error) {
    problems.push(`The upload is not a zip that can be read: ${errorMessage(error)}`);
    return null;
  }

  try {
    if (zip.entryCount > maxPluginEntries) {
      problems.push(`The zip has ${zip.entryCount} entries; at most ${maxPluginEntries} are allowed`);
      return null;
    }

    const files = new Map<string, Buffer>();
    const directories: string[] = [];
    let unpackedBytes = 0;
    for (;;) {
      let entry: yauzl.Entry | null;
      try {
        entry = await nextEntry(zip);
      } catch (error) {
        problems.push(`The zip is damaged: ${errorMessage(error)}`);
        return null;
      }
      if (!entry) break;

      const name = yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, true);
      const label = JSON.stringify(name);
      const isDirectory = name.endsWith("/");
      problems.push(...nameProblems(name, isDirectory));

      const fileType = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (fileType === 0o120000) {
        problems.push(`${label}: symbolic links are not allowed`);
        continue;
      }
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        problems.push(`${label}: only files and folders are allowed`);
        continue;
      }
      if (isDirectory || fileType === 0o040000) {
        if (!isDirectory) problems.push(`${label}: folder names must end in /`);
        directories.push(isDirectory ? name.slice(0, -1) : name);
        continue;
      }

      if (!Object.hasOwn(pluginContentTypes, path.posix.extname(name).toLowerCase())) {
        problems.push(`${label}: files of this type are not allowed`);
      }
      if (entry.isEncrypted()) {
        problems.push(`${label}: encrypted files are not allowed`);
        continue;
      }
      if (!entry.canDecodeFileData()) {
        problems.push(`${label}: uses a compression method that is not supported`);
        continue;
      }
      if (unpackedBytes + entry.uncompressedSize > maxPluginUnpackedBytes) {
        problems.push(`The zip unpacks to more than ${maxPluginUnpackedBytes / 1024 / 1024} MiB`);
        return null;
      }

      const chunks: Buffer[] = [];
      try {
        const stream = await zip.openReadStreamPromise(entry);
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          unpackedBytes += chunk.length;
          if (unpackedBytes > maxPluginUnpackedBytes) {
            stream.destroy();
            problems.push(`${label}: the zip unpacks to more than ${maxPluginUnpackedBytes / 1024 / 1024} MiB`);
            return null;
          }
          chunks.push(chunk);
        }
      } catch (error) {
        problems.push(
          /too many bytes/.test(errorMessage(error))
            ? `${label}: unpacks to more than its header says`
            : `${label}: cannot be unpacked: ${errorMessage(error)}`
        );
        return null;
      }
      if (files.has(name)) problems.push(`${label}: is in the zip more than once`);
      files.set(name, Buffer.concat(chunks));
    }
    return { files, directories };
  } finally {
    zip.close();
  }
}

function layoutProblems(files: Map<string, Buffer>, directories: string[]): string[] {
  const problems: string[] = [];
  const fileNames = [...files.keys()];
  const impliedDirectories = new Set<string>();
  for (const name of fileNames) {
    const segments = name.split("/");
    for (let length = 1; length < segments.length; length++) {
      impliedDirectories.add(segments.slice(0, length).join("/"));
    }
  }
  for (const directory of directories) {
    if (!impliedDirectories.has(directory)) {
      problems.push(`${JSON.stringify(`${directory}/`)}: folders must contain files`);
    }
  }

  // Case-insensitive file systems would turn two of these into one file.
  const seen = new Map<string, string>();
  for (const name of [...fileNames, ...impliedDirectories]) {
    const folded = name.toLowerCase();
    const other = seen.get(folded);
    if (other !== undefined && other !== name) {
      problems.push(`${JSON.stringify(name)}: has the same name as ${JSON.stringify(other)} when case is ignored`);
    } else if (other === name && files.has(name) && impliedDirectories.has(name)) {
      problems.push(`${JSON.stringify(name)}: is both a file and a folder`);
    }
    seen.set(folded, name);
  }
  return problems;
}

function manifestProblems(files: Map<string, Buffer>): { manifest?: PluginManifest; problems: string[] } {
  const raw = files.get("plugin.json");
  if (!raw) return { problems: ["plugin.json: must be at the root of the zip"] };

  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw).replace(/^﻿/, "");
    parsed = JSON.parse(text);
  } catch (error) {
    return { problems: [`plugin.json: is not valid JSON: ${errorMessage(error)}`] };
  }

  const validate = getManifestValidator();
  if (!validate(parsed)) {
    return { problems: [...new Set((validate.errors ?? []).map(describeAjvError))] };
  }
  const manifest = parsed as PluginManifest;
  const problems = settingProblems(manifest);

  const references: Array<[string, string]> = [["entry", manifest.entry]];
  if (manifest.icon !== undefined) references.push(["icon", manifest.icon]);
  for (const [point, items] of Object.entries(manifest.contributes ?? {})) {
    if (point === "settings" || !Array.isArray(items)) continue;
    (items as Array<{ icon?: string }>).forEach((item, index) => {
      if (item.icon !== undefined) references.push([`contributes.${point}[${index}].icon`, item.icon]);
    });
  }
  for (const [property, file] of references) {
    if (!files.has(file)) problems.push(`plugin.json: ${property} names ${file}, which is not in the zip`);
  }
  return { manifest, problems };
}

/** Checks a plugin zip completely, collecting every problem. Throws PluginInvalidError. */
export async function checkPluginZip(zipBytes: Uint8Array): Promise<CheckedPlugin> {
  const problems: string[] = [];
  if (zipBytes.length > maxPluginZipBytes) {
    throw new PluginInvalidError([`The zip is larger than ${maxPluginZipBytes / 1024 / 1024} MiB`]);
  }
  const read = await readZipEntries(Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength), problems);
  if (!read) throw new PluginInvalidError(problems);

  problems.push(...layoutProblems(read.files, read.directories));
  const checkedManifest = manifestProblems(read.files);
  problems.push(...checkedManifest.problems);

  const utf8 = new TextDecoder("utf-8", { fatal: true });
  for (const [name, contents] of read.files) {
    if (path.posix.extname(name).toLowerCase() !== ".js") continue;
    try {
      utf8.decode(contents);
    } catch {
      problems.push(`${JSON.stringify(name)}: JavaScript files must be valid UTF-8`);
    }
  }

  if (problems.length > 0 || !checkedManifest.manifest) throw new PluginInvalidError(problems);
  return { manifest: checkedManifest.manifest, files: read.files };
}

// ---------------------------------------------------------------------------
// The store.

interface InstalledRecord {
  version: string;
  enabled: boolean;
  installedAt: string;
  installedBy: string;
}

type InstalledState = Record<string, InstalledRecord>;

export interface PluginFile {
  filePath: string;
  contentType: string;
}

export interface PluginStoreOptions {
  /** Told about every change, including changes another process made to plugins.json. */
  onChange?: (change: PluginsChange) => void;
  /** How long a replaced version's files stay. null leaves them for the server to remove. */
  retireDelayMs?: number | null;
}

function parseState(text: string): InstalledState {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${stateFileName} must hold an object`);
  }
  const state: InstalledState = {};
  for (const [id, record] of Object.entries(parsed as Record<string, unknown>)) {
    const candidate = record as Partial<InstalledRecord> | null;
    if (
      isPluginId(id) &&
      candidate &&
      typeof candidate.version === "string" &&
      isPluginVersion(candidate.version) &&
      typeof candidate.enabled === "boolean"
    ) {
      state[id] = {
        version: candidate.version,
        enabled: candidate.enabled,
        installedAt: typeof candidate.installedAt === "string" ? candidate.installedAt : new Date(0).toISOString(),
        installedBy: typeof candidate.installedBy === "string" ? candidate.installedBy : "",
      };
    } else {
      logger.error(`Ignoring an invalid entry in ${stateFileName}: ${forLog(id)}`);
    }
  }
  return state;
}

function diffStates(previous: InstalledState, next: InstalledState): PluginsChange[] {
  const changes: PluginsChange[] = [];
  for (const [id, record] of Object.entries(next)) {
    const before = previous[id];
    if (!before) {
      changes.push({ change: "installed", id, version: record.version });
      if (record.enabled) changes.push({ change: "enabled", id, version: record.version });
      continue;
    }
    if (before.version !== record.version) changes.push({ change: "updated", id, version: record.version });
    if (before.enabled !== record.enabled) {
      changes.push({ change: record.enabled ? "enabled" : "disabled", id, version: record.version });
    }
  }
  for (const id of Object.keys(previous)) {
    if (!next[id]) changes.push({ change: "removed", id });
  }
  return changes;
}

export class PluginStore {
  readonly root: string;
  private readonly stateFile: string;
  private readonly onChange: (change: PluginsChange) => void;
  private readonly retireDelayMs: number | null;
  private state: InstalledState | undefined;
  private stateSignature: string | undefined;
  private readonly manifests = new Map<string, PluginManifest>();
  /** Replaced versions whose files are still served until they are removed, by id. */
  private readonly retiring = new Map<string, Map<string, NodeJS.Timeout>>();
  private queue: Promise<unknown> = Promise.resolve();
  private watching = false;

  constructor(root: string, options: PluginStoreOptions = {}) {
    this.root = path.resolve(root);
    this.stateFile = path.join(this.root, stateFileName);
    this.onChange = options.onChange ?? (() => {});
    this.retireDelayMs = options.retireDelayMs === undefined ? defaultRetireDelayMs : options.retireDelayMs;
  }

  /** Changes to plugins.json and the plugin folders happen one at a time. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async signature(): Promise<string> {
    try {
      const stat = await fsp.stat(this.stateFile);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw error;
    }
  }

  /** Must hold the lock. Reads plugins.json again if it changed, and reports what changed. */
  private async reloadIfChanged(): Promise<InstalledState> {
    const signature = await this.signature();
    if (this.state && signature === this.stateSignature) return this.state;

    let next: InstalledState = {};
    if (signature !== "missing") next = parseState(await fsp.readFile(this.stateFile, "utf8"));
    const previous = this.state;
    this.state = next;
    this.stateSignature = signature;
    if (previous) {
      for (const change of diffStates(previous, next)) {
        logger.info(`${stateFileName} changed on disk: ${change.change} ${forLog(change.id)}${"version" in change ? ` ${change.version}` : ""}`);
        if (change.change === "updated") {
          const before = previous[change.id];
          if (before) this.retire(change.id, before.version);
        }
        this.emit(change);
      }
    }
    return next;
  }

  /** The installed plugins, read again from disk only when plugins.json changed. */
  private async currentState(): Promise<InstalledState> {
    if (this.state && (await this.signature()) === this.stateSignature) return this.state;
    return this.exclusive(() => this.reloadIfChanged());
  }

  private async writeState(next: InstalledState): Promise<void> {
    await fsp.mkdir(this.root, { recursive: true, mode: 0o755 });
    const temporary = path.join(this.root, `.${stateFileName}.${randomBytes(8).toString("hex")}.tmp`);
    try {
      await fsp.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
      await fsp.rename(temporary, this.stateFile);
    } finally {
      await fsp.rm(temporary, { force: true });
    }
    this.state = next;
    this.stateSignature = await this.signature();
  }

  private emit(change: PluginsChange): void {
    try {
      this.onChange(change);
    } catch (error) {
      logger.warn(`Unable to announce a plugin change: ${errorMessage(error)}`);
    }
  }

  private async manifest(id: string, version: string): Promise<PluginManifest | null> {
    const key = `${id}@${version}`;
    const cached = this.manifests.get(key);
    if (cached) return cached;
    try {
      const manifest = JSON.parse(
        (await fsp.readFile(path.join(this.root, id, version, "plugin.json"), "utf8")).replace(/^﻿/, "")
      ) as PluginManifest;
      this.manifests.set(key, manifest);
      return manifest;
    } catch (error) {
      logger.error(`Unable to read the manifest of ${forLog(id)} ${forLog(version)}: ${errorMessage(error)}`);
      return null;
    }
  }

  private toPlugin(id: string, record: InstalledRecord, manifest: PluginManifest): Plugin {
    return {
      manifest,
      enabled: record.enabled,
      installedAt: record.installedAt,
      baseUrl: `/plugins/${id}/${record.version}/`,
    };
  }

  /**
   * Keeps a replaced version's files for a while, so an app that read the list just before
   * the update can still load them, then removes them.
   */
  private retire(id: string, version: string): void {
    if (this.retireDelayMs === null) return;
    const versions = this.retiring.get(id) ?? new Map<string, NodeJS.Timeout>();
    this.retiring.set(id, versions);
    clearTimeout(versions.get(version));
    const timer = setTimeout(() => {
      void this.exclusive(async () => {
        versions.delete(version);
        if (versions.size === 0) this.retiring.delete(id);
        const state = await this.reloadIfChanged();
        if (state[id]?.version === version) return;
        await fsp.rm(path.join(this.root, id, version), { recursive: true, force: true });
        this.manifests.delete(`${id}@${version}`);
      }).catch((error: unknown) => {
        logger.error(`Unable to remove ${forLog(id)} ${forLog(version)}: ${errorMessage(error)}`);
      });
    }, this.retireDelayMs);
    timer.unref();
    versions.set(version, timer);
  }

  private stopRetiring(id: string, version?: string): void {
    const versions = this.retiring.get(id);
    if (!versions) return;
    for (const [retiringVersion, timer] of versions) {
      if (version !== undefined && retiringVersion !== version) continue;
      clearTimeout(timer);
      versions.delete(retiringVersion);
    }
    if (versions.size === 0) this.retiring.delete(id);
  }

  async list(): Promise<Plugin[]> {
    const state = await this.currentState();
    const plugins: Plugin[] = [];
    for (const id of Object.keys(state).sort()) {
      const record = state[id]!;
      const manifest = await this.manifest(id, record.version);
      if (manifest) plugins.push(this.toPlugin(id, record, manifest));
    }
    return plugins;
  }

  async install(zipBytes: Uint8Array, installedBy: string): Promise<{ plugin: Plugin; change: "installed" | "updated" }> {
    const { manifest, files } = await checkPluginZip(zipBytes);
    const { id, version } = manifest;

    return this.exclusive(async () => {
      const state = await this.reloadIfChanged();
      const current = state[id];
      if (current?.version === version) {
        throw new PluginConflictError(`${manifest.name} ${version} is installed already.`);
      }

      const incoming = path.join(this.root, incomingDirectoryName, randomBytes(16).toString("hex"));
      const target = path.join(this.root, id, version);
      const record: InstalledRecord = {
        version,
        // A new plugin starts disabled, so nobody runs code the manager has not looked at.
        enabled: current?.enabled ?? false,
        installedAt: new Date().toISOString(),
        installedBy,
      };
      try {
        for (const [name, contents] of files) {
          const destination = path.join(incoming, ...name.split("/"));
          if (!isInside(destination, incoming)) throw new Error(`Refusing to write outside the plugin folder`);
          await fsp.mkdir(path.dirname(destination), { recursive: true, mode: 0o755 });
          await fsp.writeFile(destination, contents, { mode: 0o644, flag: "wx" });
          await fsp.chmod(destination, 0o644);
        }
        // mkdir's mode is masked by the umask: set it explicitly on every folder.
        await fsp.mkdir(incoming, { recursive: true });
        for (const directory of [incoming, ...(await this.foldersBelow(incoming))]) await fsp.chmod(directory, 0o755);

        await fsp.mkdir(path.join(this.root, id), { recursive: true, mode: 0o755 });
        // A folder for this version can be left from a version that was replaced and is still
        // being retired, or from a crash. It is not the installed version, so it can go.
        this.stopRetiring(id, version);
        await fsp.rm(target, { recursive: true, force: true });
        await fsp.rename(incoming, target);
        try {
          await this.writeState({ ...state, [id]: record });
        } catch (error) {
          await fsp.rm(target, { recursive: true, force: true });
          throw error;
        }
      } finally {
        await fsp.rm(incoming, { recursive: true, force: true });
      }

      this.manifests.set(`${id}@${version}`, manifest);
      const change = current ? "updated" : "installed";
      logger.info(`Plugin ${forLog(id)} ${version} ${change} by ${forLog(installedBy)}${current ? ` (was ${current.version})` : ""}`);
      if (current) this.retire(id, current.version);
      this.emit({ change, id, version });
      return { plugin: this.toPlugin(id, record, manifest), change };
    });
  }

  private async foldersBelow(directory: string): Promise<string[]> {
    const entries = await fsp.readdir(directory, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(entry.parentPath, entry.name));
  }

  async setEnabled(id: string, enabled: boolean, changedBy: string): Promise<Plugin> {
    return this.exclusive(async () => {
      const state = await this.reloadIfChanged();
      const record = state[id];
      if (!record) throw new PluginNotFoundError(id);
      const manifest = await this.manifest(id, record.version);
      if (!manifest) throw new Error(`The files of ${id} ${record.version} are missing`);
      if (record.enabled === enabled) return this.toPlugin(id, record, manifest);

      const next = { ...record, enabled };
      await this.writeState({ ...state, [id]: next });
      const change = enabled ? "enabled" : "disabled";
      logger.info(`Plugin ${forLog(id)} ${record.version} ${change} by ${forLog(changedBy)}`);
      this.emit({ change, id, version: record.version });
      return this.toPlugin(id, next, manifest);
    });
  }

  async remove(id: string, removedBy: string): Promise<void> {
    await this.exclusive(async () => {
      const state = await this.reloadIfChanged();
      const record = state[id];
      if (!record) throw new PluginNotFoundError(id);
      const { [id]: _removed, ...rest } = state;
      await this.writeState(rest);
      this.stopRetiring(id);
      await fsp.rm(path.join(this.root, id), { recursive: true, force: true });
      for (const key of this.manifests.keys()) if (key.startsWith(`${id}@`)) this.manifests.delete(key);
      logger.info(`Plugin ${forLog(id)} ${record.version} removed by ${forLog(removedBy)}`);
      this.emit({ change: "removed", id });
    });
  }

  /**
   * The file to serve for GET /plugins/{id}/{version}/{file}, or null. Only an enabled plugin's
   * files are served, at its installed version or at a replaced version that is not removed yet.
   * `requestFile` is the raw, still percent-encoded rest of the request path.
   */
  async resolveFile(id: string, version: string, requestFile: string): Promise<PluginFile | null> {
    if (!isPluginId(id) || !isPluginVersion(version)) return null;
    const record = (await this.currentState())[id];
    if (!record?.enabled) return null;
    if (record.version !== version && !this.retiring.get(id)?.has(version)) return null;

    const base = path.join(this.root, id, version);
    const candidate = resolveRequestPath(base, requestFile);
    if (candidate === null || candidate === base || !isInside(candidate, base)) return null;
    if (path.relative(base, candidate).length > maxPluginFilePathLength) return null;
    const contentType = pluginContentTypes[path.extname(candidate).toLowerCase()];
    if (!contentType) return null;

    const [realCandidate, realBase] = await Promise.all([realpathOrNull(candidate), realpathOrNull(base)]);
    if (realCandidate === null || realBase === null || !isInside(realCandidate, realBase)) return null;
    try {
      if (!(await fsp.stat(realCandidate)).isFile()) return null;
    } catch {
      return null;
    }
    return { filePath: realCandidate, contentType };
  }

  /** At startup: remove unfinished uploads and every version folder plugins.json does not name. */
  async cleanup(): Promise<void> {
    await this.exclusive(async () => {
      await fsp.mkdir(this.root, { recursive: true, mode: 0o755 });
      const state = await this.reloadIfChanged();
      await fsp.rm(path.join(this.root, incomingDirectoryName), { recursive: true, force: true });
      for (const entry of await fsp.readdir(this.root, { withFileTypes: true })) {
        const entryPath = path.join(this.root, entry.name);
        if (entry.name === stateFileName) continue;
        if (entry.name.startsWith(`.${stateFileName}.`) && entry.name.endsWith(".tmp")) {
          await fsp.rm(entryPath, { force: true });
          continue;
        }
        if (!entry.isDirectory()) continue;
        const record = state[entry.name];
        if (!record) {
          logger.info(`Removing files of a plugin that is not installed: ${forLog(entry.name)}`);
          await fsp.rm(entryPath, { recursive: true, force: true });
          continue;
        }
        for (const versionEntry of await fsp.readdir(entryPath, { withFileTypes: true })) {
          if (versionEntry.name === record.version) continue;
          if (this.retiring.get(entry.name)?.has(versionEntry.name)) continue;
          await fsp.rm(path.join(entryPath, versionEntry.name), { recursive: true, force: true });
        }
      }
    });
  }

  /** Notices changes another process (the command line) makes to plugins.json. */
  watch(intervalMs = 2000): void {
    if (this.watching) return;
    this.watching = true;
    // Polls with stat, so it also works on network volumes where file events never arrive.
    fs.watchFile(this.stateFile, { interval: intervalMs, persistent: false }, () => {
      void this.exclusive(() => this.reloadIfChanged()).catch((error: unknown) => {
        logger.error(`Unable to read ${stateFileName}: ${errorMessage(error)}`);
      });
    });
  }

  close(): void {
    if (this.watching) fs.unwatchFile(this.stateFile);
    this.watching = false;
    for (const id of [...this.retiring.keys()]) this.stopRetiring(id);
  }
}

let defaultStore: PluginStore | undefined;

export function defaultPluginsRoot(): string {
  return process.env.PLUGINS_DIR || path.resolve("./public/data/plugins");
}

/** The server's store: changes go out to every open /stream as plugins.changed. */
export function getPluginStore(): PluginStore {
  defaultStore ??= new PluginStore(defaultPluginsRoot(), {
    onChange: (change) => {
      void publishSse("plugins.changed", change);
    },
  });
  return defaultStore;
}
