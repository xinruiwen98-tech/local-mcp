import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { childEnvironment } from "../../core/config.js";
import { killProcessTree, resolveCliInvocation } from "../process-utils.js";
import { sanitizeSensitiveText } from "../store.js";
import { detectQuotaSignal, formatQuotaSystemMessage, formatUnverifiedResultMessage } from "../quota-signal.js";
import { createTaskDiskLogger } from "../task-log.js";

const SERVER_START_TIMEOUT_MS = 12_000;
const WATCHDOG_INTERVAL_MS = 3_000;
const SSE_IDLE_GRACE_MS = 1_500;
const ORPHAN_IDLE_MIN_AGE_MS = 15_000;
const URL_LINE_RE = /(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+)/i;
const NON_TERMINAL_FINISH_REASONS = new Set(["tool-calls", "tool_calls", "unknown", "other"]);

// All scoped requests already carry the percent-encoded directory in the URL.
// Keep the legacy header only when the path is safe to send verbatim via fetch.
export function openCodeDirectoryHeaders(cwd, name = "x-opencode-directory") {
  return cwd && !/[^\x20-\x7e]/.test(cwd) ? { [name]: cwd } : {};
}

function normalizeDirKey(cwd) {
  const clean = String(cwd || "").trim();
  if (!clean) return "";
  return os.platform() === "win32" ? clean.toLowerCase() : clean;
}

function isTerminalFinishReason(reason) {
  const clean = String(reason || "").trim().toLowerCase();
  if (!clean) return false;
  return !NON_TERMINAL_FINISH_REASONS.has(clean);
}

function extractTextFromParts(parts) {
  if (!Array.isArray(parts)) return "";
  const chunks = [];
  for (const part of parts) {
    if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string" && part.text) {
      chunks.push(part.text);
    }
  }
  return chunks.join("");
}

function summarizeSessionMessage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const info = raw.info && typeof raw.info === "object" ? raw.info : raw;
  const parts = Array.isArray(raw.parts)
    ? raw.parts
    : Array.isArray(info.parts)
      ? info.parts
      : Array.isArray(info.content)
        ? info.content
        : [];
  const role = String(info.role || info.type || "").trim().toLowerCase();
  const finish = String(info.finish || "").trim();
  const createdMs = Number(info.time?.created || info.createdAt || 0) || 0;
  const completedMs = Number(info.time?.completed || info.completedAt || 0) || 0;
  const errorMessage = sanitizeSensitiveText(
    String(info.error?.data?.message || info.error?.message || info.error?.name || "")
  ).trim();
  const text = sanitizeSensitiveText(extractTextFromParts(parts)).trim();

  let hasPendingTool = false;
  let hasTerminalStepFinish = false;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "tool") {
      const st = String(part.state?.status || "").trim().toLowerCase();
      if (st === "pending" || st === "running") hasPendingTool = true;
    } else if (part.type === "step-finish" && isTerminalFinishReason(part.reason)) {
      hasTerminalStepFinish = true;
    }
  }

  const isTerminal = Boolean(
    !hasPendingTool &&
      ((completedMs > 0 && isTerminalFinishReason(finish)) ||
        (completedMs > 0 && !finish && Boolean(text || errorMessage)) ||
        (hasTerminalStepFinish && (!finish || isTerminalFinishReason(finish))))
  );

  return {
    id: String(info.id || "").trim(),
    role,
    finish,
    createdMs,
    completedMs,
    errorMessage,
    text,
    isTerminal,
  };
}

function findCompletedTurnMessage(messages, startedAtMs = 0) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const cutoff = startedAtMs > 0 ? startedAtMs - 2_000 : 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const parsed = summarizeSessionMessage(messages[i]);
    if (!parsed || parsed.role !== "assistant") continue;
    const msgTime = Math.max(parsed.completedMs, parsed.createdMs);
    if (cutoff > 0 && msgTime > 0 && msgTime < cutoff) continue;
    if (parsed.isTerminal || parsed.errorMessage) return parsed;
  }
  return null;
}

function extractOpenCodeModel(model) {
  const clean = String(model || "").trim();
  if (!clean || !clean.includes("/")) return undefined;
  const idx = clean.indexOf("/");
  const providerID = clean.slice(0, idx).trim();
  const modelID = clean.slice(idx + 1).trim();
  return providerID && modelID ? { providerID, modelID } : undefined;
}

export function readOpenCodeServicePassword({ homeDir = "", env = process.env } = {}) {
  const candidates = [];
  const xdgConfig = String(env?.XDG_CONFIG_HOME || "").trim();
  if (xdgConfig) {
    candidates.push(path.join(xdgConfig, "opencode", "service.json"));
  }
  const cleanHome = String(homeDir || "").trim();
  if (cleanHome) {
    candidates.push(path.join(cleanHome, ".config", "opencode", "service.json"));
  }
  for (const filePath of candidates) {
    try {
      if (!existsSync(filePath)) continue;
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      const pw = String(parsed?.password || "").trim();
      if (pw) return pw;
    } catch {}
  }
  return "";
}

export function buildOpenCodeAuthHeaders(
  env = process.env,
  {
    passwordEnvKeys = ["OPENCODE_SERVER_PASSWORD"],
    usernameEnvKeys = ["OPENCODE_SERVER_USERNAME"],
    defaultUsername = "opencode",
    homeDir = "",
    allowServiceConfigFallback = false,
  } = {}
) {
  let password = "";
  for (const key of passwordEnvKeys) {
    const val = String(env?.[key] || "").trim();
    if (val) {
      password = val;
      break;
    }
  }
  if (!password && allowServiceConfigFallback) {
    password = readOpenCodeServicePassword({ homeDir, env });
  }
  if (!password) return {};
  let username = defaultUsername;
  for (const key of usernameEnvKeys) {
    const val = String(env?.[key] || "").trim();
    if (val) {
      username = val;
      break;
    }
  }
  const token = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
  return { authorization: `Basic ${token}` };
}

/**
 * Manage a persistent `opencode serve` (or OpenCode-fork `mimo serve`) process,
 * SSE `/event` stream consumer, async prompt dispatch, and bidirectional `/permission/:id/reply` resolution.
 */
