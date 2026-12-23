import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createOpenCodeAdapter } from "../../src/agents/providers/opencode.js";
import { createCodexAdapter } from "../../src/agents/providers/codex.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";

async function start(t) {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "workrooms-"));
  const key = randomUUID();
  const config = createRuntimeConfig({
    cwd: homeDir, env: {
      HOME: homeDir, USERPROFILE: homeDir, LOCALMCP_RUNTIME_DIR: homeDir,
      LOCAL_CONTROL_ROOTS: homeDir, ALLOW_AGENTS: "1", SECRET_KEY: key,
      LOCALMCP_INSTANCE_ID: randomUUID(), CONNECTION_MODE: "tunnel",
    },
  });
  const sessions = [
    { engine: "codex", sessionId: randomUUID(), title: "任务审查" },
    { engine: "opencode", sessionId: "ses_existing_test", title: "插件开发" },
    { engine: "opencode", sessionId: "ses_another_test", title: "另一个项目" },
  ].map((s) => ({ ...s, id: s.engine + ":" + s.sessionId, cwd: homeDir }));
  const calls = [];
  const agentHub = {
    homeDir, probeEngines: () => [], providers: new Map(),
    store: { baseDir: homeDir, listRegistered: () => [], listTasks: () => [], onTaskUpdate: () => () => {} },
    async dispatchTask(args, options) {
      calls.push({ ...args, ...options });
      return { task: {
        taskId: randomUUID(), engine: args.engine, sessionId: args.target.split(":")[1],
        status: "completed", result: { summary: "群内收到了 @codex" },
      } };
    },
  };
  const router = createUiRouter({
    config, auth: createAuthService({ config }), agentHub, homeDir,
    dbPath: path.join(homeDir, "ui.sqlite"), botDataDir: path.join(homeDir, "bots"),
    audit: createAuditLogger({ auditDir: config.state.auditDir }), enableLocalWorkrooms: true,
  });
  // Exercise the real session picker against a cached index without contacting a host.
  router.sessionCtl.uiDb.upsertSessions([
    ...sessions,
    { ...sessions[1], id: "opencode:child", sessionId: "child", isSubagent: true, parentSessionId: sessions[1].id },
    { ...sessions[1], id: "other:unrelated", sessionId: "unrelated", engine: "other" },
  ].map((s) => ({ ...s, sourcePath: path.join(homeDir, "fixture-" + s.sessionId),
    updatedAt: new Date().toISOString(), mtimeMs: Date.now(), status: "ready" })));
  const indexed = router.sessionCtl.listWorkroomSessions();
  assert.deepEqual(indexed.map((s) => s.id).sort(), sessions.map((s) => s.id).sort());
  // Keep a stable, mutable snapshot after the background scanner starts.
  router.sessionCtl.listWorkroomSessions = () => sessions;
  const server = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url, "http://localhost")).catch(() => res.writeHead(500).end());
  });
  server.on("upgrade", router.handleUpgrade);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  t.after(() => {
    router.close();
    server.closeAllConnections();
    server.close();
    rmSync(homeDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const send = (route = "", body, headers = {}) => fetch(base + "/api/ui/rooms" + route, {
    method: body ? "POST" : "GET", headers: { "x-secret-key": key, "content-type": "application/json", ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { base, key, calls, send, sessions, config, router };
}

test("workrooms only bind existing local sessions, deduplicate sends and avoid automatic relays", async (t) => {
  const { send, sessions, calls, config, base } = await start(t);
  const members = sessions.slice(0, 2).map((s) => ({ sessionKey: s.id }));
  const group = { title: "研发小组", members };
  assert.equal((await send("", undefined, { "x-forwarded-for": "192.0.2.1" })).status, 404);
  assert.equal((await fetch(base + "/api/ui/rooms")).status, 401);
  for (const invalid of [{ engine: "codex" }, { sessionKey: "opencode:unknown" },
    { ...members[1], deviceId: "peer" }, { ...members[1], cwd: "another" }, members[0]]) {
    assert.equal((await send("", { ...group, members: [members[0], invalid] })).status, 400);
  }
  assert.equal((await (await send()).json()).rooms.length, 0);
  const created = await (await send("", group)).json();
  assert.ok(created.ok, created.error);
  assert.equal(created.room.mode, "open_mention");
  const prefix = "/" + created.room.id;
  assert.equal((await send(prefix + "/members", { mode: "template", templateId: "unused" })).status, 400);
  assert.equal((await send(prefix + "/triggers", { type: "schedule" })).status, 404);
  assert.equal((await send(prefix + "/webhooks/unknown", { text: "no" })).status, 404);
  await send(prefix + "/messages", { content: "保存一条普通留言" });
  assert.equal(calls.length, 0);
  const post = { content: "@opencode 复核", clientMsgId: "one" };
  const [a, b] = await Promise.all([send(prefix + "/messages", post), send(prefix + "/messages", post)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].new_session, false);
  assert.equal(calls[0].target, sessions[1].id);
  assert.equal(calls[0].originalSessionKey, sessions[1].id);
  assert.doesNotMatch(calls[0].prompt, /FULL CAPABILITY|room_post/);
  const result = await (await send(prefix)).json();
  assert.equal(result.messages.filter((m) => m.content === "群内收到了 @codex").length, 1);
  assert.equal((await send(prefix + "/members", members[0])).status, 400);
  assert.equal((await send(prefix + "/members", { sessionKey: sessions[2].id })).status, 201);
  const lead = await (await send(prefix + "/messages", { content: "@codex 请验收" })).json();
  assert.equal(lead.dispatches[0].ok, true);
  assert.equal(calls[1].target, sessions[0].id);
  sessions[1].cwd += "-changed";
  const changed = await (await send(prefix + "/messages", { content: "@opencode 再次检查" })).json();
  assert.equal(changed.dispatches[0].ok, false);
  assert.equal(calls.length, 2);
  config.state.allowAgents = false;
  assert.equal((await send(prefix)).status, 404);
});

test("workroom providers fail closed instead of launching a CLI, creating a thread or typing into windows", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "workrooms-native-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let calls = 0;
  const opts = { homeDir: home, env: {}, findBin: () => "", spawnCli: () => { calls++; }, spawnServer: () => { calls++; } };
  const codex = createCodexAdapter(opts);
  const oc = createOpenCodeAdapter({ ...opts, probeServer: async () => "" });
  t.after(() => codex.close());
  t.after(() => oc.close());
  const req = { originalSessionOnly: true, message: "hello", cwd: home };
  await assert.rejects(oc.pushMessage({ ...req, targetId: "ses_existing" }), /offline/);
  await assert.rejects(codex.pushMessage({ ...req, targetId: randomUUID() }), /unavailable/);
  assert.equal(calls, 0);
});

test("the hub preserves the full original key and refuses a stale or busy binding", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "workroom-hub-"));
  const calls = [];
  let busy = false;
  const provider = {
    name: "opencode",
    probe: () => ({ engine: "opencode", transport: "opencode_http", available: true, supportsPush: true }),
    getSessionStatus: async () => ({ busy, status: busy ? "busy" : "idle" }),
    pushMessage: async (params) => {
      calls.push(params);
      return { sessionId: params.targetId, transport: "opencode_http", status: "completed", delivered: true };
    },
  };
  const hub = createAgentHub({
    baseDir: path.join(home, "hub"), defaultCwd: home, homeDir: home, env: {},
    getAllowedRoots: () => [home], resolveAllowedCwd: async () => home,
    providers: new Map([["opencode", provider]]),
  });
  t.after(async () => {
    await hub.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const target = "opencode:ses_abcdefghijklmnopqrstuvwxyz";
  const args = { target, engine: "opencode", prompt: "review", cwd: home };
  await assert.rejects(hub.dispatchTask(args, { originalSessionKey: target + "x" }), /no longer available/);
  busy = true;
  await assert.rejects(hub.dispatchTask(args, { originalSessionKey: target }), /busy/);
  busy = false;
  const result = await hub.dispatchTask(args, { originalSessionKey: target });
  assert.equal(result.task.sessionId, target.split(":")[1]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].originalSessionOnly, true);
  assert.equal(calls[0].profile, "rpc");
});

test("workroom picker, mention and reply in the shared workbench", { timeout: 60000 }, async (t) => {
  const { base, key, calls, sessions } = await start(t);
  const login = await fetch(base + "/api/ui/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }),
  });
  assert.equal(login.status, 200);
  const [name, value] = login.headers.get("set-cookie").split(";")[0].split("=");
  let browser;
  try { browser = await chromium.launch({ headless: true }); }
  catch (err) { return skipOrFailPlaywright(t, err.message); }
  t.after(() => browser.close());
  const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name, value, url: base }]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(base + "/remote/chat?lang=zh", { waitUntil: "domcontentloaded" });
  await page.locator('[data-scope="groups"]').click();
  await page.locator('[data-action="room-open-create-modal"]').first().click();
  await page.locator('#workroom-form input[name="title"]').fill("研发小组");
  await page.locator('[name="sessionKey"]').nth(0).check();
  await page.locator("#workroom-filter").fill("插件开发");
  assert.equal(await page.locator('[data-workroom-option]:visible').count(), 1);
  await page.locator('[data-workroom-option]:visible input').check();
  assert.match(await page.locator("#workroom-count").textContent(), /2/);
  await page.locator('#workroom-form button[type="submit"]').click();
  await page.locator("#room-composer-input").fill("@opencode 复核");
  await page.locator('#room-composer-form button[type="submit"]').click();
  await page.getByText("群内收到了", { exact: false }).last().waitFor();
  assert.match(await page.locator("#room-composer-input").getAttribute("placeholder"), /原会话|original session/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, sessions[1].id);
  for (const [width, height] of [[1440,900],[1180,820],[1024,768],[768,1024],[375,812],[812,375],[2560,1080]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(130);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, String(width));
  }
  assert.deepEqual(errors, []);
});
