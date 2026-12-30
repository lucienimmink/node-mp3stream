// What the JSMusicDB windows and DAC players were playing, kept on disk: they
// play on while the server restarts, and it knows what they play after that.
import fs from "node:fs";
import path from "node:path";
import createLogger from "../platform/logger.ts";
import type { SessionSnapshot } from "./session.ts";

const logger = createLogger("playback");

// Lives in the persistent public/data volume; denySecureFiles keeps it unreachable over HTTP.
const defaultFile = path.resolve("./public/data/secure/playback-sessions.json");
/** An older one is of a window that never came back. */
const KEPT_MS = 24 * 60 * 60 * 1000;

export interface SavedSession {
  /** Whose window it is: another account doesn't get its session. */
  account?: string;
  snapshot: SessionSnapshot;
}

export interface SavedSessions {
  get: (targetId: string) => SavedSession | undefined;
  set: (targetId: string, session: SavedSession) => void;
  delete: (targetId: string) => void;
}

/** The sessions in a file. One that can't be read or written costs the memory of a restart, not the music. */
export function savedSessionsFile(file = process.env.PLAYBACK_SESSIONS || defaultFile, now: () => number = Date.now): SavedSessions {
  const read = (): Map<string, SavedSession> => {
    try {
      const saved = Object.entries(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, SavedSession>);
      return new Map(saved.filter(([, session]) => session.snapshot.savedAt > now() - KEPT_MS));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("Unable to read what played before the restart");
      return new Map();
    }
  };
  const sessions = read();
  let warned = false;
  const write = () => {
    const temporary = `${file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) {
      if (!warned) logger.warn(`Unable to keep what plays for after a restart: ${(error as Error).message}`);
      warned = true;
    }
  };
  return {
    get: (targetId) => sessions.get(targetId),
    set: (targetId, session) => {
      sessions.set(targetId, session);
      write();
    },
    delete: (targetId) => {
      if (sessions.delete(targetId)) write();
    },
  };
}
