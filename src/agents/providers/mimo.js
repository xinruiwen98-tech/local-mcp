import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectMiMoAuth,
} from "../availability.js";
import {
  buildMiMoLocationEnv,
  discoverMiMoLocations,
} from "../embedded-runtimes.js";
import { resolveEngineDispatchDefaults } from "../model-catalog.js";
import { resolveMiMoPermissionMode } from "../permission-modes.js";
import { findMiMoSessionContext } from "../../ui/sessions/mimo.js";
import { sanitizeSensitiveText } from "../store.js";
import {
  PLATFORM,
  createBinResolver,
  guardMacAppQuarantine,
  resolveCwdPath,
} from "./bin-resolve.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  spawnAsyncCli,
} from "./cli-runner.js";
import { discoverLoopbackUrlsForProcess, parseOpenCodeLine } from "./opencode.js";
import { buildOpenCodeAuthHeaders, createOpenCodeRpcRuntime, openCodeDirectoryHeaders } from "./opencode-rpc.js";

const MIMO_PASSWORD_ENV_KEYS = ["MIMOCODE_SERVER_PASSWORD", "MIMO_SERVER_PASSWORD", "OPENCODE_SERVER_PASSWORD"];
const MIMO_USERNAME_ENV_KEYS = ["MIMOCODE_SERVER_USERNAME", "MIMO_SERVER_USERNAME", "OPENCODE_SERVER_USERNAME"];

/**
 * Parse a single JSONL event line from `mimo run --format json` (OpenCode-compatible JSON events).
 */
export function parseMiMoLine(line, state) {
  parseOpenCodeLine(line, state);
  const trimmed = String(line || "").trim();
  if (!trimmed.startsWith("{")) return;
  try {
    const obj = JSON.parse(trimmed);
    if (obj?.type === "error" || obj?.error) {
      const msg =
        obj?.error?.data?.message ||
        obj?.error?.message ||
        (typeof obj?.error === "string" ? obj.error : "") ||
        obj?.message ||
        "";
      if (typeof msg === "string" && msg.trim()) {
        state.abortError = sanitizeSensitiveText(msg).trim();
      }
    }
  } catch {
    // Non-JSON line already ignored by parseOpenCodeLine.
  }
}

/**
 * Create the Xiaomi MiMo Code provider adapter reusing OpenCode CLI/HTTP primitives (no CUA fallback).
 */
