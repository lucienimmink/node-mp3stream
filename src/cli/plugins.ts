import fs from "node:fs";
import os from "node:os";
import {
  defaultPluginsRoot,
  PluginConflictError,
  PluginInvalidError,
  PluginNotFoundError,
  PluginStore,
} from "../plugins/store.ts";

const usage = `Usage:
  pnpm plugins list
  pnpm plugins install <file.zip>    a new plugin starts disabled
  pnpm plugins enable <id>
  pnpm plugins disable <id>
  pnpm plugins remove <id>

A running server notices the change and tells open apps.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** In a container the user may have a number only, whichever `--user` it runs as. */
function username(): string {
  try {
    return os.userInfo().username;
  } catch {
    return `user ${process.getuid?.() ?? "unknown"}`;
  }
}

// The server announces changes and removes replaced versions; this process only changes the files.
const store = new PluginStore(defaultPluginsRoot(), { retireDelayMs: null });
const by = `command line (${username()})`;
const [command, argument] = process.argv.slice(2);

try {
  if (command === "list") {
    for (const plugin of await store.list()) {
      console.log(`${plugin.manifest.id} ${plugin.manifest.version}  ${plugin.enabled ? "enabled" : "disabled"}  ${plugin.manifest.name}`);
    }
  } else if (command === "install" && argument) {
    const { plugin, change } = await store.install(fs.readFileSync(argument), by);
    console.log(`${change === "installed" ? "Installed" : "Updated to"} ${plugin.manifest.id} ${plugin.manifest.version}${plugin.enabled ? "" : " (disabled)"}.`);
  } else if ((command === "enable" || command === "disable") && argument) {
    await store.setEnabled(argument, command === "enable", by);
    console.log(`${argument} is ${command}d.`);
  } else if (command === "remove" && argument) {
    await store.remove(argument, by);
    console.log(`Removed ${argument}.`);
  } else {
    fail(usage);
  }
} catch (error) {
  if (error instanceof PluginInvalidError) fail(`The plugin was not installed:\n${error.problems.map((problem) => `  - ${problem}`).join("\n")}`);
  if (error instanceof PluginConflictError) fail(error.message);
  if (error instanceof PluginNotFoundError) fail(`No plugin with the id ${argument} is installed.`);
  throw error;
}
