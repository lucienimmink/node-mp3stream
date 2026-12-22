import fs from "node:fs/promises";
import path from "node:path";

const maxDecodePasses = 5;
const maxLoggedValueLength = 512;

/** Request values are attacker-controlled: quote and escape them so they cannot forge log lines. */
export function forLog(value: string | undefined): string {
  if (value === undefined || value === "") return "-";
  const truncated = value.length > maxLoggedValueLength ? `${value.slice(0, maxLoggedValueLength)}…` : value;
  return JSON.stringify(truncated);
}

export function isInside(candidate: string, root: string): boolean {
  // Compare case-insensitively so case-insensitive filesystems cannot be used to sidestep the check.
  const relative = path.relative(root.toLowerCase(), candidate.toLowerCase());
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Percent-decodes until the value stops changing. Returns null for malformed or endlessly nested encodings. */
export function decodeFully(requestPath: string): string | null {
  let current = requestPath;
  for (let pass = 0; pass < maxDecodePasses; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  // Still changing after several passes: treat as hostile.
  return null;
}

export async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

/**
 * Resolves a request path below `root` the way a static file server would (percent-decoding,
 * backslashes, dot segments). Returns null for NUL bytes and malformed encodings.
 */
export function resolveRequestPath(root: string, requestPath: string): string | null {
  const decoded = decodeFully(requestPath);
  if (decoded === null || decoded.includes("\0")) return null;
  const normalized = decoded.replace(/\\/g, "/");
  return path.resolve(root, `.${path.posix.normalize(`/${normalized}`)}`);
}
