import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkPluginZip,
  PluginConflictError,
  PluginInvalidError,
  PluginStore,
  type PluginsChange,
} from "../../src/plugins/store.ts";
import { buildZip, manifest, validPluginZip } from "../helpers/zip.ts";

async function problemsOf(zip: Buffer): Promise<string[]> {
  try {
    await checkPluginZip(zip);
  } catch (error) {
    assert.ok(error instanceof PluginInvalidError, String(error));
    return error.problems;
  }
  assert.fail("the zip was accepted");
}

function withStore(run: (store: PluginStore, root: string, changes: PluginsChange[]) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mp3stream-plugins-"));
    const changes: PluginsChange[] = [];
    const store = new PluginStore(root, { onChange: (change) => changes.push(change), retireDelayMs: 50 });
    try {
      await run(store, root, changes);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test("a valid plugin is accepted", async () => {
  const checked = await checkPluginZip(validPluginZip());
  assert.equal(checked.manifest.id, "lyrics");
  assert.deepEqual([...checked.files.keys()].sort(), ["icon.svg", "lyrics.js", "pages/lyrics-page.js", "plugin.json"]);
});

test("a path with .. is rejected", async () => {
  const problems = await problemsOf(validPluginZip({}, [{ name: "pages/../../escape.js", data: "" }]));
  assert.ok(problems.some((problem) => problem.includes("..")), problems.join("\n"));
});

test("absolute paths, drive letters and backslashes are rejected", async () => {
  const problems = await problemsOf(validPluginZip({}, [
    { name: "/etc/evil.js", data: "" },
    { name: "C:/evil.js", data: "" },
    { name: "pages\\evil.js", data: "" },
  ]));
  assert.ok(problems.some((problem) => problem.includes("absolute")), problems.join("\n"));
  assert.ok(problems.some((problem) => problem.includes("drive letter")), problems.join("\n"));
  assert.ok(problems.some((problem) => problem.includes("\\")), problems.join("\n"));
});

test("a symbolic link is rejected", async () => {
  const problems = await problemsOf(validPluginZip({}, [{ name: "link.js", data: "/etc/passwd", mode: 0o120777 }]));
  assert.ok(problems.some((problem) => problem.includes("symbolic link")), problems.join("\n"));
});

test("names that clash when case is ignored are rejected", async () => {
  const problems = await problemsOf(validPluginZip({}, [{ name: "Lyrics.js", data: "" }]));
  assert.ok(problems.some((problem) => problem.includes("case is ignored")), problems.join("\n"));
});

test("an entry over the size limit that claims to be small is rejected", async () => {
  const problems = await problemsOf(validPluginZip({}, [
    { name: "big.txt", data: new Uint8Array(21 * 1024 * 1024), declaredSize: 10 },
  ]));
  assert.ok(problems.some((problem) => problem.includes("big.txt")), problems.join("\n"));
});

test("too many entries are rejected", async () => {
  const entries = Array.from({ length: 201 }, (_, index) => ({ name: `file-${index}.txt`, data: "x" }));
  const problems = await problemsOf(buildZip([{ name: "plugin.json", data: manifest() }, ...entries]));
  assert.ok(problems.some((problem) => problem.includes("at most 200")), problems.join("\n"));
});

test("a forbidden extension is rejected", async () => {
  const problems = await problemsOf(validPluginZip({}, [{ name: "page.html", data: "<script></script>" }]));
  assert.ok(problems.includes('"page.html": files of this type are not allowed'), problems.join("\n"));
});

test("a missing entry is rejected", async () => {
  const problems = await problemsOf(buildZip([{ name: "plugin.json", data: manifest() }]));
  assert.ok(problems.includes("plugin.json: entry names lyrics.js, which is not in the zip"), problems.join("\n"));
});

test("an invalid manifest is rejected with all of its problems", async () => {
  const problems = await problemsOf(buildZip([
    {
      name: "plugin.json",
      data: manifest({
        id: "Not Valid",
        version: "one",
        homepage: "http://example.org",
        colour: "red",
        contributes: { settings: [{ type: "number", key: "size", title: "Size", min: 1, max: 2, default: 5 }] },
      }),
    },
    { name: "lyrics.js", data: "" },
  ]));
  assert.ok(problems.includes("plugin.json: id must match ^[a-z0-9]+(-[a-z0-9]+)*$"), problems.join("\n"));
  assert.ok(problems.some((problem) => problem.startsWith("plugin.json: version must be a semantic version")), problems.join("\n"));
  assert.ok(problems.some((problem) => problem.startsWith("plugin.json: homepage must match")), problems.join("\n"));
  assert.ok(problems.includes("plugin.json: must not have the property colour"), problems.join("\n"));
  assert.ok(problems.length >= 4);
});

test("a plugin may require other plugins, each with a range", async () => {
  const zip = (requires: unknown) => buildZip([
    { name: "plugin.json", data: manifest({ requires }) },
    { name: "lyrics.js", data: "" },
  ]);
  assert.deepEqual((await checkPluginZip(zip({ lastfm: "^1.0" }))).manifest.requires, { lastfm: "^1.0" });
  assert.ok((await problemsOf(zip({ "Not Valid": "^1.0" }))).length);
  assert.ok((await problemsOf(zip({ lastfm: 1 }))).length);
  assert.ok((await problemsOf(zip(["lastfm"]))).length);
});

test("a setting of an unknown type is reported once, not for every kind of setting", async () => {
  const problems = await problemsOf(buildZip([
    { name: "plugin.json", data: manifest({ contributes: { settings: [{ type: "colour", key: "tint", title: "Tint" }] } }) },
    { name: "lyrics.js", data: "" },
  ]));
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0]!, /^plugin\.json: contributes\.settings\[0\]/);
});