export function createMiMoAdapter({
  findBin: findBinOverride,
  fetchImpl: fetchOverride,
  spawnCli: spawnCliOverride,
  serverUrls: serverUrlsOverride,
  probeServer: probeServerOverride,
  manageServer: manageServerOption,
  sse: sseOption,
  spawnServer,
  onApprovalRequired,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
} = {}) {
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveMiMoBin = createBinResolver({
    findBinOverride,
    names: ["mimo"],
    engine: "mimo",
    extraCandidates: () => [
      String(effectiveEnv.MIMOCODE_BIN_PATH || "").trim(),
      path.join(effectiveHome, ".mimocode", "bin", PLATFORM === "win32" ? "mimo.exe" : "mimo"),
      path.join(effectiveHome, ".local", "bin", PLATFORM === "win32" ? "mimo.exe" : "mimo"),
    ].filter(Boolean),
    env: effectiveEnv,
    home: effectiveHome,
  });
  const runFetch = typeof fetchOverride === "function" ? fetchOverride : fetch;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const hasMockTransport = Boolean(
    typeof probeServerOverride === "function" ||
      typeof fetchOverride === "function" ||
      typeof spawnCliOverride === "function"
  );
  const authHeaders = (envMap = effectiveEnv) =>
    buildOpenCodeAuthHeaders(envMap, {
      passwordEnvKeys: MIMO_PASSWORD_ENV_KEYS,
      usernameEnvKeys: MIMO_USERNAME_ENV_KEYS,
      defaultUsername: "mimo",
    });

  const rpcRuntime = createOpenCodeRpcRuntime({
    env: effectiveEnv,
    homeDir: effectiveHome,
    fetchImpl: runFetch,
    spawnServer,
    onApprovalRequired,
    engine: "mimo",
    label: "MiMo",
    transport: "mimo_http",
    directoryHeader: "x-opencode-directory",
    passwordEnvKeys: MIMO_PASSWORD_ENV_KEYS,
    usernameEnvKeys: MIMO_USERNAME_ENV_KEYS,
    defaultUsername: "mimo",
    serverServeArgs: ["serve", "--port", "0"],
  });

  const shouldUseRpcStream = ({ activeUrl = "", profile = "" } = {}) => {
    if (profile === "rpc" || sseOption === true || manageServerOption === true || typeof spawnServer === "function") {
      return true;
    }
    if (hasMockTransport || typeof findBinOverride === "function" || manageServerOption === false) return false;
    return Boolean(activeUrl);
  };

  const candidateUrls = async () => {
    if (Array.isArray(serverUrlsOverride)) return serverUrlsOverride.filter(Boolean);
    const envUrl = String(effectiveEnv.MIMOCODE_SERVER_URL || effectiveEnv.MIMO_SERVER_URL || "").trim();
    const list = [];
    if (envUrl) list.push(envUrl.replace(/\/+$/, ""));
    if (!hasMockTransport && typeof findBinOverride !== "function") {
      list.push(
        ...await discoverLoopbackUrlsForProcess({
          cacheKey: "mimo",
          winImageNames: ["mimo.exe"],
          lsofPattern: /\bmimo\b/i,
        })
      );
    }
    return Array.from(new Set(list));
  };

  let cachedServerUrl = "";
  let cachedServerAt = 0;

  const probeServerUrl = async ({ force = false } = {}) => {
    if (typeof probeServerOverride === "function") {
      const url = await probeServerOverride();
      cachedServerUrl = url ? String(url).replace(/\/+$/, "") : "";
      cachedServerAt = Date.now();
      return cachedServerUrl;
    }
    const now = Date.now();
    if (!force && now - cachedServerAt < 5000) return cachedServerUrl;
    const headers = authHeaders(effectiveEnv);
    for (const base of await candidateUrls()) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 700);
      try {
        const res = await runFetch(`${base}/session`, {
          method: "GET",
          signal: controller.signal,
          headers: { accept: "application/json", ...headers },
        });
        if (res.ok) {
          cachedServerUrl = base;
          cachedServerAt = Date.now();
          return cachedServerUrl;
        }
      } catch {
        // Not listening or unreachable.
      } finally {
        clearTimeout(timer);
      }
    }
    cachedServerUrl = "";
    cachedServerAt = Date.now();
    return "";
  };

  const baseInspector = createCliProcessInspector("MiMo process");
  const baseCanceller = createCliProcessCanceller({ remoteStopFromPid: false });

  const buildCliArgs = ({ prompt, title = "", model = "", mode = "", sessionId = "" }) => {
    const args = ["run"];
    if (sessionId) args.push("--session", sessionId);
    args.push("--format", "json");
    if (title && !sessionId) args.push("--title", String(title).slice(0, 120));
    if (model) args.push("-m", model);
    if (mode === "plan") args.push("--agent", "plan");
    if (mode === "auto") args.push("--dangerously-skip-permissions");
    args.push(prompt);
    return args;
  };

  return {
    name: "mimo",
    supportsPush: true,
    usesCustomSpawnCli: true,
    setApprovalHandler(fn) {
      rpcRuntime.setApprovalHandler(fn);
    },
    async respondToPermission(opts) {
      return await rpcRuntime.respondToPermission(opts);
    },
    async refreshProbe() {
      await probeServerUrl({ force: true });
    },
    probe() {
      const binRes = resolveMiMoBin();
      const bin = binRes.path;
      const locations =
        typeof findBinOverride === "function"
          ? []
          : discoverMiMoLocations({ platform: PLATFORM, home: effectiveHome, env: effectiveEnv });
      const defaultDataDir = path.join(effectiveHome, ".local", "share", "mimocode");
      const dataDirs = Array.from(
        new Set(
          locations
            .filter((l) => l.hasDataDir || l.hasDb || l.hasLegacyStorage)
            .map((l) => l.mimoDataDir)
            .filter(Boolean)
        )
      );
      if (dataDirs.length === 0 && existsSync(defaultDataDir)) {
        dataDirs.push(defaultDataDir);
      }

      const envUrl = String(effectiveEnv.MIMOCODE_SERVER_URL || effectiveEnv.MIMO_SERVER_URL || "")
        .trim()
        .replace(/\/+$/, "");
      const managedUrl = rpcRuntime.getManagedUrl();
      const activeUrl = managedUrl || cachedServerUrl || (cachedServerAt === 0 ? envUrl : "");
      const mimoAuth = inspectMiMoAuth({ home: effectiveHome, env: effectiveEnv, platform: PLATFORM });
      // MiMo Code includes zero-config MiMo Auto channel when installed; CLI is ready whenever binary is present.
      const cliReady = Boolean(bin);
      const sseSupported = Boolean(
        sseOption === true ||
          manageServerOption === true ||
          typeof spawnServer === "function" ||
          (!hasMockTransport && activeUrl)
      );
      const transport = activeUrl ? "mimo_http" : bin ? "mimo_cli" : "none";
      const available = Boolean(activeUrl || cliReady);
      const detail = activeUrl
        ? `MiMo server active at ${activeUrl}`
        : bin
        ? `MiMo CLI ready (${path.basename(bin)})`
        : "MiMo CLI not installed";

      const baseProbe = {
        engine: "mimo",
        available,
        installed: Boolean(bin || activeUrl),
        running: Boolean(activeUrl),
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled: false,
        desktopRunning: false,
        supportsPush: available,
        foregroundPush: false,
        queueSupported: Boolean(activeUrl && sseSupported),
        sseSupported,
        bundledBin: Boolean(bin),
        ...(dataDirs.length > 0 ? { dataDirs } : {}),
        windowDetected: false,
        transport,
        foregroundHint: activeUrl
          ? `Live HTTP push via MiMo serve (${activeUrl})`
          : bin
          ? "CLI injection via mimo run --format json (--session for resume)"
          : "Install MiMo Code CLI (mimo)",
        executable: bin || activeUrl || "",
        dataDir: dataDirs[0] || (existsSync(defaultDataDir) ? defaultDataDir : ""),
        detail,
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        platform: PLATFORM,
        mimoAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    resolveSessionContext(sessionId) {
      return findMiMoSessionContext(effectiveHome, sessionId, { env: effectiveEnv, platform: PLATFORM });
    },
    resolveSessionCwd(sessionId) {
      return findMiMoSessionContext(effectiveHome, sessionId, { env: effectiveEnv, platform: PLATFORM })?.cwd || "";
    },
    async dispatch({
      prompt,
      cwd,
      model = "",
      effort = "",
      mode = "",
      title = "",
      profile = "",
      taskId,
      store,
      bin: binOverride = "",
      env: callEnvOverride = null,
    }) {
      const targetCwd = resolveCwdPath(cwd);
      const binRes = resolveMiMoBin();
      const targetBin = binOverride || binRes.path;
      const hostEnvOverrides = callEnvOverride ? { ...callEnvOverride } : {};
      const hasEnvOverrides = Object.keys(hostEnvOverrides).length > 0;
      const effectiveRunEnv = hasEnvOverrides ? { ...effectiveEnv, ...hostEnvOverrides } : effectiveEnv;
      const cleanPermMode = resolveMiMoPermissionMode(mode);
      const { model: effectiveModel } = resolveEngineDispatchDefaults("mimo", {
        model,
        effort,
        homeDir: effectiveHome,
        env: effectiveRunEnv,
        allowNativeFallback: true,
      });

      const wantsManagedServer = Boolean(
        manageServerOption === true || profile === "rpc" || sseOption === true || typeof spawnServer === "function"
      );
      let activeUrl =
        rpcRuntime.getManagedUrl(hasEnvOverrides ? hostEnvOverrides : null) ||
        (hasEnvOverrides ? "" : await probeServerUrl());

      if (!activeUrl && targetBin && wantsManagedServer) {
        try {
          activeUrl = await rpcRuntime.ensureServer({
            bin: targetBin,
            cwd: targetCwd || effectiveHome,
            env: hasEnvOverrides ? hostEnvOverrides : null,
          });
          if (!hasEnvOverrides) {
            cachedServerUrl = activeUrl;
            cachedServerAt = Date.now();
          }
        } catch {
          activeUrl = "";
        }
      }

      if (activeUrl && shouldUseRpcStream({ activeUrl, profile })) {
        try {
          return await rpcRuntime.dispatchPrompt({
            baseUrl: activeUrl,
            prompt,
            title,
            cwd: targetCwd,
            model: effectiveModel,
            mode: cleanPermMode,
            taskId,
            store,
            bin: targetBin,
          });
        } catch (err) {
          if (manageServerOption === true || sseOption === true || profile === "rpc") {
            throw err;
          }
        }
      }

      if (activeUrl) {
        try {
          const dirQuery = targetCwd ? `?directory=${encodeURIComponent(targetCwd)}` : "";
          const headers = {
            "content-type": "application/json",
            accept: "application/json",
            ...authHeaders(effectiveRunEnv),
            ...openCodeDirectoryHeaders(targetCwd),
          };
          const createRes = await runFetch(`${activeUrl}/session${dirQuery}`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              ...(title ? { title } : {}),
              ...(targetCwd ? { directory: targetCwd } : {}),
            }),
          });
          if (createRes.ok) {
            const created = await createRes.json().catch(() => ({}));
            const sessionId = String(created?.id || created?.sessionID || "").trim();
            if (sessionId) {
              const ocModelObj =
                effectiveModel && effectiveModel.includes("/")
                  ? { providerID: effectiveModel.split("/")[0], modelID: effectiveModel.split("/").slice(1).join("/") }
                  : undefined;
              const msgRes = await runFetch(`${activeUrl}/session/${encodeURIComponent(sessionId)}/message${dirQuery}`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                  parts: [{ type: "text", text: prompt }],
                  ...(ocModelObj ? { model: ocModelObj } : {}),
                  ...(cleanPermMode === "plan" ? { agent: "plan" } : {}),
                }),
              });
              if (msgRes.ok) {
                return {
                  sessionId,
                  status: "working",
                  statusMessage: `MiMo HTTP session started (${sessionId.slice(0, 8)})`,
                  remoteStopSupported: false,
                  transport: "mimo_http",
                  foregroundVisible: false,
                };
              }
            }
          }
        } catch {
          // Fall back to `mimo run --format json` CLI.
        }
      }

      if (!targetBin) {
        throw new Error("MiMo CLI is not installed and no active MiMo server was found.");
      }
      await guardMacAppQuarantine({ engine: "mimo", bin: targetBin, checkQuarantine, allowCuaFallback: false });
      const args = buildCliArgs({ prompt, title, model: effectiveModel, mode: cleanPermMode });
      const child = runSpawnCli({
        bin: targetBin,
        args,
        cwd: targetCwd || effectiveHome,
        ...(hasEnvOverrides ? { env: effectiveRunEnv } : {}),
        taskId,
        store,
        parseLine: parseMiMoLine,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "MiMo CLI task started",
        remoteStopSupported: true,
        transport: "mimo_cli",
        foregroundVisible: false,
      };
    },
    async getSessionStatus(sessionId, { cwd = "" } = {}) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid) return { status: "idle", busy: false, waiting: false };
      const sessCtx = findMiMoSessionContext(effectiveHome, cleanSid, { env: effectiveEnv, platform: PLATFORM });
      const effectiveCwd = resolveCwdPath(cwd) || resolveCwdPath(sessCtx?.cwd || "");
      const baseUrl = rpcRuntime.getManagedUrl() || (await probeServerUrl());
      return await rpcRuntime.getSessionStatus(cleanSid, { baseUrl, cwd: effectiveCwd });
    },
    async steer({
      targetId,
      message,
      cwd,
      model = "",
      mode = "",
      profile = "",
      taskId,
      store,
      bin: binOverride = "",
      env: callEnvOverride = null,
    } = {}) {
      const cleanSid = String(targetId || "").trim();
      const targetCwd = resolveCwdPath(cwd);
      const cleanPermMode = resolveMiMoPermissionMode(mode);
      const sessCtx =
        !callEnvOverride && cleanSid
          ? findMiMoSessionContext(effectiveHome, cleanSid, { env: effectiveEnv, platform: PLATFORM })
          : null;
      const effectiveCwd = targetCwd || resolveCwdPath(sessCtx?.cwd || "");
      const hostEnvOverrides = callEnvOverride
        ? { ...callEnvOverride }
        : sessCtx?.env && Object.keys(sessCtx.env).length > 0
          ? { ...sessCtx.env }
          : {};
      const hasEnvOverrides = Object.keys(hostEnvOverrides).length > 0;
      const effectiveRunEnv = hasEnvOverrides ? { ...effectiveEnv, ...hostEnvOverrides } : effectiveEnv;
      const activeUrl =
        rpcRuntime.getManagedUrl(hasEnvOverrides ? hostEnvOverrides : null) ||
        (hasEnvOverrides ? "" : await probeServerUrl());

      if (activeUrl && cleanSid) {
        if (shouldUseRpcStream({ activeUrl, profile }) || rpcRuntime.hasActiveSession(cleanSid)) {
          return await rpcRuntime.dispatchPrompt({
            baseUrl: activeUrl,
            sessionId: cleanSid,
            prompt: message,
            cwd: effectiveCwd,
            model,
            mode: cleanPermMode,
            deliveryMode: "steer",
            taskId,
            store,
            bin: binOverride || sessCtx?.bin || "",
          });
        }
        const dirQuery = effectiveCwd ? `?directory=${encodeURIComponent(effectiveCwd)}` : "";
        const headers = {
          "content-type": "application/json",
          accept: "application/json",
          ...authHeaders(effectiveRunEnv),
          ...openCodeDirectoryHeaders(effectiveCwd),
        };
        const ocModelObj =
          model && model.includes("/")
            ? { providerID: model.split("/")[0], modelID: model.split("/").slice(1).join("/") }
            : undefined;
        const body = JSON.stringify({
          parts: [{ type: "text", text: message }],
          ...(ocModelObj ? { model: ocModelObj } : {}),
          ...(cleanPermMode === "plan" ? { agent: "plan" } : {}),
        });
        let res = await runFetch(`${activeUrl}/session/${encodeURIComponent(cleanSid)}/prompt_async${dirQuery}`, {
          method: "POST",
          headers,
          body,
        });
        if (res.status === 404 || res.status === 405) {
          res = await runFetch(`${activeUrl}/session/${encodeURIComponent(cleanSid)}/message${dirQuery}`, {
            method: "POST",
            headers,
            body,
          });
        }
        if (res.ok) {
          const text = sanitizeSensitiveText(await res.text().catch(() => "")).slice(0, 400);
          return {
            delivered: true,
            steered: true,
            steerStrategy: "mimo_prompt_async",
            sessionId: cleanSid,
            transport: "mimo_http",
            foregroundVisible: false,
            remoteStopSupported: true,
            output: text || `Steered MiMo session ${cleanSid}`,
          };
        }
      }
      return { supported: false, reason: "no_live_mimo_http_server" };
    },
    async pushMessage({
      targetId,
      message,
      cwd,
      model = "",
      mode = "",
      profile = "",
      deliveryMode = "auto",
      taskId,
      store,
      bin: binOverride = "",
      env: callEnvOverride = null,
    }) {
      const targetCwd = resolveCwdPath(cwd);
      const cleanPermMode = resolveMiMoPermissionMode(mode);
      const sessCtx =
        !callEnvOverride && targetId
          ? findMiMoSessionContext(effectiveHome, targetId, { env: effectiveEnv, platform: PLATFORM })
          : null;
      const effectiveCwd = targetCwd || resolveCwdPath(sessCtx?.cwd || "");
      const binRes = resolveMiMoBin();
      const targetBin = binOverride || sessCtx?.bin || binRes.path;
      const hostEnvOverrides = callEnvOverride
        ? { ...callEnvOverride }
        : sessCtx?.env && Object.keys(sessCtx.env).length > 0
          ? { ...sessCtx.env }
          : sessCtx?.location
            ? buildMiMoLocationEnv(sessCtx.location, effectiveEnv)
            : {};
      const hasEnvOverrides = Object.keys(hostEnvOverrides).length > 0;
      const effectiveRunEnv = hasEnvOverrides ? { ...effectiveEnv, ...hostEnvOverrides } : effectiveEnv;

      const wantsManagedServer = Boolean(
        manageServerOption === true || profile === "rpc" || sseOption === true || typeof spawnServer === "function"
      );
      let activeUrl =
        rpcRuntime.getManagedUrl(hasEnvOverrides ? hostEnvOverrides : null) ||
        (hasEnvOverrides ? "" : await probeServerUrl());

      if (!activeUrl && targetBin && targetId && wantsManagedServer) {
        try {
          activeUrl = await rpcRuntime.ensureServer({
            bin: targetBin,
            cwd: effectiveCwd || effectiveHome,
            env: hasEnvOverrides ? hostEnvOverrides : null,
          });
          if (!hasEnvOverrides) {
            cachedServerUrl = activeUrl;
            cachedServerAt = Date.now();
          }
        } catch {
          activeUrl = "";
        }
      }

      if (activeUrl && targetId && shouldUseRpcStream({ activeUrl, profile })) {
        try {
          return await rpcRuntime.dispatchPrompt({
            baseUrl: activeUrl,
            sessionId: targetId,
            prompt: message,
            cwd: effectiveCwd,
            model,
            mode: cleanPermMode,
            deliveryMode,
            taskId,
            store,
            bin: targetBin,
          });
        } catch (err) {
          if (manageServerOption === true || sseOption === true || profile === "rpc") {
            throw err;
          }
        }
      }

      if (activeUrl && targetId) {
        try {
          const dirQuery = effectiveCwd ? `?directory=${encodeURIComponent(effectiveCwd)}` : "";
          const headers = {
            "content-type": "application/json",
            accept: "application/json",
            ...authHeaders(effectiveRunEnv),
            ...openCodeDirectoryHeaders(effectiveCwd),
          };
          const ocModelObj =
            model && model.includes("/")
              ? { providerID: model.split("/")[0], modelID: model.split("/").slice(1).join("/") }
              : undefined;
          const res = await runFetch(`${activeUrl}/session/${encodeURIComponent(targetId)}/message${dirQuery}`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              parts: [{ type: "text", text: message }],
              ...(ocModelObj ? { model: ocModelObj } : {}),
              ...(cleanPermMode === "plan" ? { agent: "plan" } : {}),
            }),
          });
          if (res.ok) {
            const text = sanitizeSensitiveText(await res.text().catch(() => "")).slice(0, 400);
            if (taskId && store) {
              store.updateTask(taskId, {
                status: "working",
                statusMessage: "Delivered to active MiMo server session",
                remoteStopSupported: false,
              });
            }
            return {
              delivered: true,
              transport: "mimo_http",
              foregroundVisible: false,
              remoteStopSupported: false,
              output: text || `Delivered to MiMo session ${targetId}`,
            };
          }
        } catch {
          // Fall back to `mimo run --session <id> --format json`.
        }
      }

      if (!targetBin) {
        throw new Error("MiMo CLI is not installed and no active MiMo server was found.");
      }
      if (!targetId) {
        throw new Error("MiMo session id is required for follow-up CLI delivery.");
      }
      await guardMacAppQuarantine({ engine: "mimo", bin: targetBin, checkQuarantine, allowCuaFallback: false });
      const args = buildCliArgs({ prompt: message, model, mode: cleanPermMode, sessionId: targetId });
      const child = runSpawnCli({
        bin: targetBin,
        args,
        cwd: effectiveCwd || effectiveHome,
        ...(hasEnvOverrides ? { env: effectiveRunEnv } : {}),
        taskId,
        store,
        parseLine: parseMiMoLine,
      });
      return {
        delivered: true,
        transport: "mimo_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    async inspect(task) {
      if (task?.transport === "mimo_http" && task?.remoteStopSupported) {
        const baseUrl = rpcRuntime.getManagedUrl() || (await probeServerUrl());
        return await rpcRuntime.reconcileTask(task, { baseUrl });
      }
      return await baseInspector(task);
    },
    async cancel(task, reason) {
      if (
        task?.transport === "mimo_http" ||
        rpcRuntime.hasActiveSession(task?.sessionId) ||
        (!task?.pid && task?.sessionId)
      ) {
        const baseUrl = rpcRuntime.getManagedUrl() || (await probeServerUrl());
        if (baseUrl || rpcRuntime.hasActiveSession(task?.sessionId)) {
          return await rpcRuntime.abortTurn({ ...task, baseUrl }, reason);
        }
      }
      return await baseCanceller(task, reason);
    },
    async close() {
      await rpcRuntime.close();
    },
  };
}
