import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../src/cli/plugins.ts", import.meta.url));
// what Node does for a user that is not in /etc/passwd
const nameless = `data:text/javascript,${encodeURIComponent(
  'import os from "node:os"; os.userInfo = () => { throw new Error("uv_os_get_passwd returned ENOENT"); };'
)}`;

test("the plugins command works for a user without a name, as in a container", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugins-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { status, stderr } = spawnSync(process.execPath, ["--import", nameless, cli, "list"], {
    encoding: "utf8",
    env: { ...process.env, PLUGINS_DIR: root },
  });
  assert.equal(status, 0, stderr);
});