export function createOpenCodeRpcRuntime({
  env = process.env,
  homeDir = os.homedir(),
  fetchImpl = null,
  spawnServer = null,
  onApprovalRequired = null,
  engine = "opencode",
  label = "OpenCode",
  transport = "opencode_http",
  directoryHeader = "x-opencode-directory",
  passwordEnvKeys = ["OPENCODE_SERVER_PASSWORD"],
  usernameEnvKeys = ["OPENCODE_SERVER_USERNAME"],
  defaultUsername = "opencode",
  serverServeArgs = ["serve", "--hostname", "127.0.0.1", "--port", "0"],
} = {}) {
  const buildAuthHeaders = (targetEnv = env) =>
    buildOpenCodeAuthHeaders(targetEnv, {
      passwordEnvKeys,
      usernameEnvKeys,
      defaultUsername,
      homeDir,
      allowServiceConfigFallback: engine === "opencode",
    });
  const steerStrategyName = transport === "mimo_http" ? "mimo_prompt_async" : "opencode_prompt_async";
  const runFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const managedServers = new Map();
  const serverStartPromises = new Map();
  const sseStreams = new Map();
  const globalEventUnsupportedUrls = new Set();
  let lastSseBaseUrl = "";
  let watchdogTimer = null;
  let closing = false;
  let approvalHandler = typeof onApprovalRequired === "function" ? onApprovalRequired : null;

  const activeRunsByTaskId = new Map();
  const activeRunsBySessionId = new Map();
  const pendingPermissions = new Map();

  function resolveServerEnvKey(envOverride = null) {
    const rawDataHome = String(envOverride?.XDG_DATA_HOME || env?.XDG_DATA_HOME || "").trim();
    if (!rawDataHome) return "default";
    return os.platform() === "win32" ? rawDataHome.toLowerCase() : rawDataHome;
  }

  function pickAnyActiveServerUrl() {
    for (const s of managedServers.values()) {
      if (s && !s.exited && s.baseUrl) return s.baseUrl;
    }
    return "";
  }

  function findServerByUrl(baseUrl) {
    const clean = String(baseUrl || "").replace(/\/+$/, "");
    for (const s of managedServers.values()) {
      if (s && !s.exited && String(s.baseUrl || "").replace(/\/+$/, "") === clean) {
        return s;
      }
    }
    return null;
  }

  function findServerPidByUrl(baseUrl) {
    return findServerByUrl(baseUrl)?.child?.pid || null;
  }

  function setApprovalHandler(fn) {
    approvalHandler = typeof fn === "function" ? fn : null;
  }

  function clearRunGraceTimer(run) {
    if (run?.completionGraceTimer) {
      clearTimeout(run.completionGraceTimer);
      run.completionGraceTimer = null;
    }
  }

  function stopWatchdogIfIdle() {
    if (activeRunsByTaskId.size === 0 && watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function finishRun(run, patch = {}) {
    if (!run || run.settled) return;
    run.settled = true;
    clearRunGraceTimer(run);
    pendingPermissions.delete(run.taskId);
    activeRunsByTaskId.delete(run.taskId);
    if (run.sessionId && activeRunsBySessionId.get(run.sessionId) === run) {
      activeRunsBySessionId.delete(run.sessionId);
    }
    stopWatchdogIfIdle();
    const summary = sanitizeSensitiveText(run.outputText || "").trim();
    const quota = patch.quota || (patch.error ? detectQuotaSignal(patch.error, { engine, model: run.store?.getTask?.(run.taskId)?.model, errorContext: true }) : null);
    const empty = (patch.status || "completed") === "completed" && !summary;
    const status = empty ? "failed" : patch.status || "completed";
    const systemMessage = quota ? formatQuotaSystemMessage(quota) : empty ? formatUnverifiedResultMessage(label) : "";
    if (systemMessage) run.store?.appendTaskOutput?.(run.taskId, `\n[system] ${systemMessage}\n`);
    if (run.store && run.taskId) {
      run.store.updateTask(run.taskId, {
        status,
        statusMessage: systemMessage || patch.statusMessage || (status === "completed" ? `${label} turn completed` : `${label} turn stopped`),
        inputRequests: {},
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
        ...(status === "completed"
          ? { result: { summary: summary || `${label} turn completed.`, ...(run.sessionId ? { sessionId: run.sessionId } : {}) } }
          : {}),
        ...(systemMessage ? { error: { code: -32000, message: systemMessage, ...(quota ? { quota } : {}) } } : patch.error ? { error: patch.error } : {}),
      });
    }
    run.diskLogger?.logExit?.({ code: status === "failed" ? 1 : 0, status });
    run.settleResolve?.(status);
  }

  async function queryServerSessionBusy(baseUrl, sessionId, cwd = "") {
    const cleanUrl = String(baseUrl || "").replace(/\/+$/, "");
    const cleanSid = String(sessionId || "").trim();
    if (!cleanUrl || !cleanSid) return { ok: false, busy: null, statusType: "" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    timer.unref?.();
    try {
      const dirQuery = cwd ? `?directory=${encodeURIComponent(cwd)}` : "";
      const res = await runFetch(`${cleanUrl}/session/status${dirQuery}`, {
        method: "GET",
        headers: {
          accept: "application/json",
          ...buildAuthHeaders(env),
          ...openCodeDirectoryHeaders(cwd, directoryHeader),
        },
        signal: controller.signal,
      });
      if (!res?.ok) {
        if (res && (res.status === 400 || res.status === 404)) {
          // OpenCode v2 exposes session details at /api/session/:sessionID instead of /session/status.
          const sessRes = await runFetch(`${cleanUrl}/session/${encodeURIComponent(cleanSid)}${dirQuery}`, {
            method: "GET",
            headers: {
              accept: "application/json",
              ...buildAuthHeaders(env),
              ...openCodeDirectoryHeaders(cwd, directoryHeader),
            },
            signal: controller.signal,
          });
          if (sessRes?.ok) {
            const payload = await sessRes.json().catch(() => null);
            const sess = payload?.data && typeof payload.data === "object" ? payload.data : payload;
            if (sess && typeof sess === "object" && sess.time && typeof sess.time === "object") {
              const busyTs = Number(sess.time.busy || 0);
              const idleTs = Number(sess.time.idle || 0);
              const outcome = String(sess.outcome || "").trim();
              const isBusy = Boolean(busyTs > 0 && busyTs > idleTs && !outcome);
              return { ok: true, busy: isBusy, statusType: isBusy ? "busy" : "idle" };
            }
          }
        }
        return { ok: false, busy: null, statusType: "" };
      }
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== "object") return { ok: false, busy: null, statusType: "" };
      const entry = data[cleanSid];
      const stType = String(typeof entry === "string" ? entry : entry?.type || entry?.status || "").trim().toLowerCase();
      if (stType === "busy" || stType === "running" || stType === "retry") {
        return { ok: true, busy: true, statusType: stType };
      }
      return { ok: true, busy: false, statusType: stType || "idle" };
    } catch {
      return { ok: false, busy: null, statusType: "" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchLatestSessionMessages(baseUrl, sessionId, cwd = "", limit = 6) {
    const cleanUrl = String(baseUrl || "").replace(/\/+$/, "");
    const cleanSid = String(sessionId || "").trim();
    if (!cleanUrl || !cleanSid) return { ok: false, messages: [] };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    timer.unref?.();
    try {
      const params = new URLSearchParams();
      if (cwd) params.set("directory", cwd);
      if (limit > 0) params.set("limit", String(limit));
      const qs = params.toString() ? `?${params.toString()}` : "";
      const res = await runFetch(`${cleanUrl}/session/${encodeURIComponent(cleanSid)}/message${qs}`, {
        method: "GET",
        headers: {
          accept: "application/json",
          ...buildAuthHeaders(env),
          ...openCodeDirectoryHeaders(cwd, directoryHeader),
        },
        signal: controller.signal,
      });
      if (!res?.ok) return { ok: false, messages: [] };
      const data = await res.json().catch(() => null);
      const messages = Array.isArray(data)
        ? data
        : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.messages)
        ? data.messages
        : Array.isArray(data?.items)
        ? data.items
        : [];
      return { ok: true, messages };
    } catch {
      return { ok: false, messages: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  function appendRunText(run, text) {
    const clean = sanitizeSensitiveText(text || "");
    if (!clean || !run || run.settled) return;
    run.outputText += clean;
    run.store?.appendTaskOutput?.(run.taskId, clean);
    run.diskLogger?.writeChunk?.("stdout", clean);
  }

  async function hydrateRunOutputFromServer(run) {
    if (!run || run.settled) return null;
    const msgRes = await fetchLatestSessionMessages(run.baseUrl, run.sessionId, run.cwd, 6);
    if (!msgRes.ok) return null;
    const completed = findCompletedTurnMessage(msgRes.messages, run.startedAtMs);
    if (!completed) return null;
    if (completed.text && !sanitizeSensitiveText(run.outputText || "").trim()) {
      appendRunText(run, completed.text);
    }
    if (completed.errorMessage && !run.terminalErrorMessage) {
      run.terminalErrorMessage = completed.errorMessage;
    }
    return completed;
  }

  async function settleRunFromIdle(run, statusMessage) {
    if (!run || run.settled) return;
    clearRunGraceTimer(run);
    if (!sanitizeSensitiveText(run.outputText || "").trim()) {
      await hydrateRunOutputFromServer(run);
    }
    if (run.settled) return;
    if (run.terminalErrorMessage && !sanitizeSensitiveText(run.outputText || "").trim()) {
      finishRun(run, {
        status: "failed",
        statusMessage: run.terminalErrorMessage,
        error: { code: -32000, message: run.terminalErrorMessage },
      });
      return;
    }
    finishRun(run, { status: "completed", statusMessage: statusMessage || `${label} session completed` });
  }

  function scheduleCompletionGrace(run, reasonLabel) {
    if (!run || run.settled) return;
    run.sawTerminalMessage = true;
    clearRunGraceTimer(run);
    run.completionGraceTimer = setTimeout(() => {
      run.completionGraceTimer = null;
      if (!run.settled && !closing) {
        void reconcileRun(run, { allowGraceFinish: true, reason: reasonLabel });
      }
    }, SSE_IDLE_GRACE_MS);
    run.completionGraceTimer.unref?.();
  }

  async function reconcileRun(run, { allowGraceFinish = false, reason = "" } = {}) {
    if (!run || run.settled || closing) return false;
    if (pendingPermissions.has(run.taskId)) return false;
    if (run.reconcileInFlight) {
      return await run.reconcileInFlight;
    }
    const work = (async () => {
      const statusRes = await queryServerSessionBusy(run.baseUrl, run.sessionId, run.cwd);
      if (run.settled) return true;
      if (statusRes.ok && statusRes.busy === true) {
        return false;
      }

      const msgRes = await fetchLatestSessionMessages(run.baseUrl, run.sessionId, run.cwd, 6);
      if (run.settled) return true;
      if (msgRes.ok) {
        const completed = findCompletedTurnMessage(msgRes.messages, run.startedAtMs);
        if (completed) {
          if (completed.text && !sanitizeSensitiveText(run.outputText || "").trim()) {
            appendRunText(run, completed.text);
          }
          if (completed.errorMessage && !sanitizeSensitiveText(run.outputText || "").trim()) {
            finishRun(run, {
              status: "failed",
              statusMessage: completed.errorMessage,
              error: { code: -32000, message: completed.errorMessage },
            });
            return true;
          }
          if (completed.isTerminal) {
            finishRun(run, {
              status: "completed",
              statusMessage: reason || `${label} session completed`,
            });
            return true;
          }
        }
      }

      if (
        allowGraceFinish &&
        (!statusRes.ok || statusRes.busy === false) &&
        (run.sawTerminalMessage || Boolean(sanitizeSensitiveText(run.outputText || "").trim()))
      ) {
        await settleRunFromIdle(run, reason || `${label} session completed`);
        return Boolean(run.settled);
      }

      return false;
    })().finally(() => {
      if (run.reconcileInFlight === work) {
        run.reconcileInFlight = null;
      }
    });
    run.reconcileInFlight = work;
    return await work;
  }

  function hasLiveEventStream(baseUrl, cwd = "") {
    const cleanUrl = String(baseUrl || "").replace(/\/+$/, "");
    if (!cleanUrl) return false;
    const globalEntry = sseStreams.get(`${cleanUrl}::global`);
    if (globalEntry && !globalEntry.controller.signal.aborted) return true;
    const dirEntry = sseStreams.get(`${cleanUrl}::dir::${normalizeDirKey(cwd)}`);
    return Boolean(dirEntry && !dirEntry.controller.signal.aborted);
  }

  function ensureWatchdog() {
    if (watchdogTimer || closing || activeRunsByTaskId.size === 0) return;
    watchdogTimer = setInterval(() => {
      if (closing || activeRunsByTaskId.size === 0) {
        stopWatchdogIfIdle();
        return;
      }
      const now = Date.now();
      for (const run of Array.from(activeRunsByTaskId.values())) {
        if (!run || run.settled) continue;
        if (!hasLiveEventStream(run.baseUrl, run.cwd)) {
          void ensureEventStream(run.baseUrl, run.cwd);
        }
        if (now - run.lastActivityAtMs >= WATCHDOG_INTERVAL_MS) {
          void reconcileRun(run);
        }
      }
    }, WATCHDOG_INTERVAL_MS);
    watchdogTimer.unref?.();
  }

  function handleSseEvent(rawEvent) {
    if (!rawEvent || typeof rawEvent !== "object") return;
    const evt = rawEvent.payload && typeof rawEvent.payload === "object" ? rawEvent.payload : rawEvent;
    const type = String(evt.type || "").trim();
    const props = evt.properties && typeof evt.properties === "object" ? evt.properties : evt.data && typeof evt.data === "object" ? evt.data : {};
    const sid = String(
      props.sessionID ||
        props.sessionId ||
        props.part?.sessionID ||
        props.part?.sessionId ||
        props.info?.sessionID ||
        props.info?.id ||
        rawEvent.sessionID ||
        ""
    ).trim();
    const run = sid ? activeRunsBySessionId.get(sid) : null;
    if (!run || run.settled) return;
    run.lastActivityAtMs = Date.now();

    if (type === "message.part.delta" && typeof props.delta === "string") {
      if (props.field && props.field !== "text") return;
      clearRunGraceTimer(run);
      const clean = sanitizeSensitiveText(props.delta);
      if (clean) {
        appendRunText(run, clean);
      }
      return;
    }

    if (type === "message.part.updated" && props.part && typeof props.part === "object") {
      const part = props.part;
      if (part.type === "text" && typeof part.text === "string") {
        clearRunGraceTimer(run);
        const partId = String(part.id || "default");
        const prevLen = run.partLengths.get(partId) || 0;
        if (part.text.length > prevLen) {
          const delta = sanitizeSensitiveText(part.text.slice(prevLen));
          run.partLengths.set(partId, part.text.length);
          if (delta) {
            appendRunText(run, delta);
          }
        }
      } else if (part.type === "tool" && (part.tool || part.name)) {
        const toolName = part.tool || part.name;
        const toolStatus = String(part.state?.status || "running").toLowerCase();
        if (toolStatus === "pending" || toolStatus === "running") {
          clearRunGraceTimer(run);
        }
        run.diskLogger?.writeChunk?.("stdout", `[tool:${toolName}] ${part.state?.status || "running"}\n`);
      } else if (part.type === "step-finish") {
        if (isTerminalFinishReason(part.reason)) {
          scheduleCompletionGrace(run, `${label} step finished`);
        } else if (part.reason) {
          clearRunGraceTimer(run);
        }
      }
      return;
    }

    if (type === "message.updated") {
      const info = props.info && typeof props.info === "object" ? props.info : props;
      if (String(info?.role || "").toLowerCase() === "assistant") {
        const errMsg = sanitizeSensitiveText(
          String(info.error?.data?.message || info.error?.message || info.error?.name || "")
        ).trim();
        if (errMsg) {
          run.terminalErrorMessage = errMsg;
          if (info.time?.completed) {
            finishRun(run, {
              status: "failed",
              statusMessage: errMsg,
              error: { code: -32000, message: errMsg },
            });
          }
          return;
        }
        if (info.finish && !isTerminalFinishReason(info.finish)) {
          clearRunGraceTimer(run);
        } else if (info.time?.completed && isTerminalFinishReason(info.finish)) {
          scheduleCompletionGrace(run, `${label} session completed`);
        }
      }
      return;
    }

    if (type === "permission.asked" || type === "permission.updated") {
      const requestId = String(props.id || props.permissionID || `oc_perm_${Date.now()}`).trim();
      const permTitle = sanitizeSensitiveText(
        String(props.title || props.permission || props.message || `${label} permission requested`)
      );
      if (run.permissionMode === "auto") {
        const dirQuery = run.cwd ? `?directory=${encodeURIComponent(run.cwd)}` : "";
        run.diskLogger?.logEvent?.("approval_auto_approved", permTitle);
        void runFetch(`${run.baseUrl}/permission/${encodeURIComponent(requestId)}/reply${dirQuery}`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", ...buildAuthHeaders(env) },
          body: JSON.stringify({ reply: "once" }),
        })
          .then((res) => {
            if (res && (res.status === 404 || res.status === 405)) {
              return runFetch(
                `${run.baseUrl}/session/${encodeURIComponent(run.sessionId)}/permissions/${encodeURIComponent(requestId)}${dirQuery}`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", accept: "application/json", ...buildAuthHeaders(env) },
                  body: JSON.stringify({ response: "once" }),
                }
              );
            }
            return res;
          })
          .catch(() => {});
        return;
      }
      const patterns = Array.isArray(props.patterns)
        ? props.patterns.map((p) => sanitizeSensitiveText(String(p)))
        : props.pattern
        ? [sanitizeSensitiveText(String(props.pattern))]
        : [];
      const pendingPerm = {
        requestId,
        sessionId: run.sessionId,
        engine,
        kind: /edit|write/i.test(permTitle) ? "edit" : "execute",
        title: permTitle,
        locations: patterns,
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      };
      pendingPermissions.set(run.taskId, {
        taskId: run.taskId,
        requestId,
        sessionId: run.sessionId,
        baseUrl: run.baseUrl,
        cwd: run.cwd,
      });
      run.store?.updateTask?.(run.taskId, {
        status: "input_required",
        statusMessage: `${label} permission requested: ${permTitle}`,
        inputRequests: { acp_permission: pendingPerm },
      });
      run.diskLogger?.logEvent?.("approval_requested", permTitle);
      const taskSnap = run.store?.getTask?.(run.taskId) || {
        taskId: run.taskId,
        engine,
        sessionId: run.sessionId,
        inputRequests: { acp_permission: pendingPerm },
      };
      approvalHandler?.(taskSnap, pendingPerm);
      return;
    }

    if (type === "session.status") {
      const stType = String(
        typeof props.status === "string" ? props.status : props.status?.type || props.status?.status || ""
      )
        .trim()
        .toLowerCase();
      if (stType === "idle") {
        void settleRunFromIdle(run, `${label} session completed`);
      } else if (stType === "busy" || stType === "running" || stType === "retry") {
        clearRunGraceTimer(run);
      }
      return;
    }

    if (type === "session.idle" || type === "session.execution.succeeded") {
      void settleRunFromIdle(run, `${label} session completed`);
      return;
    }

    if (type === "session.error" || type === "session.execution.failed" || type === "session.execution.interrupted") {
      const errMsg = sanitizeSensitiveText(
        String(props.error?.data?.message || props.error?.message || props.message || `${label} execution failed`)
      );
      const interrupted = type === "session.execution.interrupted";
      const quota = !interrupted ? detectQuotaSignal(props.error || props, { engine, model: run.store?.getTask?.(run.taskId)?.model, errorContext: true }) : null;
      if (quota) {
        const dirQuery = run.cwd ? `?directory=${encodeURIComponent(run.cwd)}` : "";
        void runFetch(`${run.baseUrl}/session/${encodeURIComponent(run.sessionId)}/abort${dirQuery}`, {
          method: "POST", headers: { accept: "application/json", ...buildAuthHeaders(env) },
        }).catch(() => {});
      }
      finishRun(run, {
        status: interrupted ? "cancelled" : "failed",
        statusMessage: errMsg,
        ...(quota ? { quota } : {}),
        ...(interrupted ? {} : { error: { code: -32000, message: errMsg } }),
      });
    }
  }

  function processSseBuffer(rawBuf) {
    let buf = rawBuf.replace(/\r\n/g, "\n");
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLines = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!dataLines) continue;
      try {
        handleSseEvent(JSON.parse(dataLines));
      } catch {}
    }
    return buf;
  }

  function startSseReader({ streamKey, cleanUrl, controller, res }) {
    return (async () => {
      const reader = typeof res.body.getReader === "function" ? res.body.getReader() : null;
      const decoder = new TextDecoder();
      let buf = "";
      try {
        if (reader) {
          while (!controller.signal.aborted && !closing) {
            const { value, done } = await reader.read();
            if (done) break;
            buf = processSseBuffer(buf + decoder.decode(value, { stream: true }));
          }
        } else {
          for await (const chunk of res.body) {
            if (controller.signal.aborted || closing) break;
            buf = processSseBuffer(buf + (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")));
          }
        }
        if (buf.trim()) {
          processSseBuffer(`${buf}\n\n`);
        }
      } catch {
        // Closed / aborted cleanly.
      } finally {
        try {
          reader?.releaseLock?.();
        } catch {}
        const current = sseStreams.get(streamKey);
        if (current?.controller === controller) {
          sseStreams.delete(streamKey);
        }
        if (!closing && !controller.signal.aborted) {
          for (const run of Array.from(activeRunsByTaskId.values())) {
            if (!run.settled && run.baseUrl === cleanUrl) {
              void reconcileRun(run);
            }
          }
          ensureWatchdog();
        }
      }
    })();
  }

  async function openSseStream(streamKey, cleanUrl, url, extraHeaders = {}, isGlobal = false, cwd = "") {
    const controller = new AbortController();
    let res;
    try {
      res = await runFetch(url, {
        method: "GET",
        headers: { accept: "text/event-stream", ...buildAuthHeaders(env), ...extraHeaders },
        signal: controller.signal,
      });
    } catch {
      return { ok: false, status: 0, wrongContentType: false };
    }
    const contentType = String(res?.headers?.get?.("content-type") || "").toLowerCase();
    const isEventStream = !contentType || contentType.includes("text/event-stream");
    if (!res?.ok || !res.body || !isEventStream) {
      try {
        await res?.body?.cancel?.();
      } catch {}
      controller.abort();
      return { ok: false, status: Number(res?.status || 0), wrongContentType: Boolean(res?.ok && !isEventStream) };
    }
    lastSseBaseUrl = cleanUrl;
    const entry = { key: streamKey, baseUrl: cleanUrl, cwd, isGlobal, controller, task: null };
    sseStreams.set(streamKey, entry);
    entry.task = startSseReader({ streamKey, cleanUrl, controller, res });
    return { ok: true, status: Number(res.status || 200), wrongContentType: false };
  }

  async function ensureEventStream(baseUrl, cwd = "") {
    const cleanUrl = String(baseUrl || "").replace(/\/+$/, "");
    const cleanCwd = String(cwd || "").trim();
    if (!cleanUrl || closing) return false;

    const globalKey = `${cleanUrl}::global`;
    const existingGlobal = sseStreams.get(globalKey);
    if (existingGlobal && !existingGlobal.controller.signal.aborted) {
      return true;
    }

    if (!globalEventUnsupportedUrls.has(cleanUrl)) {
      const globalRes = await openSseStream(globalKey, cleanUrl, `${cleanUrl}/global/event`, {}, true, "");
      if (globalRes.ok) {
        return true;
      }
      if (
        globalRes.wrongContentType ||
        globalRes.status === 404 ||
        globalRes.status === 405 ||
        globalRes.status === 501
      ) {
        globalEventUnsupportedUrls.add(cleanUrl);
      }
    }

    const dirKey = `${cleanUrl}::dir::${normalizeDirKey(cleanCwd)}`;
    const existingDir = sseStreams.get(dirKey);
    if (existingDir && !existingDir.controller.signal.aborted) {
      return true;
    }

    const dirQuery = cleanCwd ? `?directory=${encodeURIComponent(cleanCwd)}` : "";
    const extraHeaders = openCodeDirectoryHeaders(cleanCwd, directoryHeader);
    const dirRes = await openSseStream(dirKey, cleanUrl, `${cleanUrl}/event${dirQuery}`, extraHeaders, false, cleanCwd);
    return dirRes.ok;
  }

  async function ensureServer({ bin, cwd, env: envOverride = null }) {
    if (closing) throw new Error(`${label} RPC runtime is closed.`);
    const envKey = resolveServerEnvKey(envOverride);
    const existingServer = managedServers.get(envKey);
    if (existingServer && !existingServer.exited && existingServer.baseUrl) {
      return existingServer.baseUrl;
    }
    const existingPromise = serverStartPromises.get(envKey);
    if (existingPromise) return await existingPromise;

    const effectiveEnv =
      envOverride && typeof envOverride === "object"
        ? { ...(env || {}), ...envOverride }
        : env;
    const startPromise = (async () => {
      const resolved = resolveCliInvocation(bin, serverServeArgs, childEnvironment(effectiveEnv));
      const spawnFn =
        typeof spawnServer === "function"
          ? spawnServer
          : ({ command, args, cwd: scwd, env: senv }) =>
              spawn(command, args, {
                cwd: scwd,
                shell: false,
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
                env: senv,
              });
      const child = spawnFn({ command: resolved.bin, args: resolved.args, cwd: cwd || homeDir, env: resolved.env });
      const state = { baseUrl: "", child, exited: false };

      const baseUrl = await new Promise((resolve, reject) => {
        let settled = false;
        let combined = "";
        const finish = (err, url) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(url);
        };
        const timer = setTimeout(() => {
          finish(new Error(`Timed out starting ${label} persistent serve process.`));
        }, SERVER_START_TIMEOUT_MS);
        timer.unref?.();

        const inspectChunk = (chunk) => {
          combined += String(chunk || "");
          const match = combined.match(URL_LINE_RE);
          if (match) {
            finish(null, match[1].replace(/\/+$/, ""));
          }
        };
        child.stdout?.on("data", inspectChunk);
        child.stderr?.on("data", inspectChunk);
        child.once("error", (err) => {
          state.exited = true;
          finish(err instanceof Error ? err : new Error(String(err)));
        });
        child.once("exit", (code) => {
          state.exited = true;
          if (!settled) {
            finish(new Error(`${label} serve exited (${code ?? "null"}): ${sanitizeSensitiveText(combined).slice(0, 300)}`));
          } else {
            if (managedServers.get(envKey) === state) {
              managedServers.delete(envKey);
            }
            if (state.baseUrl) {
              const exitMsg = `${label} serve exited unexpectedly (${code ?? "null"})`;
              for (const run of Array.from(activeRunsByTaskId.values())) {
                if (!run.settled && run.baseUrl === state.baseUrl) {
                  finishRun(run, {
                    status: "failed",
                    statusMessage: exitMsg,
                    error: { code: -32000, message: exitMsg },
                  });
                }
              }
            }
          }
        });
      });

      state.baseUrl = baseUrl;
      managedServers.set(envKey, state);
      return baseUrl;
    })().finally(() => {
      serverStartPromises.delete(envKey);
    });

    serverStartPromises.set(envKey, startPromise);
    return await startPromise;
  }

  async function dispatchPrompt({
    baseUrl,
    sessionId = "",
    prompt,
    title = "",
    cwd = "",
    model = "",
    mode = "",
    deliveryMode = "auto",
    taskId = "",
    store = null,
    bin = "",
  } = {}) {
    const cleanUrl = String(baseUrl || "").replace(/\/+$/, "");
    const cleanMode = String(mode || "").trim();
    const dirQuery = cwd ? `?directory=${encodeURIComponent(cwd)}` : "";
    const headers = {
      "content-type": "application/json",
      accept: "application/json",
      ...buildAuthHeaders(env),
      ...openCodeDirectoryHeaders(cwd, directoryHeader),
    };

    let sid = String(sessionId || "").trim();
    if (!sid) {
      const createRes = await runFetch(`${cleanUrl}/session${dirQuery}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...(title ? { title } : {}),
          ...(cwd ? { directory: cwd } : {}),
        }),
      });
      if (!createRes.ok) {
        throw new Error(`${label} session create failed (HTTP ${createRes.status}).`);
      }
      const created = await createRes.json().catch(() => ({}));
      sid = String(created?.id || created?.sessionID || created?.data?.id || created?.data?.sessionID || "").trim();
      if (!sid) {
        throw new Error(`${label} session create did not return session id.`);
      }
    }

    const diskLogger =
      taskId && store
        ? createTaskDiskLogger({
            taskId,
            bin: bin || cleanUrl,
            args: ["serve", "sse"],
            cwd: cwd || homeDir,
            store,
            homeDir,
            transport,
          })
        : null;
    const matchedServer = findServerByUrl(cleanUrl);
    diskLogger?.logStart?.({ pid: matchedServer?.child?.pid || null });

    const existingRun = sid ? activeRunsBySessionId.get(sid) : null;
    if (existingRun && cleanMode) {
      existingRun.permissionMode = cleanMode;
    }
    const ocModelObj = extractOpenCodeModel(model);
    const body = JSON.stringify({
      parts: [{ type: "text", text: prompt }],
      ...(ocModelObj ? { model: ocModelObj } : {}),
      ...(cleanMode === "plan" ? { agent: "plan" } : {}),
    });

    if (existingRun && !existingRun.settled && deliveryMode !== "queue") {
      let msgRes = await runFetch(`${cleanUrl}/session/${encodeURIComponent(sid)}/prompt_async${dirQuery}`, {
        method: "POST",
        headers,
        body,
      });
      if (msgRes.status === 404 || msgRes.status === 405) {
        msgRes = await runFetch(`${cleanUrl}/session/${encodeURIComponent(sid)}/message${dirQuery}`, {
          method: "POST",
          headers,
          body,
        });
      }
      if (!msgRes.ok) {
        const errText = sanitizeSensitiveText(await msgRes.text().catch(() => "")).slice(0, 300);
        throw new Error(errText || `${label} steer prompt failed (HTTP ${msgRes.status}).`);
      }
      if (store && taskId) {
        store.updateTask(taskId, {
          sessionId: sid,
          pid: matchedServer?.child?.pid || null,
          status: "completed",
          statusMessage: `Steered active ${label} session (${sid.slice(0, 8)})`,
          transport,
          foregroundVisible: !matchedServer,
          remoteStopSupported: true,
          result: {
            summary: `Steered active ${label} turn on ${sid}.`,
            sessionId: sid,
            steered: true,
            steerStrategy: steerStrategyName,
            targetTaskId: existingRun.taskId,
          },
          ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
        });
      }
      diskLogger?.logExit?.({ code: 0, status: "completed" });
      return {
        sessionId: sid,
        targetTaskId: existingRun.taskId,
        status: "completed",
        statusMessage: `Steered ${label} session (${sid.slice(0, 8)})`,
        remoteStopSupported: true,
        transport,
        foregroundVisible: !matchedServer,
        delivered: true,
        steered: true,
        steerStrategy: steerStrategyName,
      };
    }

    let settleResolve = null;
    const settlePromise = new Promise((r) => {
      settleResolve = r;
    });
    const nowMs = Date.now();
    const run = {
      taskId: taskId || `${engine}_sse_${nowMs}`,
      sessionId: sid,
      baseUrl: cleanUrl,
      cwd,
      permissionMode: cleanMode || "default",
      store,
      diskLogger,
      outputText: "",
      partLengths: new Map(),
      startedAtMs: nowMs,
      lastActivityAtMs: nowMs,
      completionGraceTimer: null,
      reconcileInFlight: null,
      sawTerminalMessage: false,
      terminalErrorMessage: "",
      settled: false,
      settleResolve,
      settlePromise,
    };
    activeRunsByTaskId.set(run.taskId, run);
    activeRunsBySessionId.set(sid, run);

    await ensureEventStream(cleanUrl, cwd);

    if (store && taskId) {
      store.updateTask(taskId, {
        sessionId: sid,
        pid: matchedServer?.child?.pid || null,
        status: "working",
        statusMessage: `${label} SSE session active (${sid.slice(0, 8)})`,
        transport,
        foregroundVisible: !matchedServer,
        remoteStopSupported: true,
        ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
      });
    }

    let usedSyncMessageEndpoint = false;
    let msgRes = await runFetch(`${cleanUrl}/session/${encodeURIComponent(sid)}/prompt_async${dirQuery}`, {
      method: "POST",
      headers,
      body,
    });
    if (msgRes.status === 404 || msgRes.status === 405) {
      usedSyncMessageEndpoint = true;
      msgRes = await runFetch(`${cleanUrl}/session/${encodeURIComponent(sid)}/message${dirQuery}`, {
        method: "POST",
        headers,
        body,
      });
    }
    if (!msgRes.ok) {
      const errText = sanitizeSensitiveText(await msgRes.text().catch(() => "")).slice(0, 300);
      finishRun(run, {
        status: "failed",
        statusMessage: errText || `${label} prompt failed (HTTP ${msgRes.status})`,
        error: { code: -32000, message: errText || `${label} HTTP ${msgRes.status}` },
      });
      throw new Error(errText || `${label} prompt failed (HTTP ${msgRes.status}).`);
    }

    if (usedSyncMessageEndpoint && !run.settled) {
      const syncData = await msgRes.json().catch(() => null);
      const parsed = summarizeSessionMessage(syncData);
      if (parsed?.text && !sanitizeSensitiveText(run.outputText || "").trim()) {
        appendRunText(run, parsed.text);
      }
      if (parsed?.errorMessage && !sanitizeSensitiveText(run.outputText || "").trim()) {
        finishRun(run, {
          status: "failed",
          statusMessage: parsed.errorMessage,
          error: { code: -32000, message: parsed.errorMessage },
        });
      } else if (parsed?.isTerminal || parsed?.text || sanitizeSensitiveText(run.outputText || "").trim()) {
        finishRun(run, {
          status: "completed",
          statusMessage: `${label} session completed`,
        });
      }
    }

    if (!run.settled) {
      ensureWatchdog();
    }

    const finalTaskStatus = run.settled ? store?.getTask?.(run.taskId)?.status || "completed" : "working";
    return {
      sessionId: sid,
      status: finalTaskStatus,
      statusMessage:
        finalTaskStatus === "completed"
          ? `${label} session completed`
          : finalTaskStatus === "failed"
          ? store?.getTask?.(run.taskId)?.statusMessage || `${label} session failed`
          : `${label} session active (${sid.slice(0, 8)})`,
      remoteStopSupported: true,
      transport,
      foregroundVisible: !matchedServer,
      delivered: true,
    };
  }

  function hasActiveSession(sessionId = "") {
    const clean = String(sessionId || "").trim();
    if (!clean) return false;
    const run = activeRunsBySessionId.get(clean);
    return Boolean(run && !run.settled);
  }

  async function getSessionStatus(sessionId = "", { baseUrl = "", cwd = "" } = {}) {
    const cleanSid = String(sessionId || "").trim();
    if (!cleanSid) return { status: "idle", busy: false, waiting: false };
    for (const item of pendingPermissions.values()) {
      if (item.sessionId === cleanSid) {
        return {
          status: "waiting",
          busy: true,
          waiting: true,
          taskId: item.taskId,
          reason: `${label} waiting for permission reply`,
        };
      }
    }
    const run = activeRunsBySessionId.get(cleanSid);
    if (run && !run.settled) {
      if (Date.now() - run.lastActivityAtMs >= WATCHDOG_INTERVAL_MS || !hasLiveEventStream(run.baseUrl, run.cwd)) {
        await reconcileRun(run);
      }
      if (!run.settled) {
        return {
          status: "busy",
          busy: true,
          waiting: false,
          taskId: run.taskId,
          reason: `${label} SSE turn active`,
        };
      }
    }
    const cleanUrl = String(baseUrl || lastSseBaseUrl || pickAnyActiveServerUrl() || "").replace(/\/+$/, "");
    if (cleanUrl) {
      const statusRes = await queryServerSessionBusy(cleanUrl, cleanSid, cwd);
      if (statusRes.ok && statusRes.busy === true) {
        return { status: "busy", busy: true, waiting: false, reason: `${label} server status=${statusRes.statusType}` };
      }
    }
    return { status: "idle", busy: false, waiting: false };
  }

  async function reconcileTask(task, { baseUrl = "" } = {}) {
    if (!task || typeof task !== "object") return null;
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
      return null;
    }
    if (task.taskId && pendingPermissions.has(task.taskId)) {
      return null;
    }
    const sid = String(task.sessionId || "").trim();
    const run =
      (task.taskId ? activeRunsByTaskId.get(task.taskId) : null) ||
      (sid ? activeRunsBySessionId.get(sid) : null);
    if (run && !run.settled) {
      await reconcileRun(run);
      return null;
    }
    if (!sid) return null;

    const cleanUrl = String(baseUrl || lastSseBaseUrl || pickAnyActiveServerUrl() || "").replace(/\/+$/, "");
    if (!cleanUrl) return null;
    const effectiveCwd = String(task.cwd || "").trim();
    const statusRes = await queryServerSessionBusy(cleanUrl, sid, effectiveCwd);
    if (statusRes.ok && statusRes.busy === true) {
      return null;
    }

    const startedAtMs = Date.parse(task.createdAt || task.lastUpdatedAt || "") || 0;
    const msgRes = await fetchLatestSessionMessages(cleanUrl, sid, effectiveCwd, 6);
    if (msgRes.ok) {
      const completed = findCompletedTurnMessage(msgRes.messages, startedAtMs);
      if (completed) {
        if (completed.errorMessage && !completed.text) {
          return {
            status: "failed",
            statusMessage: completed.errorMessage,
            inputRequests: {},
            sessionId: sid,
            error: { code: -32000, message: completed.errorMessage },
          };
        }
        if (completed.isTerminal) {
          const summary = sanitizeSensitiveText(completed.text || "").trim() || `${label} turn completed.`;
          return {
            status: "completed",
            statusMessage: `${label} session completed`,
            inputRequests: {},
            sessionId: sid,
            result: { summary, sessionId: sid },
          };
        }
      }
    }

    const updatedAtMs = Date.parse(task.lastUpdatedAt || task.createdAt || "") || 0;
    if (statusRes.ok && statusRes.busy === false && updatedAtMs > 0 && Date.now() - updatedAtMs >= ORPHAN_IDLE_MIN_AGE_MS) {
      return {
        status: "completed",
        statusMessage: `${label} session idle (reconciled)`,
        inputRequests: {},
        sessionId: sid,
        result: { summary: `${label} session is idle.`, sessionId: sid },
      };
    }

    return null;
  }

  async function respondToPermission({ taskId = "", sessionId = "", requestId = "", allow = false } = {}) {
    let pending = taskId ? pendingPermissions.get(taskId) : null;
    if (!pending && (sessionId || requestId)) {
      for (const item of pendingPermissions.values()) {
        if ((requestId && item.requestId === requestId) || (sessionId && item.sessionId === sessionId)) {
          pending = item;
          break;
        }
      }
    }
    if (!pending) return { ok: false, error: `No pending ${label} permission request.` };
    pendingPermissions.delete(pending.taskId);

    const dirQuery = pending.cwd ? `?directory=${encodeURIComponent(pending.cwd)}` : "";
    const reply = allow ? "once" : "reject";
    let res = await runFetch(`${pending.baseUrl}/permission/${encodeURIComponent(pending.requestId)}/reply${dirQuery}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...buildAuthHeaders(env) },
      body: JSON.stringify({ reply }),
    });
    if (res.status === 404 || res.status === 405) {
      res = await runFetch(
        `${pending.baseUrl}/session/${encodeURIComponent(pending.sessionId)}/permissions/${encodeURIComponent(pending.requestId)}${dirQuery}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", ...buildAuthHeaders(env) },
          body: JSON.stringify({ response: reply }),
        }
      );
    }

    const run = activeRunsByTaskId.get(pending.taskId);
    if (run && !run.settled && run.store) {
      run.lastActivityAtMs = Date.now();
      run.store.updateTask(run.taskId, {
        status: "working",
        statusMessage: allow ? `Permission granted; continuing ${label} turn` : "Permission denied",
        inputRequests: {},
      });
    }
    return {
      ok: Boolean(res?.ok),
      taskId: pending.taskId,
      requestId: pending.requestId,
      allow: Boolean(allow),
    };
  }

  async function abortTurn({ taskId = "", sessionId = "", baseUrl = "", cwd = "" } = {}, reason = "Cancelled by caller") {
    let run = taskId ? activeRunsByTaskId.get(taskId) : null;
    if (!run && sessionId) run = activeRunsBySessionId.get(sessionId) || null;
    const sid = run?.sessionId || sessionId || "";
    const pending =
      (taskId ? pendingPermissions.get(taskId) : null) ||
      (sid ? Array.from(pendingPermissions.values()).find((p) => p.sessionId === sid) : null);
    if (pending) {
      pendingPermissions.delete(pending.taskId);
    }
    const cleanUrl = String(run?.baseUrl || baseUrl || lastSseBaseUrl || pickAnyActiveServerUrl() || "").replace(/\/+$/, "");
    const effectiveCwd = run?.cwd || cwd || "";
    const dirQuery = effectiveCwd ? `?directory=${encodeURIComponent(effectiveCwd)}` : "";
    let aborted = false;
    if (cleanUrl && sid) {
      const res = await runFetch(`${cleanUrl}/session/${encodeURIComponent(sid)}/abort${dirQuery}`, {
        method: "POST",
        headers: {
          accept: "application/json",
          ...buildAuthHeaders(env),
          ...openCodeDirectoryHeaders(effectiveCwd, directoryHeader),
        },
      }).catch(() => null);
      aborted = Boolean(res?.ok || res);
    }
    if (run && !run.settled) {
      if (run.settlePromise) {
        await Promise.race([run.settlePromise, new Promise((r) => setTimeout(r, 1500))]);
      }
      finishRun(run, { status: "cancelled", statusMessage: reason });
    }
    return { ok: Boolean(sid && (aborted || run)), processKilled: Boolean(sid && (aborted || run)), remoteStopSupported: true, transport };
  }

  async function close() {
    closing = true;
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    for (const run of Array.from(activeRunsByTaskId.values())) {
      finishRun(run, { status: "cancelled", statusMessage: "Provider closed" });
    }
    pendingPermissions.clear();
    const streams = Array.from(sseStreams.values());
    sseStreams.clear();
    for (const entry of streams) {
      try {
        entry.controller.abort();
      } catch {}
    }
    for (const entry of streams) {
      if (entry.task) {
        await entry.task.catch(() => {});
      }
    }
    for (const srv of Array.from(managedServers.values())) {
      if (srv?.child?.pid && !srv.exited) {
        await killProcessTree(srv.child.pid).catch(() => {});
      }
    }
    managedServers.clear();
    serverStartPromises.clear();
  }

  return {
    setApprovalHandler,
    getManagedUrl(envOverride = null) {
      const state = managedServers.get(resolveServerEnvKey(envOverride));
      return state && !state.exited ? state.baseUrl : "";
    },
    ensureServer,
    ensureEventStream,
    dispatchPrompt,
    hasActiveSession,
    getSessionStatus,
    reconcileTask,
    respondToPermission,
    abortTurn,
    close,
  };
}