test("JavaScript must be valid UTF-8", async () => {
  const problems = await problemsOf(buildZip([
    { name: "plugin.json", data: manifest() },
    { name: "lyrics.js", data: new Uint8Array([0x66, 0xff, 0xfe]) },
  ]));
  assert.ok(problems.includes('"lyrics.js": JavaScript files must be valid UTF-8'), problems.join("\n"));
});

test("install unpacks the plugin disabled, with plain permissions", withStore(async (store, root, changes) => {
  const { plugin, change } = await store.install(validPluginZip(), "owner");
  assert.equal(change, "installed");
  assert.equal(plugin.enabled, false);
  assert.equal(plugin.baseUrl, "/plugins/lyrics/1.0.0/");
  assert.deepEqual(changes, [{ change: "installed", id: "lyrics", version: "1.0.0" }]);
  // Windows has no POSIX permission bits (chmod only toggles read-only), so the modes are only checked on POSIX systems.
  if (process.platform !== "win32") {
    assert.equal(statSync(path.join(root, "lyrics", "1.0.0", "lyrics.js")).mode & 0o777, 0o644);
    assert.equal(statSync(path.join(root, "lyrics", "1.0.0", "pages")).mode & 0o777, 0o755);
  }
  assert.deepEqual(readdirSync(path.join(root, ".incoming")), [], "nothing is left in .incoming");
  const state = JSON.parse(readFileSync(path.join(root, "plugins.json"), "utf8"));
  assert.equal(state.lyrics.installedBy, "owner");
  assert.equal(await store.resolveFile("lyrics", "1.0.0", "lyrics.js"), null, "a disabled plugin is not served");
}));

test("installing the same version again is a conflict", withStore(async (store) => {
  await store.install(validPluginZip(), "owner");
  await assert.rejects(store.install(validPluginZip(), "owner"), PluginConflictError);
}));

