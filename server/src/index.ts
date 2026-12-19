import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalApp } from "./api/localApp.ts";
import { loadConfig, loadDotEnv } from "./config.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

loadDotEnv(path.join(repoRoot, ".env"));
const config = loadConfig();
const webDistDir = path.join(repoRoot, "web", "dist");
const { app, close } = createLocalApp(config, path.join(repoRoot, ".env"), webDistDir);

const server = app.listen(config.port, config.host, () => {
  console.log(`IBKR tracker server listening on http://${config.host}:${config.port}`);
});

function shutdown(): void {
  server.close(() => {
    close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
