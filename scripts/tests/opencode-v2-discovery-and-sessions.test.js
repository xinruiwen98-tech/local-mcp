import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

import { createSessionController } from "../../src/ui/sessions.js";
import { ACP_AGENT_CATALOG } from "../../src/agents/acp-registry.js";
import { inferEngineFromBinNames } from "../../src/agents/embedded-runtimes.js";
import { getEngineModelCatalogSync } from "../../src/agents/model-catalog.js";
import { discoverAgentProjects } from "../../src/agents/projects.js";
import {
  findBundledAppExecutable,
  findBundledOpenCodeCandidates,
} from "../../src/agents/providers/bin-resolve.js";
import { createOpenCodeAdapter, discoverLoopbackUrlsForProcess } from "../../src/agents/providers/opencode.js";
import {
  buildOpenCodeAuthHeaders,
  readOpenCodeServicePassword,
} from "../../src/agents/providers/opencode-rpc.js";
import {
  findOpenCodeSessionContext,
  loadOpenCodeSessionDetail,
  scanOpenCodeSessionIds,
  scanOpenCodeSessions,
} from "../../src/ui/sessions/opencode.js";

const require = createRequire(import.meta.url);
function getSqliteSync() {
  try {
    return require("node:sqlite");
  } catch {
    return null;
  }
}