test("an update keeps the enabled state and retires the old version later", withStore(async (store, root, changes) => {
  await store.install(validPluginZip(), "owner");
  await store.setEnabled("lyrics", true, "owner");
  const { plugin, change } = await store.install(validPluginZip({ version: "1.1.0" }), "owner");
  assert.equal(change, "updated");
  assert.equal(plugin.enabled, true);
  assert.deepEqual(changes.map((item) => item.change), ["installed", "enabled", "updated"]);

  assert.ok(await store.resolveFile("lyrics", "1.1.0", "lyrics.js"));
  assert.ok(await store.resolveFile("lyrics", "1.0.0", "lyrics.js"), "the old version is served for a while");
  await sleep(150);
  assert.equal(existsSync(path.join(root, "lyrics", "1.0.0")), false);
  assert.equal(await store.resolveFile("lyrics", "1.0.0", "lyrics.js"), null);
}));

test("a failed install leaves the previous version in place", withStore(async (store, root) => {
  await store.install(validPluginZip(), "owner");
  await store.setEnabled("lyrics", true, "owner");
  await assert.rejects(store.install(validPluginZip({ version: "2.0.0" }, [{ name: "bad.exe", data: "" }]), "owner"), PluginInvalidError);
  const [plugin] = await store.list();
  assert.equal(plugin?.manifest.version, "1.0.0");
  assert.equal(plugin?.enabled, true);
  assert.equal(existsSync(path.join(root, "lyrics", "2.0.0")), false);
  assert.ok(await store.resolveFile("lyrics", "1.0.0", "pages/lyrics-page.js"));
}));

test("files outside the plugin folder are never resolved", withStore(async (store) => {
  await store.install(validPluginZip(), "owner");
  await store.setEnabled("lyrics", true, "owner");
  for (const attempt of [
    "../../plugins.json",
    "%2e%2e/%2e%2e/plugins.json",
    "%252e%252e/%252e%252e/plugins.json",
    "..%5c..%5cplugins.json",
    "lyrics.js%00.png",
    "pages",
    "",
  ]) {
    assert.equal(await store.resolveFile("lyrics", "1.0.0", attempt), null, attempt);
  }
  assert.ok(await store.resolveFile("lyrics", "1.0.0", "pages/lyrics-page.js"));
  assert.equal(await store.resolveFile("lyrics", "9.9.9", "lyrics.js"), null);
}));

test("changes made by another process are announced", withStore(async (store, root, changes) => {
  await store.install(validPluginZip(), "owner");
  const other = new PluginStore(root, { retireDelayMs: null });
  await other.setEnabled("lyrics", true, "command line");
  await store.list();
  assert.deepEqual(changes.at(-1), { change: "enabled", id: "lyrics", version: "1.0.0" });
}));

test("cleanup removes unfinished uploads and versions plugins.json does not name", withStore(async (store, root) => {
  await store.install(validPluginZip(), "owner");
  mkdirSync(path.join(root, ".incoming", "abc"), { recursive: true });
  mkdirSync(path.join(root, "lyrics", "0.9.0"), { recursive: true });
  mkdirSync(path.join(root, "stale", "1.0.0"), { recursive: true });
  writeFileSync(path.join(root, ".plugins.json.0123.tmp"), "{");
  await store.cleanup();
  assert.equal(existsSync(path.join(root, ".incoming")), false);
  assert.equal(existsSync(path.join(root, "lyrics", "0.9.0")), false);
  assert.equal(existsSync(path.join(root, "stale")), false);
  assert.equal(existsSync(path.join(root, ".plugins.json.0123.tmp")), false);
  assert.equal(existsSync(path.join(root, "lyrics", "1.0.0", "lyrics.js")), true);
}));

test("remove deletes the files and announces it without a version", withStore(async (store, root, changes) => {
  await store.install(validPluginZip(), "owner");
  await store.remove("lyrics", "owner");
  assert.equal(existsSync(path.join(root, "lyrics")), false);
  assert.deepEqual(changes.at(-1), { change: "removed", id: "lyrics" });
  assert.deepEqual(await store.list(), []);
}));
