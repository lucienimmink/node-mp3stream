import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1000;
// Lives in the persistent public/data volume; denySecureFiles keeps it unreachable over HTTP.
const defaultDatabasePath = path.resolve("./public/data/secure/refresh-tokens.db");

export interface RotatedRefreshToken {
  username: string;
  refreshToken: string;
  /** The version of the account's sessions at sign-in; see sessionVersion in users.ts. */
  sessionVersion: number;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class RefreshTokenStore {
  private readonly database: DatabaseSync;

  constructor(databasePath = defaultDatabasePath) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(databasePath, { timeout: 2000 });
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS refresh_tokens_expiry_idx
        ON refresh_tokens (expires_at);
    `);
    const columns = this.database.prepare("PRAGMA table_info(refresh_tokens)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "session_version")) {
      this.database.exec("ALTER TABLE refresh_tokens ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0");
    }
    if (databasePath !== ":memory:") fs.chmodSync(databasePath, 0o600);
  }

  issue(username: string, sessionVersion = 0): string {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + refreshLifetimeMs;
    this.database
      .prepare("INSERT INTO refresh_tokens (token_hash, username, expires_at, session_version) VALUES (?, ?, ?, ?)")
      .run(hashToken(token), username, expiresAt, sessionVersion);
    return token;
  }

  rotate(token: string): RotatedRefreshToken | null {
    const oldHash = hashToken(token);
    const nextToken = randomBytes(32).toString("base64url");
    const now = Date.now();

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const current = this.database
        .prepare("SELECT username, expires_at, session_version FROM refresh_tokens WHERE token_hash = ?")
        .get(oldHash) as { username: string; expires_at: number; session_version: number } | undefined;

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
        .prepare("INSERT INTO refresh_tokens (token_hash, username, expires_at, session_version) VALUES (?, ?, ?, ?)")
        .run(hashToken(nextToken), current.username, now + refreshLifetimeMs, current.session_version);
      this.database.exec("COMMIT");
      return { username: current.username, refreshToken: nextToken, sessionVersion: current.session_version };
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Removes every token of an account. */
  remove(username: string): void {
    this.database.prepare("DELETE FROM refresh_tokens WHERE username = ?").run(username);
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

export function issueRefreshToken(username: string, sessionVersion = 0): string {
  return getRefreshTokenStore().issue(username, sessionVersion);
}

export function removeRefreshTokens(username: string): void {
  getRefreshTokenStore().remove(username);
}

export function rotateRefreshToken(token: string): RotatedRefreshToken | null {
  return getRefreshTokenStore().rotate(token);
}

export function closeRefreshTokenStore(): void {
  refreshTokenStore?.close();
  refreshTokenStore = undefined;
}
