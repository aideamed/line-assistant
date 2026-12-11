// Usage: node src/main.ts sync login | sync run | sync once | mcp serve | server
process.umask(0o077); // new files (db, token) are owner-only
const [a, b] = process.argv.slice(2);

if (a === "sync" && b === "login") {
  const { login } = await import("./sync.ts");
  await login();
  process.exit(0);
} else if (a === "sync" && b === "run") {
  const { run } = await import("./sync.ts");
  process.exit(await run());
} else if (a === "sync" && b === "once") {
  const { once } = await import("./sync.ts");
  process.exit(await once());
} else if (a === "mcp" && b === "serve") {
  // no linejs in this process: dynamic import keeps it out of the MCP container's code path
  const { mcpConfig } = await import("./config.ts");
  const { openReadOnly } = await import("./db.ts");
  const { SqliteStore } = await import("./store.ts");
  const { createHttpServer } = await import("./mcp.ts");
  const token = process.env.MCP_TOKEN ?? "";
  if (!token) { console.error("MCP_TOKEN is not set; refusing to start"); process.exit(2); }
  const cfg = mcpConfig();
  let st: InstanceType<typeof SqliteStore> | undefined;
  const server = createHttpServer({ token, store: () => (st ??= new SqliteStore(openReadOnly(cfg.dbPath))) });
  const port = Number(process.env.PORT ?? 8771);
  server.listen(port, "0.0.0.0", () => console.error(`mcp listening on :${port} (/mcp, /health)`));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else if (a === "server") {
  // Cloud Run: scheduler hook + MCP + login page (STORE defaults to firestore here)
  process.env.STORE ??= "firestore";
  const { createApp, checkSecrets } = await import("./server.ts");
  const { FirestoreStore, newFirestore } = await import("./firestore-store.ts");
  const { SqliteStore } = await import("./store.ts");
  const { syncConfig } = await import("./config.ts");
  const { openWritable } = await import("./db.ts");
  const env = process.env;
  const secrets = { syncSecret: env.SYNC_SECRET ?? "", mcpToken: env.MCP_TOKEN ?? "", mcpPathSecret: env.MCP_PATH_SECRET ?? "", loginSecret: env.LOGIN_SECRET ?? "" };
  checkSecrets(secrets);
  const store = env.STORE === "firestore" ? new FirestoreStore(newFirestore()) : new SqliteStore(openWritable(syncConfig().dbPath));
  const { lazyRetry } = await import("./lazy.ts");
  const sync = async () => await import("./sync.ts");
  const runtime = lazyRetry(() => sync().then((m) => m.openRuntime({ store }))); // a failed open (Firestore hiccup) is retried next call
  const server = createApp({
    store, secrets,
    runSync: async () => (await sync()).runOnce(await runtime()),
    login: async (cb) => (await sync()).performLogin(await runtime(), cb),
  });
  const port = Number(env.PORT ?? 8080);
  server.listen(port, "0.0.0.0", () => console.error(`server listening on :${port}`));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else {
  console.error("usage: main.ts sync login | sync run | sync once | mcp serve | server");
  process.exit(64);
}