async function makeTempDir(t) {
  const rawDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-oc-v2-"));
  const dir = realpathSync.native ? realpathSync.native(rawDir) : path.resolve(rawDir);
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("OpenCode 2.x Rune desktop & CLI binary discovery (Windows + macOS + ACP catalog)", async (t) => {
  const home = await makeTempDir(t);
  const localAppData = path.join(home, "AppData", "Local");
  const appData = path.join(home, "AppData", "Roaming");
  const env = { LOCALAPPDATA: localAppData, APPDATA: appData, ProgramFiles: path.join(home, "ProgramFiles") };

  const desktopDir = path.join(localAppData, "Programs", "@opencode-aidesktop");
  await mkdir(desktopDir, { recursive: true });
  const desktopExe = path.join(desktopDir, "opencode-desktop.exe");
  const bundledCli = path.join(desktopDir, "opencode-cli.exe");
  await writeFile(desktopExe, "");
  await writeFile(bundledCli, "");

  const olderStage = path.join(appData, "rune-opencode.stable", "cli", "2.6.5-x64-aaa");
  const newerStage = path.join(appData, "rune-opencode.stable", "cli", "2.10.0-x64-bbb");
  await mkdir(olderStage, { recursive: true });
  await mkdir(newerStage, { recursive: true });
  await writeFile(path.join(olderStage, "opencode-cli.exe"), "");
  const newestStagedCli = path.join(newerStage, "opencode-cli.exe");
  await writeFile(newestStagedCli, "");

  const winCandidates = findBundledOpenCodeCandidates({ platform: "win32", home, env });
  assert.ok(winCandidates.includes(bundledCli), "must discover @opencode-aidesktop/opencode-cli.exe");
  assert.ok(
    winCandidates.includes(newestStagedCli),
    "must discover newest staged rune-opencode.stable CLI via numeric sort"
  );
  assert.ok(
    winCandidates.indexOf(bundledCli) < winCandidates.indexOf(newestStagedCli),
    "primary installed @opencode-aidesktop CLI must precede staged cache"
  );

  const foundDesktop = findBundledAppExecutable("opencode", { platform: "win32", home, env });
  assert.equal(foundDesktop, desktopExe, "findBundledAppExecutable must detect opencode-desktop.exe");

  const macCandidates = findBundledOpenCodeCandidates({
    platform: "darwin",
    home: "/Users/tester",
    env: { LOCALMCP_MACOS_APPS_DIR: "/Applications" },
  });
  assert.ok(macCandidates.includes("/Applications/OpenCode.app/Contents/MacOS/opencode-cli"));
  assert.ok(macCandidates.includes("/Applications/OpenCode.app/Contents/Resources/bin/opencode-cli"));
  assert.ok(macCandidates.includes("/Users/tester/Applications/OpenCode.app/Contents/MacOS/opencode-cli"));
  assert.ok(
    !macCandidates.some((p) => p.includes("\\")),
    "darwin candidates must use POSIX separators"
  );

  // Simulate macOS/Linux CI calling platform: "win32" with POSIX temp paths (no backslashes)
  const posixWinCandidates = findBundledOpenCodeCandidates({
    platform: "win32",
    home: "/tmp/oc-win-posix",
    env: {
      LOCALAPPDATA: "/tmp/oc-win-posix/AppData/Local",
      APPDATA: "/tmp/oc-win-posix/AppData/Roaming",
      ProgramFiles: "/tmp/oc-win-posix/ProgramFiles",
    },
  });
  assert.ok(
    posixWinCandidates.includes("/tmp/oc-win-posix/AppData/Local/Programs/@opencode-aidesktop/opencode-cli.exe"),
    "must preserve POSIX separators when win32 candidate lookup uses POSIX home/env"
  );
  assert.ok(
    !posixWinCandidates.some((p) => p.includes("\\")),
    "win32 candidate lookup on POSIX home/env must not mix backslashes"
  );

  // Verify Linux XDG paths use POSIX separators
  const linuxCandidates = findBundledOpenCodeCandidates({
    platform: "linux",
    home: "/home/tester",
    env: {
      XDG_CACHE_HOME: "/home/tester/.cache",
      XDG_DATA_HOME: "/home/tester/.local/share",
    },
  });
  assert.ok(linuxCandidates.includes("/home/tester/.opencode/bin/opencode"));
  assert.ok(linuxCandidates.includes("/home/tester/.cache/opencode/bin/opencode-cli"));
  assert.ok(
    !linuxCandidates.some((p) => p.includes("\\")),
    "linux candidates must use POSIX separators"
  );

  assert.equal(inferEngineFromBinNames(["opencode-cli"]), "opencode");

  const acpDef = ACP_AGENT_CATALOG.find((d) => d.engine === "opencode");
  assert.ok(acpDef, "ACP catalog must include opencode");
  assert.ok(acpDef.binNames.includes("opencode-cli"), "ACP catalog binNames must include opencode-cli");
  const acpExtras = acpDef.extraPaths({ home, env, platform: "win32" });
  assert.ok(acpExtras.includes(bundledCli), "ACP extraPaths must include @opencode-aidesktop/opencode-cli.exe");
});

test("Windows discovers the ai.opencode.desktop install without a bundled CLI", async (t) => {
  const home = await makeTempDir(t);
  const env = { LOCALAPPDATA: home, ProgramFiles: home };
  const dir = path.join(home, "Programs", "ai.opencode.desktop");
  await mkdir(dir, { recursive: true });
  const exe = path.join(dir, "opencode-desktop.exe");
  await writeFile(exe, "");
  assert.equal(findBundledAppExecutable("opencode", { platform: "win32", home, env }), exe);
});

test("Windows shares in-flight process probes and isolates listeners by exact image and PID", async () => {
  let scans = 0;
  let fallbacks = 0;
  const run = async (cmd, args, opts) => {
    assert.equal(opts.windowsHide, true);
    if (cmd === "powershell.exe") {
      scans++;
      if (scans !== 2) throw new Error("PowerShell unavailable");
      return { stdout: '"ProcessName","Id"\r\n"OpenCode-CLI","42"\r\n"mimo","44"\r\n"other-opencode","45"' };
    }
    if (cmd === "tasklist") {
      if (++fallbacks === 1) throw new Error("tasklist timed out");
      return { stdout: '"OpenCode.EXE","42","Console"' };
    }
    assert.equal(cmd, "netstat");
    return { stdout: [
      "TCP 127.0.0.1:4123 0.0.0.0:0 LISTENING 42",
      "TCP 127.0.0.1:4124 0.0.0.0:0 LISTENING 44",
      "TCP 127.0.0.1:4125 0.0.0.0:0 LISTENING 45",
      "TCP 127.0.0.1:4126 0.0.0.0:0 ESTABLISHED 42",
    ].join("\r\n") };
  };
  const discover = (cacheKey, winImageNames) =>
    discoverLoopbackUrlsForProcess({ cacheKey, winImageNames, platform: "win32", run });
  const oc = () => discover("test-oc", ["opencode.exe", "opencode-cli.exe"]);
  assert.deepEqual(await oc(), []);
  const [opencode, mimo] = await Promise.all([oc(), discover("test-mimo", ["mimo.exe"])]);
  assert.equal(scans, 2, "a timeout must not poison the cache, and a concurrent retry uses one snapshot");
  assert.deepEqual(opencode, ["http://127.0.0.1:4123"]);
  assert.deepEqual(mimo, ["http://127.0.0.1:4124"]);
  assert.deepEqual(await discover("test-fallback", ["opencode.exe"]), opencode);
  assert.equal(fallbacks, 2);
});

test("automatic desktop discovery never probes configured or guessed ports", async (t) => {
  const urls = [];
  const adapter = createOpenCodeAdapter({
    homeDir: await makeTempDir(t),
    env: { OPENCODE_SERVER_URL: "http://127.0.0.1:4567" },
    fetchImpl: async (url) => {
      urls.push(url);
      return new Response("[]");
    },
  });
  t.after(() => adapter.close());
  await adapter.refreshProbe({ discoveredOnly: true });
  assert.deepEqual(urls, []);
  await adapter.refreshProbe();
  assert.deepEqual(urls, ["http://127.0.0.1:4567/session"]);
});

test("OpenCode HTTP keeps the original session in a Unicode working directory without CLI fallback", async (t) => {
  const home = await makeTempDir(t);
  const cwd = path.join(home, "默认项目 #1 & 50%");
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    requests.push({ path: url.pathname, cwd: url.searchParams.get("directory"), header: req.headers["x-opencode-directory"] });
    if (url.pathname.endsWith("/event")) return res.writeHead(404).end();
    if (url.pathname.endsWith("/status")) return res.end(JSON.stringify({ ses_existing: { type: "busy" } }));
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const adapter = createOpenCodeAdapter({
    homeDir: home, env: {}, manageServer: false,
    probeServer: async () => "http://127.0.0.1:" + server.address().port + "/api",
    findBin: () => "mock-opencode",
    spawnCli: () => assert.fail("unexpected CLI fallback"),
  });
  t.after(() => adapter.close());
  const targetId = "ses_existing";
  const opts = { targetId, message: "test", cwd };
  assert.equal((await adapter.pushMessage(opts)).transport, "opencode_http");
  assert.equal((await adapter.steer(opts)).steered, true);
  assert.equal((await adapter.getSessionStatus(targetId, { cwd })).busy, true);
  await adapter.pushMessage({ ...opts, profile: "rpc" });
  await adapter.cancel({ sessionId: targetId, cwd });
  const scoped = requests.filter((r) => r.path !== "/api/global/event");
  assert.deepEqual(scoped.map((r) => r.path), [
    "/api/session/ses_existing/message", "/api/session/ses_existing/prompt_async", "/api/session/status",
    "/api/event", "/api/session/ses_existing/prompt_async", "/api/session/ses_existing/abort",
  ]);
  for (const req of scoped) {
    assert.equal(req.cwd, cwd);
    assert.equal(req.header, undefined);
  }
  const ascii = path.resolve(path.parse(home).root, "ascii project");
  await adapter.getSessionStatus(targetId, { cwd: ascii });
  assert.equal(requests.at(-1).header, ascii);
  assert.equal(requests.at(-1).cwd, ascii);
});

test("OpenCode 2.x HTTP probe rejects /session HTML SPA, reads service.json auth, and probes /api/session", async (t) => {
  const home = await makeTempDir(t);
  const cfgDir = path.join(home, ".config", "opencode");
  await mkdir(cfgDir, { recursive: true });
  await writeFile(
    path.join(cfgDir, "service.json"),
    JSON.stringify({ password: "svc-test-password" }),
    "utf8"
  );

  // Default call without opt-in must remain isolated from host/service.json
  assert.deepEqual(buildOpenCodeAuthHeaders({}), {});
  assert.equal(readOpenCodeServicePassword({ homeDir: home, env: {} }), "svc-test-password");

  const svcHeaders = buildOpenCodeAuthHeaders({}, { homeDir: home, allowServiceConfigFallback: true });
  const expectedSvcAuth = `Basic ${Buffer.from("opencode:svc-test-password", "utf8").toString("base64")}`;
  assert.equal(svcHeaders.authorization, expectedSvcAuth);

  // Env var still wins over service.json
  const envHeaders = buildOpenCodeAuthHeaders(
    { OPENCODE_SERVER_PASSWORD: "env-override-pw" },
    { homeDir: home, allowServiceConfigFallback: true }
  );
  assert.equal(
    envHeaders.authorization,
    `Basic ${Buffer.from("opencode:env-override-pw", "utf8").toString("base64")}`
  );

  let busyMode = false;
  const seenAuth = [];
  const srv = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/session") {
      // Simulate OpenCode 2.x SPA fallback returning 200 HTML
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>OpenCode Web SPA</body></html>");
      return;
    }
    if (urlPath.startsWith("/api/")) {
      seenAuth.push({ path: urlPath, auth: req.headers.authorization || "" });
      if (req.headers.authorization !== expectedSvcAuth) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" }));
        return;
      }
    }
    if (req.method === "GET" && urlPath === "/api/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "ses_v2_live", title: "Live V2" }] }));
      return;
    }
    if (req.method === "GET" && urlPath === "/api/session/status") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ _tag: "InvalidRequestError", message: 'Expected a string starting with "ses"' }));
      return;
    }
    if (req.method === "GET" && urlPath === "/api/session/ses_v2_live") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            id: "ses_v2_live",
            outcome: busyMode ? null : "succeeded",
            time: { created: 1000, updated: 2000, busy: 1900, idle: busyMode ? 1500 : 1800 },
          },
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });

  const adapter = createOpenCodeAdapter({
    homeDir: home,
    env: {},
    findBin: () => "",
    serverUrls: [baseUrl],
    manageServer: false,
  });
  t.after(async () => {
    await adapter.close();
  });

  await adapter.refreshProbe();
  const probe = adapter.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.installed, true);
  assert.equal(probe.running, true);
  assert.equal(probe.transport, "opencode_http");
  assert.equal(probe.issue, null);
  assert.ok(probe.detail.includes(`${baseUrl}/api`), `expected /api base in probe detail, got: ${probe.detail}`);

  const idleStatus = await adapter.getSessionStatus("ses_v2_live");
  assert.equal(idleStatus.busy, false);
  assert.equal(idleStatus.status, "idle");

  busyMode = true;
  const busyStatus = await adapter.getSessionStatus("ses_v2_live");
  assert.equal(busyStatus.busy, true);
  assert.equal(busyStatus.status, "busy");
  assert.ok(seenAuth.some((x) => x.path === "/api/session" && x.auth === expectedSvcAuth));
});

