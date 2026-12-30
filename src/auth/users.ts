import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import bcrypt from "bcryptjs";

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
  const database = new DatabaseSync(file);
  if (!migrated.has(file)) {
    migrate(database);
    migrated.add(file);
  }
  return database;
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
}

function withDatabase<T>(work: (database: DatabaseSync) => T): T {
  const database = openDatabase();
  try {
    return work(database);
  } finally {
    database.close();
  }
}

/** Runs the users table migration. Called at startup so the column exists before the first request. */
export function migrateUsers(): void {
  withDatabase(() => undefined);
}

export async function checkUser(account: string, password: string): Promise<boolean> {
  if (!account || !password) return false;
  // An unknown name is checked against another account's password, and refused whatever
  // comes out: answering at once would tell which names exist.
  const row = withDatabase((database) =>
    database
      .prepare("SELECT password, username = ? AS known FROM users ORDER BY known DESC LIMIT 1")
      .get(account)
  ) as { password?: unknown; known?: unknown } | undefined;
  if (typeof row?.password !== "string") return false;
  const matches = await bcrypt.compare(password, row.password);
  return matches && row.known === 1;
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

export async function addUser(
  account: string,
  password: string,
  mayManagePlugins: boolean,
  mayUpload = false
): Promise<void> {
  const hash = await bcrypt.hash(password, 12);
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
