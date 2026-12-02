import SQLiteTagSpawned from "sqlite-tag-spawned";
import bcrypt from "bcryptjs";

export async function checkUser(account: string, password: string): Promise<boolean> {
  if (!account || !password) return false;
  const { get, close } = SQLiteTagSpawned("./public/data/secure/users.db");
  try {
    const row = await get`SELECT * FROM users WHERE username = ${account}`;
    if (!row?.password) return false;
    return bcrypt.compare(password, row.password);
  } finally {
    close();
  }
}
