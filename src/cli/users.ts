import prompts from "prompts";
import { closeRefreshTokenStore, removeRefreshTokens } from "../auth/refreshTokens.ts";
import {
  addUser,
  endSessions,
  hasUser,
  listUsers,
  removeUser,
  setCanManagePlugins,
  setCanUpload,
  setPassword,
  UserExistsError,
  UserNotFoundError,
} from "../auth/users.ts";

const usage = `Usage:
  pnpm users add <name>              add an account; asks for the password and the plugin right
  pnpm users password <name>         set another password; signs the account out everywhere
  pnpm users signout <name>          sign the account out on every device
  pnpm users remove <name>           remove the account; signs it out everywhere
  pnpm users plugins <name> on|off   allow or forbid installing and managing plugins
  pnpm users uploads <name> on|off   allow or forbid uploading files to the collection
  pnpm users list                    list the accounts`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const onCancel = () => fail("Cancelled.");

const passwordQuestions = (name: string) => [
  {
    type: "password" as const,
    name: "password",
    message: `Password for ${name}`,
    validate: (value: string) => value.length >= 8 || "Use at least 8 characters",
  },
  { type: "password" as const, name: "repeat", message: "Password again", validate: () => true },
];

/** The refresh tokens no longer work already; this only clears them away. */
function forgetTokens(name: string): void {
  removeRefreshTokens(name);
  closeRefreshTokenStore();
}

async function password(name: string | undefined): Promise<void> {
  if (!name) fail(usage);
  if (!hasUser(name)) fail(`There is no account named ${name}`);
  const answers = await prompts(passwordQuestions(name), { onCancel });
  if (answers.password !== answers.repeat) fail("The passwords are not the same.");
  await setPassword(name, String(answers.password));
  forgetTokens(name);
  console.log(`Changed the password of ${name}, who has to sign in again on every device.`);
}

function signout(name: string | undefined): void {
  if (!name) fail(usage);
  endSessions(name);
  forgetTokens(name);
  console.log(`${name} has to sign in again on every device.`);
}

async function remove(name: string | undefined): Promise<void> {
  if (!name) fail(usage);
  if (!hasUser(name)) fail(`There is no account named ${name}`);
  const { sure } = await prompts(
    { type: "confirm", name: "sure", message: `Remove the account ${name}? The music stays.`, initial: false },
    { onCancel }
  );
  if (sure !== true) fail("Cancelled.");
  removeUser(name);
  forgetTokens(name);
  console.log(`Removed ${name}.`);
}

async function add(name: string | undefined): Promise<void> {
  if (!name) fail(usage);
  const answers = await prompts(
    [
      ...passwordQuestions(name),
      {
        type: "confirm",
        name: "canManagePlugins",
        message: "May this account install plugins? Plugins run for everyone who signs in.",
        initial: false,
      },
      {
        type: "confirm",
        name: "canUpload",
        message: "May this account upload files to the collection?",
        initial: false,
      },
    ],
    { onCancel }
  );
  if (answers.password !== answers.repeat) fail("The passwords are not the same.");
  await addUser(name, String(answers.password), answers.canManagePlugins === true, answers.canUpload === true);
  const rights = [
    answers.canManagePlugins === true ? "manage plugins" : "",
    answers.canUpload === true ? "upload" : "",
  ].filter(Boolean);
  console.log(`Added ${name}${rights.length ? `, who may ${rights.join(" and ")}` : ""}.`);
}

function plugins(name: string | undefined, setting: string | undefined): void {
  if (!name || (setting !== "on" && setting !== "off")) fail(usage);
  setCanManagePlugins(name, setting === "on");
  console.log(`${name} ${setting === "on" ? "may now" : "may no longer"} manage plugins.`);
}

function uploads(name: string | undefined, setting: string | undefined): void {
  if (!name || (setting !== "on" && setting !== "off")) fail(usage);
  setCanUpload(name, setting === "on");
  console.log(`${name} ${setting === "on" ? "may now" : "may no longer"} upload files.`);
}

function list(): void {
  for (const user of listUsers()) {
    const rights = [user.canManagePlugins ? "may manage plugins" : "", user.canUpload ? "may upload" : ""].filter(Boolean);
    console.log(`${user.name}${rights.length ? `  (${rights.join(", ")})` : ""}`);
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === "add") await add(rest[0]);
  else if (command === "password") await password(rest[0]);
  else if (command === "signout") signout(rest[0]);
  else if (command === "remove") await remove(rest[0]);
  else if (command === "plugins") plugins(rest[0], rest[1]);
  else if (command === "uploads") uploads(rest[0], rest[1]);
  else if (command === "list") list();
  else fail(usage);
} catch (error) {
  if (error instanceof UserExistsError || error instanceof UserNotFoundError) fail(error.message);
  throw error;
}
