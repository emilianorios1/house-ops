import { config } from "dotenv";
config({
  path: ".env.local",
  quiet: true,
  override: !process.env.HOUSE_OPS_DATABASE_OVERRIDE,
});
import { PrismaClient } from "@prisma/client";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { generateVAPIDKeys } from "web-push";
const rootUrl = new URL(process.env.DATABASE_URL!);
if (!["localhost", "127.0.0.1"].includes(rootUrl.hostname))
  throw new Error("Browser fixtures must use an isolated local database.");
const rootDb = new PrismaClient();
const name = `house_ops_e2e_${Date.now()}`;
const url = new URL(rootUrl);
url.pathname = `/${name}`;
const port = process.env.E2E_TEST_PORT ?? "3100";
const pushKeys = generateVAPIDKeys();
const invoiceToken = randomBytes(32).toString("hex");
const env = {
  ...process.env,
  HOUSE_OPS_DATABASE_OVERRIDE: "1",
  HOUSE_OPS_TEST_BUILD_DIR: ".private/next-e2e",
  DATABASE_URL: url.href,
  AUTH_URL: `http://localhost:${port}`,
  BETTER_AUTH_URL: `http://localhost:${port}`,
  VAPID_PUBLIC_KEY: pushKeys.publicKey,
  VAPID_PRIVATE_KEY: pushKeys.privateKey,
  VAPID_SUBJECT: "https://example.test",
  CASA_INVOICE_TOKEN_SHA256: createHash("sha256")
    .update(invoiceToken)
    .digest("hex"),
  DOCUMENT_STORE_PATH: ".private/" + name + "-documents",
  E2E_BASE_URL: `http://localhost:${port}`,
  NEXT_TELEMETRY_DISABLED: "1",
};
function run(args: string[]) {
  const r = spawnSync(process.execPath, args, { env, stdio: "inherit" });
  if (r.status !== 0) throw new Error("Browser validation command failed.");
}
async function main() {
  await rootDb.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  let server: ReturnType<typeof spawn> | undefined;
  try {
    run(["--import", "tsx", "scripts/migrate.ts"]);
    run(["--import", "tsx", "scripts/seed.ts"]);
    // Exercise the installed PWA against production assets, without dev HMR reloads.
    run(["node_modules/next/dist/bin/next", "build"]);
    server = spawn(
      process.execPath,
      [
        "node_modules/next/dist/bin/next",
        "start",
        "--hostname",
        "127.0.0.1",
        "--port",
        port,
      ],
      { env, stdio: "ignore" },
    );
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`http://localhost:${port}/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) throw new Error("Isolated browser app did not become ready.");
    const result = spawnSync(
      process.execPath,
      ["node_modules/@playwright/test/cli.js", "test"],
      { env: { ...env, E2E_INVOICE_TOKEN: invoiceToken }, stdio: "inherit" },
    );
    process.exitCode = result.status ?? 1;
  } finally {
    if (server && server.exitCode === null) {
      const exited = new Promise<void>((r) => server!.once("exit", () => r()));
      server.kill();
      await exited;
    }
    await rootDb.$executeRawUnsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await rootDb.$disconnect();
  }
}
main().catch(() => {
  console.error(
    "Isolated browser verification failed; household records were not used.",
  );
  process.exitCode = 1;
});