test("OpenCode SQLite v2 (session_v2/session_message/session_part) + mixed v1/v2 scanning, detail, models, and projects", async (t) => {
  const sqlite = getSqliteSync();
  assert.ok(sqlite?.DatabaseSync, "node:sqlite DatabaseSync must be available");

  const home = await makeTempDir(t);
  const ocDataDir = path.join(home, ".local", "share", "opencode");
  await mkdir(ocDataDir, { recursive: true });
  const repoDir = path.join(home, "v2-workspace");
  await mkdir(repoDir, { recursive: true });
  const dbPath = path.join(ocDataDir, "opencode.db");
  const now = Date.now();

  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, vcs TEXT, name TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, path TEXT, title TEXT,
      model TEXT, tokens_input INTEGER DEFAULT 0, tokens_cache_read INTEGER DEFAULT 0,
      time_created INTEGER, time_updated INTEGER, time_archived INTEGER
    );
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);

    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT,
      directory TEXT, path TEXT, title TEXT, version TEXT,
      model TEXT, tokens_input INTEGER DEFAULT 0, tokens_cache_read INTEGER DEFAULT 0,
      time_created INTEGER, time_updated INTEGER, time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
  `);

  db.prepare("INSERT INTO project VALUES ('proj_v2', ?, 'git', 'v2-workspace', ?, ?)").run(
    repoDir.replace(/\\/g, "/"),
    now - 10_000,
    now
  );

  // One legacy v1-only session to verify mixed v1+v2 support
  db.prepare(
    "INSERT INTO session VALUES ('ses_v1_legacy', 'proj_v2', NULL, ?, '', 'Legacy V1 Task', 'openai/gpt-5', 200, 50, ?, ?, NULL)"
  ).run(repoDir.replace(/\\/g, "/"), now - 9000, now - 8000);
  db.prepare("INSERT INTO message VALUES ('msg_v1_1', 'ses_v1_legacy', ?, ?, ?)").run(
    now - 8500,
    now - 8500,
    JSON.stringify({ role: "user", time: { created: now - 8500 } })
  );
  db.prepare("INSERT INTO part VALUES ('pt_v1_1', 'msg_v1_1', 'ses_v1_legacy', ?, ?, ?)").run(
    now - 8500,
    now - 8500,
    JSON.stringify({ type: "text", text: "Hello from v1" })
  );

  // V2 parent, subagent, and archived sessions (with huge cumulative tokens_input on session_v2)
  const v2ModelJson = JSON.stringify({ id: "gemini-4-neon", providerID: "google-ai-plan", variant: "high" });
  db.prepare(
    "INSERT INTO session_v2 VALUES ('ses_v2_main', 'proj_v2', NULL, 's1', ?, '', 'OpenCode V2 Main', '2.6.5', ?, 99000000, 1000000, ?, ?, NULL)"
  ).run(repoDir.replace(/\\/g, "/"), v2ModelJson, now - 5000, now - 100);
  db.prepare(
    "INSERT INTO session_v2 VALUES ('ses_v2_child', 'proj_v2', 'ses_v2_main', 's2', ?, '', 'OpenCode V2 Child', '2.6.5', ?, 500, 100, ?, ?, NULL)"
  ).run(repoDir.replace(/\\/g, "/"), v2ModelJson, now - 3000, now - 200);
  db.prepare(
    "INSERT INTO session_v2 VALUES ('ses_v2_archived', 'proj_v2', NULL, 's3', ?, '', 'Archived V2', '2.6.5', ?, 0, 0, ?, ?, 1)"
  ).run(repoDir.replace(/\\/g, "/"), v2ModelJson, now - 6000, now - 6000);

  // V2 messages: user text lives in data.text; system/idle/synthetic/compaction skipped from timeline; assistant parts in session_part
  db.prepare("INSERT INTO session_message VALUES ('m_sys', 'ses_v2_main', 'system', 1, ?, ?, ?)").run(
    now - 4900,
    now - 4900,
    JSON.stringify({ text: "internal system note", time: { created: now - 4900 } })
  );
  db.prepare("INSERT INTO session_message VALUES ('m_usr', 'ses_v2_main', 'user', 2, ?, ?, ?)").run(
    now - 4800,
    now - 4800,
    JSON.stringify({ text: "Fix the build error", time: { created: now - 4800 } })
  );
  db.prepare("INSERT INTO session_message VALUES ('m_ast', 'ses_v2_main', 'assistant', 3, ?, ?, ?)").run(
    now - 4700,
    now - 4500,
    JSON.stringify({
      model: { id: "gemini-4-neon", providerID: "google-ai-plan" },
      tokens: { input: 1200, output: 300, cache: { read: 800, write: 0 } },
      time: { created: now - 4700, completed: now - 4500 },
    })
  );
  db.prepare("INSERT INTO session_message VALUES ('m_idle', 'ses_v2_main', 'idle', 4, ?, ?, ?)").run(
    now - 4400,
    now - 4400,
    JSON.stringify({ outcome: "succeeded", time: { created: now - 4400 } })
  );

  // V2 session_part (no id column; uses ordinal, call_id, tool name in data.name, output in state.content[])
  db.prepare("INSERT INTO session_part VALUES ('m_ast', 'ses_v2_main', 1, 'reasoning', NULL, ?, ?, ?)").run(
    now - 4690,
    now - 4680,
    JSON.stringify({ type: "reasoning", text: "Checking build logs first." })
  );
  db.prepare("INSERT INTO session_part VALUES ('m_ast', 'ses_v2_main', 2, 'tool', 'call_v2_1', ?, ?, ?)").run(
    now - 4650,
    now - 4600,
    JSON.stringify({
      type: "tool",
      id: "call_v2_1",
      name: "bash",
      state: {
        status: "completed",
        input: { command: "npm test" },
        content: [{ type: "text", text: "All tests passed" }],
      },
    })
  );
  db.prepare("INSERT INTO session_part VALUES ('m_ast', 'ses_v2_main', 3, 'text', NULL, ?, ?, ?)").run(
    now - 4550,
    now - 4500,
    JSON.stringify({ type: "text", text: "Build error is now fixed." })
  );
  db.close();

  const sessions = scanOpenCodeSessions(home, "", { env: {} });
  assert.equal(sessions.length, 3, "must return v2 main, v2 child, and v1 legacy while excluding archived v2");
  const mainSess = sessions.find((s) => s.sessionId === "ses_v2_main");
  const childSess = sessions.find((s) => s.sessionId === "ses_v2_child");
  const legacySess = sessions.find((s) => s.sessionId === "ses_v1_legacy");
  assert.ok(mainSess && childSess && legacySess);
  assert.equal(mainSess.usage?.model, "gemini-4-neon");
  assert.equal(
    mainSess.usage?.contextTokens,
    2000,
    "v2 summary must use latest assistant turn context tokens rather than cumulative session_v2 sum"
  );
  assert.equal(childSess.isSubagent, true);
  assert.equal(childSess.parentSessionId, "opencode:ses_v2_main");

  const topIds = scanOpenCodeSessionIds(home, 20, { env: {} }).map((x) => x.sessionId);
  assert.deepEqual(topIds, ["ses_v2_main", "ses_v1_legacy"]);

  const detail = loadOpenCodeSessionDetail(home, "ses_v2_main", mainSess, { env: {} });
  assert.ok(detail, "loadOpenCodeSessionDetail must load v2 session");
  assert.equal(detail.parseWarnings || 0, 0);
  assert.equal(detail.usage?.model, "gemini-4-neon");
  assert.equal(detail.usage?.contextTokens, 2000);
  assert.ok(
    detail.timeline.some((it) => it.kind === "user" && it.text === "Fix the build error"),
    "must extract v2 user text from session_message.data.text"
  );
  assert.ok(
    detail.timeline.some((it) => it.kind === "assistant" && it.text === "Build error is now fixed."),
    "must extract v2 assistant text from session_part"
  );
  assert.ok(
    !detail.timeline.some((it) => String(it.text || "").includes("internal system note")),
    "must ignore internal system/idle messages in timeline"
  );
  const processGroup = detail.timeline.find((it) => it.kind === "process_group");
  assert.ok(processGroup, "must fold reasoning + v2 tool part into process_group");
  const steps = processGroup.steps || [];
  assert.ok(steps.some((st) => st.stepKind === "thinking" && st.text.includes("Checking build logs")));
  assert.ok(
    steps.some(
      (st) =>
        st.stepKind === "tool" &&
        st.name === "bash" &&
        String(st.outputPreview || st.output || "").includes("All tests passed")
    ),
    "must extract v2 tool name and output from state.content array"
  );

  const ctx = findOpenCodeSessionContext(home, "ses_v2_main", { env: {} });
  assert.equal(ctx?.found, true);
  assert.equal(ctx?.kind, "sqlite");
  assert.ok(ctx?.cwd && path.resolve(ctx.cwd) === path.resolve(repoDir));

  await t.test("opening a read-only session refreshes its transport without changing the transcript", async (t) => {
    let refreshes = 0;
    let cached = { engine: "opencode", desktopInstalled: true, available: false, supportsPush: false };
    const provider = {
      async refreshProbe(opts) {
        assert.equal(opts.discoveredOnly, true);
        refreshes++;
      },
      probe: () => ({ ...cached, available: true, supportsPush: true, transport: "opencode_http" }),
    };
    const controller = createSessionController({
      homeDir: home, dbPath: path.join(home, "ui.sqlite"), env: {},
      enableTurnIndexer: false, enableBackgroundSync: false,
      config: { state: { allowAgents: true, allowedRoots: [repoDir], cwd: repoDir } },
      agentHub: {
        providers: new Map([["opencode", provider]]),
        probeEngines({ force } = {}) {
          if (force) cached = provider.probe();
          return [cached];
        },
        store: { listTasks: () => [], listRegistered: () => [] },
      },
    });
    t.after(() => controller.close());
    controller.listSessions({ force: true });
    const id = "opencode:ses_v2_main";
    const first = controller.getSessionDetail(id).session;
    assert.equal(first.canReply, false);
    const opts = { version: first.version };
    controller.getSessionDetail(id, opts);
    await new Promise((resolve) => setImmediate(resolve));
    const next = controller.getSessionDetail(id, opts);
    assert.equal(refreshes, 1);
    assert.equal(next.unchanged, false);
    assert.equal(next.session.canReply, true);
    assert.equal(next.session.transport, "opencode_http");
    assert.equal(next.session.id, first.id);
  });

  // Verify model catalog and project discovery also read v2 tables
  const catalog = getEngineModelCatalogSync({ homeDir: home, env: {} });
  const ocModels = catalog?.opencode?.models || [];
  assert.ok(
    ocModels.some((m) => m.id === "google-ai-plan/gemini-4-neon"),
    "model catalog must discover recent models from session_v2/session_message"
  );

  const projList = discoverAgentProjects({ homeDir: home, env: {} });
  const projects = Array.isArray(projList) ? projList : projList?.projects || [];
  assert.ok(
    projects.some((p) => path.resolve(p.path || p.cwd || "") === path.resolve(repoDir)),
    "project discovery must discover workspaces from session_v2"
  );
});
