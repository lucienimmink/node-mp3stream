import dotenv from "dotenv";
import prompts from "prompts";
import { defaultUploadsRoot, UploadStore, type ReplacedEntry } from "../modules/uploads.ts";

dotenv.config({ quiet: true });

const usage = `Usage:
  pnpm uploads replaced                        list the replaced collection files that are kept
  pnpm uploads clean [--older-than <days>] [--yes]
                                               remove replaced files now, all of them or those kept
                                               longer than <days>; asks first unless --yes

The server removes replaced files by itself after 30 days.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const DAY_MS = 24 * 60 * 60 * 1000;

const bytes = (size: number) => {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`;
};

const describe = (entry: ReplacedEntry) => {
  const days = Math.floor(entry.ageMs / DAY_MS);
  return [
    `${entry.replacedAt}  (${days} day${days === 1 ? "" : "s"} ago)  ${bytes(entry.size)}`,
    ...entry.files.map((file) => `  ${file}`),
  ].join("\n");
};

const total = (entries: ReplacedEntry[]) => bytes(entries.reduce((sum, entry) => sum + entry.size, 0));

// No callbacks: this process only removes files; the music folder is not touched.
const store = new UploadStore(defaultUploadsRoot(), { musicRoot: () => process.env.MUSICPATH });
const [command, ...args] = process.argv.slice(2);

if (command === "replaced" && args.length === 0) {
  const entries = await store.listReplaced();
  if (entries.length === 0) {
    console.log("No replaced files are kept.");
  } else {
    console.log(entries.map(describe).join("\n\n"));
    console.log(`\n${entries.length} replacement${entries.length === 1 ? "" : "s"}, ${total(entries)}.`);
  }
} else if (command === "clean") {
  let olderThanDays = 0;
  let yes = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--older-than") {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value < 0) fail("--older-than takes a number of days, 0 or more.");
      olderThanDays = value;
    } else {
      fail(usage);
    }
  }
  const olderThanMs = olderThanDays * DAY_MS;
  const doomed = (await store.listReplaced()).filter((entry) => entry.ageMs >= olderThanMs);
  if (doomed.length === 0) {
    console.log("Nothing to remove.");
    process.exit(0);
  }
  if (!yes) {
    console.log(doomed.map(describe).join("\n\n"));
    const { confirmed } = await prompts({
      type: "confirm",
      name: "confirmed",
      message: `Remove ${doomed.length === 1 ? "this replacement" : `these ${doomed.length} replacements`} (${total(doomed)}) for good?`,
      initial: false,
    });
    if (!confirmed) fail("Nothing was removed.");
  }
  const removed = await store.removeReplaced(olderThanMs);
  console.log(`Removed ${removed.length} replacement${removed.length === 1 ? "" : "s"}, ${total(removed)}.`);
} else {
  fail(usage);
}
