import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkPassword, hashPassword, isOldHash } from "./passwords.ts";

// Lives in the persistent public/data volume; denySecureFiles keeps it unreachable over HTTP.
const defaultDatabasePath = path.resolve("./public/data/secure/users.db");
const migrated = new Set<string>();

export class UserExistsError extends Error {}
export class UserNotFoundError extends Error {}

function databasePath(): string {
  return process.env.USERS_DB || defaultDatabasePath;
}

function openDatabase(): DatabaseSync {
  const file = databasePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(file, { timeout: 2000 });
  if (!migrated.has(file)) {
    migrate(database);
    if (process.platform !== "win32") keepPrivate(file);
    migrated.add(file);
  }
  return database;
}

/** Only the server's own user may read the password hashes; earlier versions left the file open to others. */
function keepPrivate(file: string): void {
  if ((fs.statSync(file).mode & 0o077) === 0) return;
  try {
    fs.chmodSync(file, 0o600);
  } catch (error) {
    // Another user's file, or a volume without modes: signing in matters more.
    process.emitWarning(`Other users of this machine may be able to read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Creates the users table when it is missing and adds columns that newer versions need.
 * Accounts that existed before plugin support may not manage plugins.
 */
function migrate(database: DatabaseSync): void {
  database.exec("CREATE TABLE IF NOT EXISTS users (username TEXT, password TEXT)");
  const columns = database.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "canManagePlugins")) {
    database.exec("ALTER TABLE users ADD COLUMN canManagePlugins INTEGER NOT NULL DEFAULT 0");
  }
  // Accounts that existed before uploads may not upload: like plugins, the right is given on purpose.
  if (!columns.some((column) => column.name === "canUpload")) {
    database.exec("ALTER TABLE users ADD COLUMN canUpload INTEGER NOT NULL DEFAULT 0");
  }
  // Apart from the users, so that it outlives a removed account: its tokens must not
  // work again when an account with the same name is added.
  database.exec("CREATE TABLE IF NOT EXISTS sessions (username TEXT PRIMARY KEY, version INTEGER NOT NULL)");
}

function withDatabase<T>(work: (database: DatabaseSync) => T): T {
  using database = openDatabase();
  return work(database);
}

/** Runs the users table migration. Called at startup so the column exists before the first request. */
export function migrateUsers(): void {
  withDatabase(() => undefined);
}

export async function checkUser(account: string, password: string): Promise<boolean> {
  if (!account || !password) return false;
  const { stored, anyOldHash } = withDatabase((database) => ({
    stored: database.prepare("SELECT password FROM users WHERE username = ?").get(account)?.password,
    anyOldHash: database.prepare("SELECT password FROM users WHERE password LIKE '$2%' LIMIT 1").get()?.password,
  }));
  const hash = typeof stored === "string" ? stored : undefined;
  // Also for an unknown name: answering at once would tell which names exist.
  const fits = await checkPassword(password, hash, typeof anyOldHash === "string" ? anyOldHash : undefined);
  if (fits && hash !== undefined && isOldHash(hash)) await replaceOldHash(account, password, hash);
  return fits;
}

/** Only at a sign-in is the password known, so that is when an old hash can be replaced. */
async function replaceOldHash(account: string, password: string, oldHash: string): Promise<void> {
  try {
    const hash = await hashPassword(password);
    // Not when the password was changed meanwhile.
    withDatabase((database) =>
      database.prepare("UPDATE users SET password = ? WHERE username = ? AND password = ?").run(hash, account, oldHash)
    );
  } catch (error) {
    // The old hash still works, and the next sign-in tries again.
    process.emitWarning(`Unable to renew a password hash: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The version of an account's sessions. Tokens carry the one they were issued with, and
 * stop working when it goes up. Tokens from before there were versions count as 0.
 */
export function sessionVersion(account: string): number {
  const row = withDatabase((database) =>
    database.prepare("SELECT version FROM sessions WHERE username = ?").get(account)
  ) as { version?: unknown } | undefined;
  return typeof row?.version === "number" ? row.version : 0;
}

/** Changes an account and ends its sessions: both, or neither. */
function changeAndEndSessions(account: string, change: (database: DatabaseSync) => boolean): void {
  withDatabase((database) => {
    database.exec("BEGIN IMMEDIATE");
    try {
      if (!change(database)) throw new UserNotFoundError(`There is no account named ${account}`);
      database
        .prepare(
          "INSERT INTO sessions (username, version) VALUES (?, 1) ON CONFLICT (username) DO UPDATE SET version = version + 1"
        )
        .run(account);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  });
}

/** Signs an account out on every device. */
export function endSessions(account: string): void {
  changeAndEndSessions(
    account,
    (database) => database.prepare("SELECT 1 FROM users WHERE username = ?").get(account) !== undefined
  );
}

/** Sets another password, and signs the account out on every device. */
export async function setPassword(account: string, password: string): Promise<void> {
  const hash = await hashPassword(password);
  changeAndEndSessions(
    account,
    (database) => database.prepare("UPDATE users SET password = ? WHERE username = ?").run(hash, account).changes !== 0
  );
}

/** Removes an account, and ends its sessions. */
export function removeUser(account: string): void {
  changeAndEndSessions(
    account,
    (database) => database.prepare("DELETE FROM users WHERE username = ?").run(account).changes !== 0
  );
}

/** Read from the database on every call, so taking the right away works at once. */
export function canManagePlugins(account: string | undefined): boolean {
  if (!account) return false;
  const row = withDatabase((database) =>
    database.prepare("SELECT canManagePlugins FROM users WHERE username = ?").get(account)
  ) as { canManagePlugins?: unknown } | undefined;
  return row?.canManagePlugins === 1;
}

/** Read from the database on every call, like canManagePlugins. */
export function canUpload(account: string | undefined): boolean {
  if (!account) return false;
  const row = withDatabase((database) =>
    database.prepare("SELECT canUpload FROM users WHERE username = ?").get(account)
  ) as { canUpload?: unknown } | undefined;
  return row?.canUpload === 1;
}

export function setCanUpload(account: string, mayUpload: boolean): void {
  withDatabase((database) => {
    const result = database.prepare("UPDATE users SET canUpload = ? WHERE username = ?").run(mayUpload ? 1 : 0, account);
    if (result.changes === 0) throw new UserNotFoundError(`There is no account named ${account}`);
  });
}

export function hasUser(account: string): boolean {
  return withDatabase((database) => database.prepare("SELECT 1 FROM users WHERE username = ?").get(account)) !== undefined;
}

export async function addUser(
  account: string,
  password: string,
  mayManagePlugins: boolean,
  mayUpload = false
): Promise<void> {
  const hash = await hashPassword(password);
  withDatabase((database) => {
    if (database.prepare("SELECT 1 FROM users WHERE username = ?").get(account)) {
      throw new UserExistsError(`An account named ${account} exists already`);
    }
    database
      .prepare("INSERT INTO users (username, password, canManagePlugins, canUpload) VALUES (?, ?, ?, ?)")
      .run(account, hash, mayManagePlugins ? 1 : 0, mayUpload ? 1 : 0);
  });
}

export function setCanManagePlugins(account: string, mayManagePlugins: boolean): void {
  withDatabase((database) => {
    const result = database
      .prepare("UPDATE users SET canManagePlugins = ? WHERE username = ?")
      .run(mayManagePlugins ? 1 : 0, account);
    if (result.changes === 0) throw new UserNotFoundError(`There is no account named ${account}`);
  });
}

export function listUsers(): Array<{ name: string; canManagePlugins: boolean; canUpload: boolean }> {
  return withDatabase((database) =>
    (database.prepare("SELECT username, canManagePlugins, canUpload FROM users ORDER BY username").all() as Array<{
      username: string;
      canManagePlugins: number;
      canUpload: number;
    }>).map((row) => ({
      name: row.username,
      canManagePlugins: row.canManagePlugins === 1,
      canUpload: row.canUpload === 1,
    }))
  );
}
