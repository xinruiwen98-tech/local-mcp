import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { childEnvironment } from "../../core/config.js";
import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectCodexAuth,
} from "../availability.js";
import { pushViaCua, stopViaCua } from "../cua-push.js";
import {
  normalizeEffortToken,
  resolveEngineDispatchDefaults,
  resolveEngineDefaultModelOverride,
  resolveEngineDefaultEffortOverride,
} from "../model-catalog.js";
import { resolveCodexApprovalPolicy } from "../permission-modes.js";
import { resolveCliInvocation } from "../process-utils.js";
import { ensureCodexProjectRegistered } from "../projects.js";
import {
  PLATFORM,
  createBinResolver,
  findBundledAppExecutable,
  findBundledCodexCandidates,
  guardMacAppQuarantine,
  isUuid,
  pickNewestCodexBin,
  resolveCwdPath,
} from "./bin-resolve.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  createWindowProbeState,
  execCliCommand,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "./cli-runner.js";
import { createDesktopDispatch, DESKTOP_WAKE } from "./codex-desktop.js";
import { createCodexAppServerPool, lookupCodexThreadMetadata } from "./codex-rpc.js";
import {
  buildCodexLaunchInjection,
  buildLocalMcpStdioServer,
  mergeBotMcpServers,
} from "../../bots/cli-inject.js";

export function parseCodexLine(line, state) {
  try {
    const obj = JSON.parse(line);
    if (obj.thread_id) state.sessionId = String(obj.thread_id);
    if (obj.item?.type === "agent_message" && obj.item?.text) {
      state.finalMessage = String(obj.item.text);
    } else if (typeof obj.message === "string") {
      state.finalMessage = obj.message;
    }
  } catch {
    // Non-JSON line.
  }
}

