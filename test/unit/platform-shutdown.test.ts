import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

const shutdown = new URL("../../src/platform/shutdown.ts", import.meta.url).href;

/** Sends a signal to a process that would otherwise keep running, and says how it ended. */
async function stopped(signal: NodeJS.Signals, pid?: number) {
  const script = `
    import { endOnSignal } from ${JSON.stringify(shutdown)};
    ${pid === undefined ? "" : `Object.defineProperty(process, "pid", { value: ${pid} });`}
    endOnSignal(async () => { console.log("cleaned up"); });
    setInterval(() => {}, 1000);
    console.log("ready");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (!output.includes("ready") && (output + chunk).includes("ready")) child.kill(signal);
    output += chunk;
  });
  const [code, endedBy] = await once(child, "close");
  return { code, endedBy, cleanedUp: output.includes("cleaned up") };
}

// Windows has no such signals: kill ends the process at once, without running its handler.
const skip = process.platform === "win32";

test("a stop signal ends the process after the cleaning up", { skip }, async () => {
  assert.deepEqual(await stopped("SIGTERM"), { code: null, endedBy: "SIGTERM", cleanedUp: true });
  assert.deepEqual(await stopped("SIGINT"), { code: null, endedBy: "SIGINT", cleanedUp: true });
});

test("process 1, as in a container, exits by itself", { skip }, async () => {
  assert.deepEqual(await stopped("SIGTERM", 1), { code: 143, endedBy: null, cleanedUp: true });
  assert.deepEqual(await stopped("SIGINT", 1), { code: 130, endedBy: null, cleanedUp: true });
});
