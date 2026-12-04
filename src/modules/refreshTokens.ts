import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1000;
// Lives in the persistent public/data volume; denySecureFiles keeps it unreachable over HTTP.
const defaultDatabasePath = path.resolve("./public/data/secure/refresh-tokens.db");
const legacyDatabasePath = path.resolve("./data/refresh-tokens.db");

/** One-time move of a database from the old, non-persistent ./data location, keeping existing sessions. */
function migrateLegacyDatabase(databasePath: string): void {
  if (databasePath !== defaultDatabasePath || fs.existsSync(databasePath) || !fs.existsSync(legacyDatabasePath)) return;
  fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(legacyDatabasePath + suffix)) fs.renameSync(legacyDatabasePath + suffix, databasePath + suffix);
  }
}

export interface RotatedRefreshToken {
  username: string;
  refreshToken: string;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class RefreshTokenStore {
  private readonly database: DatabaseSync;

  constructor(databasePath = defaultDatabasePath) {
    migrateLegacyDatabase(databasePath);
    fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(databasePath);
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS refresh_tokens_expiry_idx
        ON refresh_tokens (expires_at);
    `);
    if (databasePath !== ":memory:") fs.chmodSync(databasePath, 0o600);
  }

  issue(username: string): string {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + refreshLifetimeMs;
    this.database
      .prepare("INSERT INTO refresh_tokens (token_hash, username, expires_at) VALUES (?, ?, ?)")
      .run(hashToken(token), username, expiresAt);
    return token;
  }

  rotate(token: string): RotatedRefreshToken | null {
    const oldHash = hashToken(token);
    const nextToken = randomBytes(32).toString("base64url");
    const now = Date.now();

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const current = this.database
        .prepare("SELECT username, expires_at FROM refresh_tokens WHERE token_hash = ?")
        .get(oldHash) as { username: string; expires_at: number } | undefined;

      if (!current) {
        this.database.exec("COMMIT");
        return null;
      }

      this.database.prepare("DELETE FROM refresh_tokens WHERE token_hash = ?").run(oldHash);
      if (current.expires_at <= now) {
        this.database.exec("COMMIT");
        return null;
      }

      this.database
        .prepare("INSERT INTO refresh_tokens (token_hash, username, expires_at) VALUES (?, ?, ?)")
        .run(hashToken(nextToken), current.username, now + refreshLifetimeMs);
      this.database.exec("COMMIT");
      return { username: current.username, refreshToken: nextToken };
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }
}

let refreshTokenStore: RefreshTokenStore | undefined;

function getRefreshTokenStore(): RefreshTokenStore {
  refreshTokenStore ??= new RefreshTokenStore(
    process.env.REFRESH_TOKEN_DB || defaultDatabasePath
  );
  return refreshTokenStore;
}

export function issueRefreshToken(username: string): string {
  return getRefreshTokenStore().issue(username);
}

export function rotateRefreshToken(token: string): RotatedRefreshToken | null {
  return getRefreshTokenStore().rotate(token);
}

export function closeRefreshTokenStore(): void {
  refreshTokenStore?.close();
  refreshTokenStore = undefined;
}