export function createCodexAdapter({
  config,
  findBin: findBinOverride,
  execCli: execCliOverride,
  spawnCli: spawnCliOverride,
  probeQueue: probeQueueOverride,
  appServer: appServerOption,
  spawnAppServer,
  onApprovalRequired,
  cuaClient,
  checkQuarantine,
  desktopDispatch: desktopDispatchOverride,
  env: envOverride,
  homeDir: homeDirOverride,
} = {}) {
  const winState = createWindowProbeState("codex", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const codexExtraCandidates = () => [
    ...findBundledCodexCandidates({ home: effectiveHome, env: effectiveEnv }),
    path.join(effectiveHome, ".codex", "bin", PLATFORM === "win32" ? "codex.exe" : "codex"),
  ];
  const resolveBaseCodexBin = createBinResolver({
    findBinOverride,
    names: ["codex"],
    extraCandidates: codexExtraCandidates,
    env: effectiveEnv,
    home: effectiveHome,
  });
  const resolveCodexBin = () => {
    const base = resolveBaseCodexBin();
    if (typeof findBinOverride === "function" || !base?.path) return base;
    return pickNewestCodexBin(base, codexExtraCandidates(), { env: effectiveEnv });
  };
  const findBin = () => resolveCodexBin().path;
  const runExecCli = typeof execCliOverride === "function" ? execCliOverride : execCliCommand;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const hasLegacyOverrides = Boolean(
    typeof findBinOverride === "function" ||
      typeof execCliOverride === "function" ||
      typeof spawnCliOverride === "function" ||
      typeof probeQueueOverride === "function"
  );
  const codexRpc = createCodexAppServerPool({
    env: effectiveEnv,
    homeDir: effectiveHome,
    spawnAppServer,
    onApprovalRequired,
  });

  const forceProbeAppServer = appServerOption === "probe";
  let cachedAppServerBin = "";
  let cachedAppServerSupport = Boolean(appServerOption === true || typeof spawnAppServer === "function");
  const detectAppServerSupport = async (bin) => {
    if (appServerOption === true || typeof spawnAppServer === "function") return true;
    if (appServerOption === false || (hasLegacyOverrides && !forceProbeAppServer) || !bin) return false;
    if (path.isAbsolute(bin) && !existsSync(bin)) return false;
    if (cachedAppServerBin === bin) return cachedAppServerSupport;
    let supported = false;
    let ranCleanly = false;
    try {
      const { stdout, stderr } = await runExecCli(bin, ["app-server", "--help"], {
        timeoutMs: 8000,
        env: effectiveEnv,
      });
      ranCleanly = true;
      supported = /app-server|stdio|json-rpc/i.test(`${stdout}\n${stderr}`);
    } catch {
      supported = false;
    }
    if (supported || ranCleanly) {
      cachedAppServerBin = bin;
      cachedAppServerSupport = supported;
    }
    return supported;
  };

  let cachedQueueBin = "";
  let cachedQueueSupport = false;
  const detectQueueSupport = (bin) => {
    if (!bin) return false;
    if (cachedQueueBin === bin) return cachedQueueSupport;
    let supported = false;
    if (typeof probeQueueOverride === "function") {
      supported = Boolean(probeQueueOverride(bin));
    } else {
      try {
        const resolved = resolveCliInvocation(bin, ["queue", "--help"], childEnvironment(effectiveEnv));
        const out = execFileSync(resolved.bin, resolved.args, {
          encoding: "utf8",
          timeout: 2500,
          windowsHide: true,
          env: resolved.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        supported = /--thread/i.test(String(out || "")) && /--message/i.test(String(out || ""));
      } catch {
        supported = false;
      }
    }
    cachedQueueBin = bin;
    cachedQueueSupport = supported;
    return supported;
  };

  const desktop =
    desktopDispatchOverride ||
    createDesktopDispatch({ config, env: effectiveEnv, homeDir: effectiveHome, findBin });
  const baseInspector = createCliProcessInspector("Codex process");
  const baseCanceller = createCliProcessCanceller({ remoteStopFromPid: true });

  return {
    name: "codex",
    supportsPush: true,
    setApprovalHandler(fn) {
      codexRpc.setApprovalHandler(fn);
    },
    respondToPermission(opts) {
      return codexRpc.respondToPermission(opts);
    },
    async refreshProbe(opts = {}) {
      const bin = findBin();
      const skipWindowScan = Boolean(
        opts?.fast &&
          !opts?.force &&
          bin &&
          inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn
      );
      const jobs = [];
      if (!skipWindowScan) {
        jobs.push(winState.refresh(opts));
      }
      if (appServerOption !== false && (!hasLegacyOverrides || forceProbeAppServer) && bin) {
        jobs.push(detectAppServerSupport(bin).catch(() => {}));
      }
      if (jobs.length > 0) {
        await Promise.all(jobs);
      }
    },
    async prewarm({ cwd = "" } = {}) {
      const bin = findBin();
      if (!bin) return { ok: false, warmed: false };
      const cliAuthed = Boolean(inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn);
      if (!cliAuthed) return { ok: false, warmed: false };
      const wantRpc =
        appServerOption === true ||
        typeof spawnAppServer === "function" ||
        (await detectAppServerSupport(bin));
      if (!wantRpc) return { ok: false, warmed: false };
      const resolvedCwd = cwd ? resolveCwdPath(cwd) : "";
      return await codexRpc.prewarm({ bin, cwd: resolvedCwd || effectiveHome });
    },
    resolveSessionCwd(sessionId) {
      const meta = lookupCodexThreadMetadata(sessionId, effectiveHome, { env: effectiveEnv });
      return meta?.cwd || "";
    },
    probe() {
      const binRes = resolveCodexBin();
      const bin = binRes.path;
      const desktopExe =
        typeof findBinOverride === "function"
          ? ""
          : findBundledAppExecutable("codex", { home: effectiveHome, env: effectiveEnv });
      const dataDir = path.join(effectiveHome, ".codex");
      const appServerReady = Boolean(
        appServerOption === true ||
          typeof spawnAppServer === "function" ||
          ((!hasLegacyOverrides || forceProbeAppServer) && appServerOption !== false && bin && cachedAppServerBin === bin && cachedAppServerSupport)
      );
      const cachedQueue = bin && cachedQueueBin === bin ? cachedQueueSupport : null;
      const queueReady = cachedQueue === null ? Boolean(bin) : cachedQueue;
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const codexAuth = bin ? inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }) : undefined;
      const cliReady = Boolean(bin && codexAuth?.loggedIn);
      const desktopInstalled = Boolean(desktopExe || windowDetected);
      const transport = cliReady
        ? appServerReady
          ? "codex_app_server"
          : queueReady
          ? "codex_queue"
          : "codex_exec_resume"
        : windowDetected
        ? "cua_ui"
        : bin
        ? appServerReady
          ? "codex_app_server"
          : queueReady
          ? "codex_queue"
          : "codex_exec_resume"
        : "none";
      const available = Boolean(cliReady || windowDetected || bin);
      const baseProbe = {
        engine: "codex",
        available,
        installed: Boolean(bin || desktopExe || windowDetected),
        running: windowDetected,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning: windowDetected,
        desktopExecutable: desktopExe || "",
        supportsPush: available,
        foregroundPush: Boolean((cliReady && (appServerReady || queueReady)) || windowDetected),
        queueSupported: Boolean(cliReady && (appServerReady || queueReady)),
        steerSupported: Boolean((cliReady && appServerReady) || (!cliReady && windowDetected)),
        appServerSupported: appServerReady,
        bundledBin: Boolean(bin || desktopExe),
        windowDetected,
        transport,
        foregroundHint: cliReady
          ? appServerReady
            ? "Persistent bidirectional Codex app-server ready (turn/start + turn/steer + approval bridge)"
            : queueReady
            ? windowDetected
              ? "Codex CLI native thread queue ready (Desktop window also open)"
              : "Native thread queue via codex queue --resume (falls back to codex exec resume)"
            : "Background resume via codex exec resume"
          : windowDetected
          ? "Codex Desktop window open (CUA foreground available)"
          : desktopInstalled
          ? "Open Codex Desktop app (or install/login @openai/codex CLI)"
          : "Codex CLI not installed",
        executable: bin || desktopExe || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail:
          transport === "cua_ui"
            ? "Codex Desktop window ready (CUA UI)"
            : bin
            ? appServerReady
              ? `Codex app-server RPC ready (${path.basename(bin)})`
              : queueReady
              ? `Codex CLI detected with native queue (${path.basename(bin)})`
              : `Codex CLI detected (${path.basename(bin)})`
            : desktopExe
            ? "Codex Desktop installed (open window to enable CUA UI)"
            : "Codex CLI not installed",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        codexAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({
      prompt, cwd, model, effort = "", mode = "", title = "", profile = "", foreground = false,
      headless = false, sandbox = "", approvalPolicy = "", botContext = null, config: dispatchConfig = null, taskId, store,
    }) {
      const effectiveConfig = dispatchConfig || config || null;
      const wantsDesktop = profile === "desktop";
      const readOnly = wantsDesktop && (config?.isReadOnlyMode?.() ?? !(
        config?.state?.allowWrites || config?.state?.allowShell || config?.state?.allowUnsafeShell
      ));
      const restrictedSandbox = readOnly ? "read-only" : sandbox;
      const approval = approvalPolicy || mode;
      const bin = findBin();
      const cliAuthed = Boolean(bin && inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn);
      if (profile === "rpc" && (foreground || !bin || !cliAuthed)) {
        throw new Error("Codex app-server is unavailable; native RPC is required.");
      }
      if (!wantsDesktop && (foreground || !bin || !cliAuthed)) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "codex", message: prompt, title, cwd, newSession: true, cuaClient });
          return formatCuaDispatchResult(cuaRes);
        }
      }
      if (!bin) throw new Error("Codex CLI is not installed on this machine.");
      await guardMacAppQuarantine({ engine: "codex", bin, checkQuarantine, allowCuaFallback: false });
      const resolvedCwd = resolveCwdPath(cwd);
      if (resolvedCwd) ensureCodexProjectRegistered(resolvedCwd, effectiveHome, { env: effectiveEnv });
      const { model: effectiveModel, effort: effectiveEffort } = resolveEngineDispatchDefaults("codex", {
        model,
        effort,
        homeDir: effectiveHome,
        env: effectiveEnv,
        allowNativeFallback: true,
      });
      const wantRpc =
        profile === "rpc" ||
        appServerOption === true ||
        typeof spawnAppServer === "function" ||
        (await detectAppServerSupport(bin));
      let fallbackReason = "";
      if (wantsDesktop) {
        if (!wantRpc) throw new Error("Codex desktop dispatch requires app-server support");
        if (readOnly) fallbackReason = "read_only";
        else if (headless) fallbackReason = "headless";
        else if (!cliAuthed) fallbackReason = "cli_not_authenticated";
        else if (approval || sandbox || model || effort || resolveEngineDefaultModelOverride("codex", effectiveEnv) ||
          resolveEngineDefaultEffortOverride("codex", effectiveEnv)) fallbackReason = "explicit_overrides";
        else {
          const result = await desktop.dispatch({ cwd: resolvedCwd || cwd, title, prompt, taskId, store });
          if (!result.fallbackReason) return result;
          fallbackReason = result.fallbackReason;
        }
      }
      if (wantRpc) {
        try {
          const launched = await codexRpc.runTurn({
            bin,
            prompt,
            cwd: resolvedCwd || cwd,
            title,
            model: effectiveModel,
            effort: effectiveEffort,
            ...(approval ? { approvalPolicy: approval } : {}),
            ...(restrictedSandbox ? { sandbox: restrictedSandbox } : {}),
            botContext,
            config: effectiveConfig,
            taskId,
            store,
          });
          return fallbackReason ? { ...launched, fallbackReason } : launched;
        } catch (err) {
          if (
            wantsDesktop ||
            profile === "rpc" ||
            appServerOption === true ||
            typeof spawnAppServer === "function" ||
            codexRpc.hasInitializedClient(bin)
          ) {
            throw err;
          }
        }
      }
      const args = ["exec", "--json", "--skip-git-repo-check"];
      if (effectiveModel) args.push("-m", effectiveModel);
      const cleanEffort = normalizeEffortToken(effectiveEffort);
      if (cleanEffort) args.push("-c", `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
      if (["untrusted", "on-failure", "on-request", "never"].includes(String(mode || "").trim())) {
        args.push("-c", `approval_policy=${JSON.stringify(String(mode).trim())}`);
      }
      let execCleanup = null;
      let spawnEnv = effectiveEnv;
      if (botContext) {
        const botId = String(botContext.botId || "").trim();
        const localMcp = buildLocalMcpStdioServer({
          config: effectiveConfig,
          cwd: resolvedCwd || cwd || effectiveHome,
          callerId: botId ? `bot:${botId}` : "codex:exec",
          botContext,
          modeId: approval || mode,
          runtimeBaseDir: store?.baseDir || "",
          homeDir: effectiveHome,
          prefix: "codex-exec-mcp",
        });
        execCleanup = localMcp.cleanup;
        const servers = mergeBotMcpServers({ localMcpServer: localMcp.server, botContext });
        const injected = buildCodexLaunchInjection({
          servers,
          instructionsText: botContext.preamble || "",
          homeDir: effectiveHome,
          env: effectiveEnv,
        });
        args.push(...injected.cliConfigArgs);
        if (injected.cliEnv && Object.keys(injected.cliEnv).length > 0) {
          spawnEnv = { ...effectiveEnv, ...injected.cliEnv };
        }
      }
      if (resolvedCwd) args.push("-C", resolvedCwd);
      args.push(prompt);
      let child;
      try {
        child = runSpawnCli({ bin, args, cwd: resolvedCwd || cwd, env: spawnEnv, taskId, store, parseLine: parseCodexLine });
      } catch (err) {
        if (execCleanup) {
          try { execCleanup(); } catch {}
        }
        throw err;
      }
      if (execCleanup) {
        if (typeof child?.once === "function") {
          child.once("exit", () => {
            try { execCleanup(); } catch {}
          });
        } else {
          try { execCleanup(); } catch {}
        }
      }
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "Codex CLI task started",
        remoteStopSupported: true,
        transport: "codex_exec",
        foregroundVisible: false,
      };
    },
    async getSessionStatus(sessionId) {
      if (desktop.sessions().has(sessionId)) return { status: "running", busy: true, waiting: false };
      return codexRpc.getSessionStatus(sessionId);
    },
    async steer({ targetId = "", message, title = "", cwd, model = "", effort = "", mode = "", profile = "", taskId, store } = {}) {
      const cleanSid = String(targetId || "").trim();
      const resolvedSteerCwd = cwd ? resolveCwdPath(cwd) : "";
      if (cleanSid && codexRpc.hasActiveSession(cleanSid)) {
        return await codexRpc.steerTurn({
          bin: findBin(),
          prompt: message,
          cwd: resolvedSteerCwd,
          threadId: cleanSid,
          taskId,
          store,
        });
      }
      const bin = findBin();
      const cliAuthed = Boolean(bin && inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn);
      if (bin && cliAuthed && isUuid(cleanSid)) {
        const queued = await desktop.pushExisting({
          threadId: cleanSid,
          cwd: resolvedSteerCwd || cwd,
          prompt: message,
          taskId,
          store,
        });
        if (!queued?.fallbackReason && queued?.delivered) {
          return {
            ...queued,
            steered: false,
            steerStrategy: "codex_desktop_queue",
          };
        }
        return {
          supported: false,
          reason: queued?.fallbackReason || "no_active_codex_rpc_turn",
        };
      }
      if (!bin || !cliAuthed || !cleanSid) {
        await winState.refresh();
        if (winState.get().detected) {
          return await pushViaCua({ engine: "codex", message, title, cwd, mode: "steer", cuaClient });
        }
      }
      return { supported: false, reason: "no_active_codex_rpc_turn" };
    },
    async pushMessage({ targetId = "", message, title = "", cwd, model = "", effort = "", mode = "", profile = "", deliveryMode = "auto", foreground = false, taskId, store, strictNativePermission = false, originalSessionOnly = false, botContext = null, config: dispatchConfig = null }) {
      const effectiveConfig = dispatchConfig || config || null;
      const bin = findBin();
      const cliAuthed = Boolean(bin && inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn);
      if (originalSessionOnly) {
        if (!bin || !isUuid(targetId) || !cliAuthed || foreground) throw new Error("Codex original thread is unavailable.");
        profile = "rpc";
      }
      if (strictNativePermission && (!bin || !targetId || !cliAuthed || foreground || !resolveCodexApprovalPolicy(mode))) {
        throw new Error("Codex native permission policy cannot be enforced for this session.");
      }
      if (foreground || !bin || !targetId || !cliAuthed) {
        await winState.refresh();
        if (winState.get().detected && (foreground || !bin || !targetId || !cliAuthed)) {
          return await pushViaCua({
            engine: "codex",
            message,
            title,
            cwd,
            mode: deliveryMode === "interrupt" ? "interrupt" : deliveryMode === "steer" ? "steer" : "send",
            cuaClient,
          });
        }
      }
      if (!bin) throw new Error("Codex CLI is not installed on this machine.");
      const guard = await guardMacAppQuarantine({
        engine: "codex",
        bin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        title,
        allowCuaFallback: !strictNativePermission && !originalSessionOnly,
      });
      if (guard.cuaResult) return guard.cuaResult;

      const resolvedPushCwd = cwd ? resolveCwdPath(cwd) : "";
      if (resolvedPushCwd) ensureCodexProjectRegistered(resolvedPushCwd, effectiveHome, { env: effectiveEnv });
      const wantRpc =
        strictNativePermission || profile === "rpc" ||
        appServerOption === true ||
        typeof spawnAppServer === "function" ||
        (await detectAppServerSupport(bin));
      if (wantRpc && targetId) {
        try {
          return await codexRpc.runTurn({
            bin,
            prompt: message,
            cwd: resolvedPushCwd,
            threadId: targetId,
            title,
            model,
            effort,
            ...(mode ? { approvalPolicy: mode } : {}),
            strictNativePermission,
            deliveryMode,
            botContext,
            config: effectiveConfig,
            taskId,
            store,
          });
        } catch (err) {
          if (err?.code === "CODEX_ACTIVE_WRITER" && isUuid(targetId)) {
            if (strictNativePermission) throw err;
            const queued = await desktop.pushExisting({
              threadId: targetId,
              cwd: resolvedPushCwd || cwd,
              prompt: message,
              taskId,
              store,
            });
            if (!queued?.fallbackReason) return queued;
            throw err;
          }
          if (
            strictNativePermission || profile === "rpc" ||
            appServerOption === true ||
            typeof spawnAppServer === "function" ||
            codexRpc.hasInitializedClient(bin)
          ) {
            throw err;
          }
        }
      }

      const cleanEffort = normalizeEffortToken(effort);
      const cleanApproval = resolveCodexApprovalPolicy(mode);
      const effectivePushCwd = resolvedPushCwd || cwd;
      if (detectQueueSupport(bin)) {
        const queueArgs = ["queue", "--thread", targetId, "--message", message, "--resume"];
        if (model) queueArgs.push("-c", `model=${JSON.stringify(model)}`);
        if (cleanEffort) queueArgs.push("-c", `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
        if (cleanApproval) queueArgs.push("-c", `approval_policy=${JSON.stringify(cleanApproval)}`);
        if (effectivePushCwd) queueArgs.push("-C", effectivePushCwd);
        try {
          const { stdout, stderr } = await runExecCli(bin, queueArgs, { cwd: effectivePushCwd, timeoutMs: 15_000, env: effectiveEnv });
          const output = `${stdout}\n${stderr}`.trim().slice(0, 400);
          if (taskId && store) {
            store.updateTask(taskId, {
              status: "working",
              statusMessage: "Queued message to Codex thread",
              remoteStopSupported: false,
            });
          }
          return {
            delivered: true,
            transport: "codex_queue",
            foregroundVisible: true,
            queued: true,
            remoteStopSupported: false,
            output: output || `Queued message for Codex thread ${targetId}`,
          };
        } catch {
          // Gracefully degrade to codex exec resume if queue fails or is unsupported.
        }
      }

      const args = ["exec", "resume", "--skip-git-repo-check"];
      if (model) args.push("-m", model);
      if (cleanEffort) args.push("-c", `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
      if (cleanApproval) args.push("-c", `approval_policy=${JSON.stringify(cleanApproval)}`);
      args.push(targetId, "--json", message);
      const child = runSpawnCli({ bin, args, cwd: effectivePushCwd, env: effectiveEnv, taskId, store, parseLine: parseCodexLine });
      return {
        delivered: true,
        transport: "codex_exec_resume",
        foregroundVisible: false,
        remoteStopSupported: true,
        pid: child.pid || null,
      };
    },
    getLiveStatuses() {
      const sessions = codexRpc.listActiveSessions();
      for (const [sessionId, { taskId }] of desktop.sessions()) {
        sessions.set(sessionId, { sessionId, taskId, running: true, status: "running", waiting: false });
      }
      return sessions;
    },
    async inspect(task) {
      if (task?.transport === DESKTOP_WAKE) return desktop.inspect(task);
      if (codexRpc.hasActiveTask(task?.taskId)) {
        const live = task?.sessionId ? codexRpc.getSessionStatus(task.sessionId) : null;
        if (live?.waiting) {
          return {
            status: "input_required",
            statusMessage: task?.statusMessage || "Codex app-server waiting for user confirmation",
            ...(task?.inputRequests ? { inputRequests: task.inputRequests } : {}),
          };
        }
        return null;
      }
      if (task?.transport === "codex_app_server") {
        return null;
      }
      return await baseInspector(task);
    },
    async cancel(task, reason) {
      if (task?.transport === DESKTOP_WAKE) return desktop.cancel(task);
      if (
        task?.transport === "codex_app_server" ||
        codexRpc.hasActiveTask(task?.taskId) ||
        codexRpc.hasActiveSession(task?.sessionId)
      ) {
        return await codexRpc.cancelTurn(task, reason);
      }
      if (task?.transport === "cua_ui") {
        return await stopViaCua({ engine: "codex", cwd: task?.cwd || "", cuaClient });
      }
      return await baseCanceller(task, reason);
    },
    async close() {
      desktop.sessions().clear();
      await codexRpc.close();
    },
  };
}
