import fs from "node:fs";

// The settings in .env, for what the environment does not set already. Import this before
// anything that reads them. There is no such file in a container.
if (fs.existsSync(".env")) process.loadEnvFile(".env");
