import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { AgentStore, DEFAULT_TASK_TTL_MS, TERMINAL_TASK_STATUSES, isResultVerificationOnlyTask } from "./store.js";
import { detectQuotaSignal, exhaustedQuotaForModel, formatQuotaSystemMessage } from "./quota-signal.js";

export function markTaskResultUnverified(store, task, reason = "") {
  if (!task?.taskId) return task;
  const current = store.getTask(task.taskId);
  if (!current || current.status !== "working") return current;
  const message = reason || "同一会话中的其他任务已结束，但无法确认此任务的结果。请检查会话后报告此任务的结果。";
  store.appendTaskOutput(task.taskId, `\n[system] ${message}\n`);
  return store.updateTask(task.taskId, {
    status: "input_required",
    statusMessage: message,
    pid: null,
    inputRequests: { result_verification: { kind: "result_verification", requestId: randomUUID(), taskId: task.taskId, summary: message } },
  });
}
import {
  createOrRegisterAgentProject,
  discoverAgentProjects,
  normalizeProjectPathKey,
  resolveProjectTarget,
} from "./projects.js";
import { createDefaultProviders, isPidAlive, isUuid } from "./providers.js";
import {
  applyAvailabilityToProbe,
  createStructuredError,
  evaluateEngineAvailability,
  findExecutableOnPath,
} from "./availability.js";
import { launchAgentEngine, normalizeAgentIdleStopMinutes, stopAgentEngine } from "./launch.js";
import { detectAcpAgent, enrichProbeWithAcp, getAcpAgentAliasMap } from "./acp-registry.js";
import { AcpTaskManager, parsePermissionReplyMessage } from "./acp-runner.js";
import {
  resolveEngineDefaultEffortOverride,
  resolveEngineDefaultModelOverride,
} from "./model-catalog.js";
import { resolveAcpDispatchModeAndPolicy } from "./permission-modes.js";
import { readTaskLogTail } from "./task-log.js";
import {
  WORKFLOW_PRESETS,
  buildWorkflowPresetInstruction,
  normalizeWorkflowPresetId,
  parseSlashPresetCommand,
} from "./workflow-presets.js";
import {
  formatSteerFallbackHint,
  normalizeDeliveryMode,
  resolveSessionControlCapabilities,
  waitForSessionSettled,
} from "./session-control.js";
import { deliverEngineInboxMessage, readArmedEngineSession } from "./zcode-inbox.js";
import {
  scanAccioSessions,
  scanAntigravitySessions,
  scanClaudeSessions,
  scanCodexSessions,
  scanCoPawSessions,
  scanCursorSessions,
  scanDoubaoSessions,
  scanDshSessions,
  scanFactorySessions,
  scanGeminiSessions,
  scanHermesSessions,
  scanMiMoSessions,
  scanMoonClawSessions,
  scanOpenClawSessions,
  scanOpenCodeSessions,
  scanPiSessions,
  scanQoderSessions,
  scanSessionIdsByEngine,
  scanWorkBuddySessions,
  scanZCodeSessions,
} from "../ui/sessions.js";
import { isCursorCloudAgentId, parseCursorDeepLink } from "../ui/sessions/cursor.js";
import { createQuotaService, DEFAULT_AGENT_LIST_QUOTA_WAIT_MS } from "../ui/engine-quota.js";

const ENGINE_ALIASES = new Map([
  ...getAcpAgentAliasMap().entries(),
  ["dsh", "dsh"],
  ["mimo", "mimo"],
  ["mimocode", "mimo"],
  ["mimo-code", "mimo"],
  ["mimo-cli", "mimo"],
  ["windsurf", "windsurf"],
  ["zcode", "zcode"],
  ["pi", "pi"],
  ["accio", "accio"],
  ["ali-accio", "accio"],
  ["alibaba-accio", "accio"],
  ["factory", "factory-droid"],
  ["factory-desktop", "factory-droid"],
  ["moltbot", "openclaw"],
  ["clawdbot", "openclaw"],
  ["moonsuite", "moonclaw"],
  ["mooncode", "moonclaw"],
  ["autoclaw", "autoclaw"],
  ["qclaw", "qclaw"],
  ["lobsterai", "lobsterai"],
  ["easyclaw", "easyclaw"],
  ["maxclaw", "maxclaw"],
  ["kimiclaw", "kimiclaw"],
  ["arkclaw", "arkclaw"],
  ["cherrystudio", "cherrystudio"],
  ["cherry-studio", "cherrystudio"],
  ["grokbot", "grokbot"],
  ["grok-bot", "grokbot"],
  ["grokbuild", "cursor"],
  ["grok-build", "cursor"],
  ["grok_build", "cursor"],
  ["grok build", "cursor"],
  ["cursor-cloud", "cursor"],
  ["roo", "roo"],
  ["roo-code", "roo"],
  ["openhands", "openhands"],
]);

const ENGINE_NAMES = new Set(ENGINE_ALIASES.values());

export function normalizeEngineName(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return ENGINE_ALIASES.get(key) || key;
}

export function formatShortAgentId(engine, sessionId) {
  const normEngine = normalizeEngineName(engine);
  const sid = String(sessionId || "").trim();
  const prefix = normEngine === "antigravity" ? "ag" : normEngine;
  if (!sid) return prefix;
  const shortSource = normEngine === "dsh" && sid.startsWith("session-") ? sid.slice("session-".length) : sid;
  return `${prefix}:${shortSource.slice(0, 8)}`;
}

function isHexOrUuidPrefix(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean || isUuid(clean)) return false;
  return (
    /^[0-9a-f]{4,31}$/i.test(clean) ||
    /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}){1,4}(?:-[0-9a-f]{0,11})?$/i.test(clean)
  );
}

function isCanonicalCandidateSessionId(engine, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return false;
  const normEngine = normalizeEngineName(engine);
  if (normEngine === "antigravity") return isUuid(sid);
  if (normEngine === "dsh") {
    if (/^session-$/i.test(sid)) return false;
    const body = /^session-/i.test(sid) ? sid.slice("session-".length) : sid;
    return Boolean(body) && !isHexOrUuidPrefix(body);
  }
  if (normEngine === "cursor") {
    if (/^bc-$/i.test(sid)) return false;
    if (/^bc-/i.test(sid)) {
      const body = sid.slice(3);
      return Boolean(body) && !isHexOrUuidPrefix(body);
    }
    return !isHexOrUuidPrefix(sid);
  }
  if (normEngine === "opencode" || normEngine === "mimo" || normEngine === "zcode") {
    return !isHexOrUuidPrefix(sid) && !/^ses_[0-9a-z]{4}$/i.test(sid) && !/^ses_[0-9a-f]{4,12}$/i.test(sid);
  }
  if (normEngine === "doubao") {
    return /^[1-9]\d{8,}$/.test(sid) || /^conversation-[1-9]\d{8,}$/i.test(sid) || isUuid(sid);
  }
  return !isHexOrUuidPrefix(sid);
}

function isShortOrInvalidSessionId(engine, rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return true;
  const normEngine = normalizeEngineName(engine);
  if (normEngine === "antigravity") return !isUuid(clean);
  if (normEngine === "dsh") {
    if (/^session-$/i.test(clean)) return true;
    if (/^session-/i.test(clean)) {
      const body = clean.slice("session-".length);
      return !isUuid(body) && (isHexOrUuidPrefix(body) || body.length < 12);
    }
    return isHexOrUuidPrefix(clean);
  }
  if (normEngine === "cursor") {
    if (/^bc-$/i.test(clean)) return true;
    if (/^bc-/i.test(clean)) {
      const body = clean.slice(3);
      return !isUuid(body) && (isHexOrUuidPrefix(body) || body.length < 12);
    }
    return isHexOrUuidPrefix(clean);
  }
  if (normEngine === "opencode" || normEngine === "mimo" || normEngine === "zcode") {
    return isHexOrUuidPrefix(clean) || /^ses_[0-9a-z]{4}$/i.test(clean) || /^ses_[0-9a-f]{4,12}$/i.test(clean);
  }
  if (normEngine === "doubao") {
    return !(/^[1-9]\d{8,}$/.test(clean) || /^conversation-[1-9]\d{8,}$/i.test(clean) || isUuid(clean));
  }
  return isHexOrUuidPrefix(clean);
}

function looksLikeBareShortSessionId(rawTarget) {
  const clean = String(rawTarget || "").trim();
  if (!clean || isUuid(clean) || isCursorCloudAgentId(clean)) return false;
  return (
    /^[0-9a-f]{6,31}$/i.test(clean) ||
    /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}){1,4}(?:-[0-9a-f]{0,11})?$/i.test(clean) ||
    /^ses_[0-9a-z]{4}$/i.test(clean) ||
    /^ses_[0-9a-f]{4,12}$/i.test(clean) ||
    /^session-[0-9a-f]{4,35}(?:-[0-9a-f-]{0,31})?$/i.test(clean) ||
    /^bc-[0-9a-f]{4,35}(?:-[0-9a-f-]{0,31})?$/i.test(clean)
  );
}

export function parseEngineSessionTarget(rawTarget) {
  const text = String(rawTarget || "").trim();
  const cursorLink = parseCursorDeepLink(text);
  if (cursorLink) {
    return {
      engine: "cursor",
      sessionId: cursorLink.sessionId,
      kind: cursorLink.kind,
      deeplink: cursorLink.deeplink,
    };
  }
  const idx = text.indexOf(":");
  if (idx <= 0) return null;
  const prefix = text.slice(0, idx).trim().toLowerCase();
  const sessionId = text.slice(idx + 1).trim();
  const canonical = ENGINE_ALIASES.get(prefix);
  if (!canonical || !sessionId) return null;
  return { engine: canonical, sessionId };
}

function resolveCallerOrigin({ from_agent = "", from_session = "", reply_to = "" } = {}, caller = null) {
  const rawFrom = String(from_agent || "").trim();
  const rawSession = String(from_session || "").trim();
  const rawReplyTo = String(reply_to || "").trim();
  const callerId = String(caller?.id || "").trim();
  const callerSession = String(caller?.sessionId || "").trim();
  const resolvedFromAgent = rawFrom || callerId;
  const resolvedFromSession = rawSession || callerSession;
  const resolvedSender =
    resolvedFromAgent && resolvedFromSession && !resolvedFromAgent.includes(resolvedFromSession)
      ? `${resolvedFromAgent} (session: ${resolvedFromSession})`
      : resolvedFromAgent || resolvedFromSession;
  return {
    resolvedFromAgent,
    resolvedFromSession,
    resolvedSender,
    resolvedReplyTo: rawReplyTo,
  };
}

function formatTaskDeliveryHeader(taskId, sender, replyTo) {
  return `[Task ${taskId}${sender ? ` | from: ${sender}` : ""}${replyTo ? ` | reply_to: ${replyTo}` : ""}]`;
}

function formatCuaMcpCallbackHint({ taskId = "", replyTo = "" } = {}) {
  if (replyTo) {
    const taskArg = taskId ? `, task_id="${taskId}"` : "";
    return `\n[LocalMCP MCP 回传指引: 若当前环境已接入本机 LocalMCP 工具，请优先选用稳定版通道（名称含 Stable / stable / 稳定 的连接器，避免日常版本更新触发重新点授权；未单独配置稳定版时再用常规 @LocalMCP）直接调用 agent_notify(to_agent="${replyTo}"${taskArg}, message="<你的回复内容>") 将回复实时推回发起方会话]`;
  }
  if (taskId) {
    return `\n[LocalMCP MCP 回传指引: 若当前环境已接入本机 LocalMCP 工具，完成后请优先选用稳定版通道（名称含 Stable / stable / 稳定 的连接器，未配置时再用常规 @LocalMCP）调用 agent_result(task_id="${taskId}", action="complete", result_text="<你的回复内容>") 回传结果]`;
  }
  return "";
}

function buildSessionQueueKey(engine, sessionId = "", agentId = "") {
  const normEngine = normalizeEngineName(engine);
  const cleanSid = String(sessionId || "").trim();
  if (normEngine && cleanSid) {
    return `session:${normEngine}:${cleanSid.toLowerCase()}`;
  }
  const cleanAgent = String(agentId || "").trim().toLowerCase();
  return cleanAgent ? `agent:${cleanAgent}` : "";
}

function getTaskQueueKey(task) {
  if (!task || typeof task !== "object") return "";
  if (task.queuedDispatch?.queueKey) return String(task.queuedDispatch.queueKey);
  if (task.sessionId) return buildSessionQueueKey(task.engine, task.sessionId);
  if (task.targetAgent) return buildSessionQueueKey(task.engine, "", task.targetAgent);
  return "";
}

function hasApprovalRequestPayload(task) {
  const reqs = task?.inputRequests;
  if (!reqs || typeof reqs !== "object") return false;
  return Boolean(reqs.acp_permission || reqs.dsh_approval || reqs.approval);
}

function formatTaskUiStatus(task) {
  if (!task) return "idle";
  if (task.status === "input_required") {
    return hasApprovalRequestPayload(task) ? "waiting_approval" : "waiting";
  }
  if (task.status === "queued") return "queued";
  if (task.status === "working") return "busy";
  return "idle";
}

function extractApprovalDetails(task, overrideApproval = null) {
  const reqs = task?.inputRequests && typeof task.inputRequests === "object" ? task.inputRequests : {};
  const acp = overrideApproval || reqs.acp_permission || null;
  const dsh = reqs.dsh_approval || null;
  const genApproval = reqs.approval || null;
  const ask = reqs.ask_question || null;
  const targetLabel = task?.sessionId
    ? `${normalizeEngineName(task.engine)}:${task.sessionId}`
    : task?.targetAgent || task?.engine || "";

  if (acp) {
    const requestId = String(acp.requestId || "").trim();
    const command = String(acp.command || "").trim();
    const locations = Array.isArray(acp.locations) ? acp.locations.filter(Boolean) : [];
    const options = Array.isArray(acp.options) ? acp.options : [];
    const title = String(acp.title || "ACP permission requested").trim();
    const summary = command ? `${title} (${command})` : title;
    const optsList = options.map((o) => o?.optionId || o).filter(Boolean);
    const optStr = optsList.length ? ` | options: ${optsList.join(", ")}` : "";
    return {
      waitingType: "waiting_approval",
      kind: String(acp.kind || "approval"),
      requestId,
      command,
      locations,
      options,
      summary,
      guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="allow"|"deny"${optsList.length ? `|"${optsList[0]}"` : ""}) to respond${optStr}, or agent_result(task_id="${task.taskId}", action="cancel") to abort.`,
    };
  }

  if (dsh) {
    const requestId = String(dsh.requestId || "").trim();
    const command = String(dsh.command || "").trim();
    const options = Array.isArray(dsh.options) ? dsh.options : [];
    const summary = String(dsh.summary || dsh.toolName || task?.statusMessage || "DSH waiting for approval").trim();
    return {
      waitingType: "waiting_approval",
      kind: String(dsh.kind || "approval"),
      requestId,
      command,
      locations: [],
      options,
      summary,
      guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="<approval or reply>") to respond, or agent_result(task_id="${task.taskId}", action="cancel") to abort.`,
    };
  }

  if (genApproval) {
    const requestId = String(genApproval.requestId || "").trim();
    const command = String(genApproval.command || "").trim();
    const summary = String(genApproval.summary || genApproval.toolName || task?.statusMessage || "Waiting for approval").trim();
    return {
      waitingType: "waiting_approval",
      kind: String(genApproval.kind || "approval"),
      requestId,
      command,
      locations: [],
      options: Array.isArray(genApproval.options) ? genApproval.options : [],
      summary,
      guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="<approval or reply>") to respond, or agent_result(task_id="${task.taskId}", action="cancel") to abort.`,
    };
  }

  const fallbackReq = ask || Object.values(reqs)[0] || {};
  const requestId = String(fallbackReq?.requestId || "").trim();
  const summary = String(fallbackReq?.prompt || fallbackReq?.summary || task?.statusMessage || "Waiting for user input").trim();
  return {
    waitingType: "waiting",
    kind: String(fallbackReq?.kind || "question"),
    requestId,
    command: "",
    locations: [],
    options: [],
    summary,
    guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="<your answer>") to resume, or agent_result(task_id="${task.taskId}", action="cancel") to cancel.`,
  };
}

export class AgentHub {
  constructor({
    baseDir,
    resolveAllowedCwd,
    defaultCwd,
    getAllowedRoots,
    audit,
    providers,
    homeDir,
    env = process.env,
    config = null,
    acpClientFactory,
    quotaService = null,
    quotaWaitMs = DEFAULT_AGENT_LIST_QUOTA_WAIT_MS,
  } = {}) {
    this.store = new AgentStore(baseDir, { homeDir: this.homeDir });
    this.resolveAllowedCwd = resolveAllowedCwd || (async (p) => p || defaultCwd || process.cwd());
    this.defaultCwd = defaultCwd || process.cwd();
    this.getAllowedRoots =
      typeof getAllowedRoots === "function" ? getAllowedRoots : () => (this.defaultCwd ? [this.defaultCwd] : []);
    this.homeDir = homeDir || os.homedir();
    this.env = env || process.env;
    this.config = config;
    this.sessionSearcher = null;
    const effectiveEnv = this._getEffectiveEnv();
    this.acpManager = new AcpTaskManager({
      hub: this,
      config,
      env: effectiveEnv,
      homeDir: this.homeDir,
      ...(acpClientFactory ? { clientFactory: acpClientFactory } : {}),
    });
    const handleProviderApproval = (taskObj, pendingPerm) => {
      const currentTask = this.store.getTask(taskObj?.taskId || pendingPerm?.taskId) || taskObj;
      if (!currentTask?.taskId) return;
      this.deliverApprovalNotification(currentTask, {
        source: currentTask.engine || "rpc",
        approval: pendingPerm || currentTask.inputRequests?.acp_permission || null,
      });
      this.emitChange({
        type: "task_updated",
        taskId: currentTask.taskId,
        status: "input_required",
        pendingPermission: pendingPerm || currentTask.inputRequests?.acp_permission || null,
      });
    };
    this.providers =
      providers ||
      createDefaultProviders({
        env: effectiveEnv,
        config,
        homeDir: this.homeDir,
        acpManager: this.acpManager,
        onApprovalRequired: handleProviderApproval,
      });
    for (const provider of this.providers.values()) {
      provider?.setApprovalHandler?.(handleProviderApproval);
    }
    this.audit = audit || (async () => {});
    this.events = new EventEmitter();
    this.events.setMaxListeners(50);
    this._closing = false;
    this._sessionQueues = new Map();
    this._drainingKeys = new Set();
    this._inspectingTasks = new Set();
    this._inspectInFlight = new Map();
    this._approvalNotifiedKeys = new Map();
    this._activeTaskIds = new Set();
    this._monitorTimer = null;
    this._monitorTickInFlight = false;
    this._unsubStoreOutput = this.store.onOutputChunk(({ taskId, chunk }) => {
      try {
        const task = this.store.getTask(taskId);
        const sessionKey = task?.sessionId ? `${task.engine}:${task.sessionId}` : `task:${taskId}`;
        this.emitChange({
          type: "task_output_chunk",
          taskId,
          sessionId: sessionKey,
          deltaLen: String(chunk || "").length,
        });
      } catch {}
    });
    this._unsubTaskUpdate = this.store.onTaskUpdate(({ prev, task }) => {
      if (task?.taskId) {
        if (TERMINAL_TASK_STATUSES.has(task.status)) {
          this._activeTaskIds.delete(task.taskId);
          this._approvalNotifiedKeys.delete(task.taskId);
        } else if (task.status === "working" || task.status === "input_required" || task.status === "queued") {
          this._activeTaskIds.add(task.taskId);
        }
      }
      if (this._approvalNotifiedKeys.size > 500) {
        while (this._approvalNotifiedKeys.size > 400) {
          const oldest = this._approvalNotifiedKeys.keys().next().value;
          if (oldest === undefined) break;
          this._approvalNotifiedKeys.delete(oldest);
        }
      }
      this._handleStoreTaskUpdate(prev, task);
    });
    this._probeCache = { at: 0, value: null };
    this._launchInFlight = new Map();
    this._launchTimers = new Set();
    this._remoteLaunched = new Map();
    this._idleAutoStopMinutes = 0;
    this._idleSweepTimer = null;
    this._engineLastActivityResolver = null;
    this._sessionIndex = new Map();
    this.roomService = null;
    this.quotaWaitMs = quotaWaitMs;
    this.quotaService =
      quotaService ||
      createQuotaService({
        homeDir: this.homeDir,
        env: effectiveEnv,
        getEnv: () => this._getEffectiveEnv(),
        getProbes: () => this.probeEngines(),
        getDisabledEngines: () => this.config?.state?.disabledSessionEngines || [],
        isAgentsAllowed: () => this.config?.state?.allowAgents !== false,
        autoStart: false,
      });
    this.reconcileStaleTasks({ atStartup: true });
  }

  async respondToAcpPermission({ taskId = "", sessionId = "", requestId = "", optionId = "", allow, cancelled = false, responses = null } = {}) {
    const acpRes = this.acpManager.respondToPermission({
      taskId,
      sessionId,
      requestId,
      optionId,
      allow,
      cancelled,
    });
    if (acpRes?.ok) return acpRes;

    const targetTask = taskId
      ? this.store.getTask(taskId)
      : sessionId
      ? this.store
          .listTasks({ limit: 50 })
          .find((t) => t.status === "input_required" && (t.sessionId === sessionId || `${t.engine}:${t.sessionId}` === sessionId))
      : null;
    const provider = targetTask?.engine ? this.providers.get(normalizeEngineName(targetTask.engine)) : null;
    if (typeof provider?.respondToPermission === "function") {
      const res = await provider.respondToPermission({
        taskId: targetTask?.taskId || taskId,
        sessionId: targetTask?.sessionId || sessionId,
        requestId,
        optionId,
        allow,
        cancelled,
        responses,
      });
      if (res?.ok) return res;
    }
    return acpRes;
  }

  setRoomService(roomService) {
    this.roomService = roomService || null;
  }

  _getEffectiveEnv() {
    const base = { ...(this.env || process.env) };
    const cfgEnv = this.config?.state?.defaultModelEnv;
    if (cfgEnv && typeof cfgEnv === "object") {
      Object.assign(base, cfgEnv);
    }
    if (typeof this.config?.state?.antigravityOfficialAcpOnly === "boolean") {
      base.LOCALMCP_AGY_OFFICIAL_ACP_ONLY = this.config.state.antigravityOfficialAcpOnly ? "1" : "0";
    }
    return base;
  }

  async close() {
    this._closing = true;
    this._stopMonitorTimer();
    if (this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer);
      this._idleSweepTimer = null;
    }
    for (const t of this._launchTimers) {
      clearTimeout(t);
    }
    this._launchTimers.clear();
    this._unsubStoreOutput?.();
    this._unsubTaskUpdate?.();
    this.quotaService?.close?.();
    await Promise.allSettled([
      this.acpManager.close(),
      ...Array.from(this.providers.values()).map((p) => p?.close?.()),
    ]);
  }

  _recordSessionIndex({ engine, sessionId, cwd = "", title = "", updatedAt = "" } = {}) {
    const normEngine = normalizeEngineName(engine);
    const sid = String(sessionId || "").trim();
    if (!normEngine || !sid || (!isCanonicalCandidateSessionId(normEngine, sid) && !this.acpManager?.hasSession?.(sid))) return;
    const key = `${normEngine}:${sid.toLowerCase()}`;
    const existing = this._sessionIndex.get(key);
    this._sessionIndex.set(key, {
      engine: normEngine,
      sessionId: sid,
      cwd: cwd || existing?.cwd || "",
      title: title || existing?.title || "",
      updatedAt: updatedAt || new Date().toISOString(),
    });
    if (this._sessionIndex.size > 1000) {
      const oldestKey = this._sessionIndex.keys().next().value;
      if (oldestKey) this._sessionIndex.delete(oldestKey);
    }
  }

  _collectSessionCandidates({ engine = "" } = {}) {
    const filterEngine = engine ? normalizeEngineName(engine) : "";
    const dedup = new Map();
    const addCandidate = (candEngine, candSid, meta = {}) => {
      const eng = normalizeEngineName(candEngine);
      const sid = String(candSid || "").trim();
      if (!eng || !sid) return;
      if (filterEngine && eng !== filterEngine) return;
      if (!this.providers.has(eng) && eng !== filterEngine) return;
      if (!isCanonicalCandidateSessionId(eng, sid) && !this.acpManager?.hasSession?.(sid)) return;
      const key = `${eng}:${sid.toLowerCase()}`;
      const prev = dedup.get(key);
      if (!prev) {
        dedup.set(key, {
          engine: eng,
          sessionId: sid,
          cwd: meta.cwd || "",
          title: meta.title || "",
          updatedAt: meta.updatedAt || "",
        });
      } else if (!prev.cwd && meta.cwd) {
        prev.cwd = meta.cwd;
      }
    };

    for (const item of this._sessionIndex.values()) {
      addCandidate(item.engine, item.sessionId, item);
    }
    for (const t of this.store.listTasks({ limit: 500 })) {
      if (t?.sessionId) {
        addCandidate(t.engine, t.sessionId, {
          cwd: t.cwd,
          title: t.title,
          updatedAt: t.lastUpdatedAt || t.createdAt,
        });
      }
    }
    for (const rec of this.store.listRegistered({ engine: filterEngine || undefined })) {
      if (rec?.targetId && rec.engine && rec.engine !== "custom") {
        addCandidate(rec.engine, rec.targetId, {
          cwd: rec.workspace,
          title: rec.agentId,
          updatedAt: rec.lastSeenAt,
        });
      }
    }

    const enginesToScan = filterEngine ? [filterEngine] : Array.from(this.providers.keys());
    for (const eng of enginesToScan) {
      const provider = this.providers.get(eng);
      if (!provider) continue;
      if (typeof provider.listSessionIds === "function") {
        for (const item of provider.listSessionIds({ limit: 500 }) || []) {
          addCandidate(eng, item?.sessionId || item, item);
        }
      } else if (typeof provider.listSessions === "function") {
        for (const item of provider.listSessions({ limit: 500 }) || []) {
          addCandidate(item?.engine || eng, item?.sessionId, item);
        }
      } else {
        for (const item of scanSessionIdsByEngine(eng, this.homeDir, { limit: 500, env: this.env })) {
          addCandidate(item.engine || eng, item.sessionId, item);
        }
      }
    }

    return Array.from(dedup.values());
  }

  _resolveSessionCandidate({ engine = "", rawId = "" } = {}) {
    const cleanId = String(rawId || "").trim();
    const cleanEngine = engine ? normalizeEngineName(engine) : "";
    if (!cleanId) return { status: "not_found", matches: [] };

    const candidates = this._collectSessionCandidates({ engine: cleanEngine });
    const needle = cleanId.toLowerCase();

    const exactMatches = candidates.filter((c) => {
      const candLower = c.sessionId.toLowerCase();
      if (candLower === needle) return true;
      if (c.engine === "dsh") {
        return candLower === `session-${needle}` || `session-${candLower}` === needle;
      }
      if (c.engine === "cursor") {
        return candLower === `bc-${needle}` || `bc-${candLower}` === needle;
      }
      return false;
    });
    if (exactMatches.length === 1) {
      return { status: "resolved", match: exactMatches[0], resolvedFromShortId: false };
    }
    if (exactMatches.length > 1) {
      return { status: "ambiguous", matches: exactMatches };
    }

    if (cleanId.length < 4) {
      return { status: "not_found", matches: [] };
    }

    const dshStrippedNeedle = needle.startsWith("session-") ? needle.slice("session-".length) : "";
    const bcStrippedNeedle = needle.startsWith("bc-") ? needle.slice(3) : "";
    const prefixMatches = candidates.filter((c) => {
      const candLower = c.sessionId.toLowerCase();
      if (candLower.startsWith(needle)) return true;
      if (c.engine === "dsh" && candLower.startsWith("session-")) {
        const candBody = candLower.slice("session-".length);
        if (candBody.startsWith(needle)) return true;
        if (dshStrippedNeedle.length >= 4 && candBody.startsWith(dshStrippedNeedle)) return true;
      }
      if (c.engine === "cursor" && candLower.startsWith("bc-")) {
        const candBody = candLower.slice(3);
        if (candBody.startsWith(needle)) return true;
        if (bcStrippedNeedle.length >= 4 && candBody.startsWith(bcStrippedNeedle)) return true;
      }
      return false;
    });
    if (prefixMatches.length === 1) {
      return { status: "resolved", match: prefixMatches[0], resolvedFromShortId: true };
    }
    if (prefixMatches.length > 1) {
      return { status: "ambiguous", matches: prefixMatches };
    }
    return { status: "not_found", matches: [] };
  }

  _throwAmbiguousSessionError(rawTarget, matches, engine = "") {
    const labels = matches.slice(0, 10).map((m) => `${m.engine}:${m.sessionId}`);
    const resolvedEngine = engine || (new Set(matches.map((m) => m.engine)).size === 1 ? matches[0].engine : "");
    throw createStructuredError(
      `Ambiguous session ID '${rawTarget}' matched ${matches.length} sessions: ${labels.join(", ")}.`,
      {
        engine: resolvedEngine,
        issue: "ambiguous_session_id",
        candidates: labels,
        nextStep: `Provide a longer prefix or the full session ID (for example: ${labels[0]}).`,
      }
    );
  }

  _throwSessionNotFoundError(rawTarget, engine = "") {
    const scope = engine ? ` for engine '${engine}'` : "";
    throw createStructuredError(
      `Session not found${scope}: '${rawTarget}'. Short or truncated session IDs must match an existing session before delivery.`,
      {
        engine,
        issue: "session_not_found",
        nextStep: "Run agent_list (include_sessions=true) to inspect active sessions and pass the full sessionId (or a unique matching prefix).",
      }
    );
  }

  _resolveTargetSpec({ cleanTarget = "", cleanEngine = "", forceNewSession = false } = {}) {
    const normalizedTargetEngine = cleanTarget ? normalizeEngineName(cleanTarget) : "";
    const targetIsEngine = Boolean(cleanTarget && (ENGINE_NAMES.has(normalizedTargetEngine) || cleanTarget.toLowerCase() === "auto"));
    const rawRegisteredTarget = cleanTarget && !forceNewSession ? this.store.resolveAgent(cleanTarget) : null;
    const isShadowedImplicit = Boolean(
      rawRegisteredTarget &&
        rawRegisteredTarget.implicit &&
        !rawRegisteredTarget.targetId &&
        (parseEngineSessionTarget(cleanTarget) || isUuid(cleanTarget) || looksLikeBareShortSessionId(cleanTarget))
    );
    const registeredTarget = isShadowedImplicit ? null : rawRegisteredTarget;

    if (registeredTarget) {
      let resolvedTargetId = registeredTarget.targetId || "";
      const regEngine = normalizeEngineName(registeredTarget.engine);
      if (registeredTarget.deliveryMode === "push" && resolvedTargetId && !isCanonicalCandidateSessionId(regEngine, resolvedTargetId)) {
        const res = this._resolveSessionCandidate({ engine: regEngine, rawId: resolvedTargetId });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(resolvedTargetId, res.matches, regEngine);
        }
        if (res.status === "resolved") {
          resolvedTargetId = res.match.sessionId;
        } else if (isShortOrInvalidSessionId(regEngine, resolvedTargetId)) {
          this._throwSessionNotFoundError(resolvedTargetId, regEngine);
        }
      }
      return { kind: "registered", registeredTarget, resolvedTargetId };
    }

    if (forceNewSession && cleanTarget && !targetIsEngine) {
      const parsedEngineOnly = parseEngineSessionTarget(cleanTarget);
      if (parsedEngineOnly) {
        return { kind: "engine", engine: cleanEngine || parsedEngineOnly.engine };
      }
    }

    const parsedSessionTarget = !forceNewSession && !targetIsEngine ? parseEngineSessionTarget(cleanTarget) : null;
    const explicitSessionTarget =
      !forceNewSession && !targetIsEngine && !parsedSessionTarget && cleanEngine && cleanEngine !== "auto" && cleanTarget
        ? { engine: cleanEngine, sessionId: cleanTarget }
        : null;

    if (parsedSessionTarget || explicitSessionTarget) {
      const spec = parsedSessionTarget || explicitSessionTarget;
      const res = this._resolveSessionCandidate({ engine: spec.engine, rawId: spec.sessionId });
      if (res.status === "ambiguous") {
        this._throwAmbiguousSessionError(cleanTarget, res.matches, spec.engine);
      }
      if (res.status === "resolved") {
        return {
          kind: "session",
          engine: res.match.engine,
          sessionId: res.match.sessionId,
          resolvedFromShortId: res.resolvedFromShortId,
        };
      }
      if (this.acpManager?.hasSession?.(spec.sessionId)) {
        return {
          kind: "session",
          engine: spec.engine,
          sessionId: spec.sessionId,
          resolvedFromShortId: false,
        };
      }
      if (isShortOrInvalidSessionId(spec.engine, spec.sessionId)) {
        this._throwSessionNotFoundError(cleanTarget, spec.engine);
      }
      return {
        kind: "session",
        engine: spec.engine,
        sessionId: spec.sessionId,
        resolvedFromShortId: false,
      };
    }

    if (!forceNewSession && !targetIsEngine && !cleanEngine && cleanTarget) {
      if (isUuid(cleanTarget) || isCursorCloudAgentId(cleanTarget)) {
        const res = this._resolveSessionCandidate({ rawId: cleanTarget });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(cleanTarget, res.matches);
        }
        if (res.status === "resolved") {
          return {
            kind: "session",
            engine: res.match.engine,
            sessionId: res.match.sessionId,
            resolvedFromShortId: false,
          };
        }
        return {
          kind: "session",
          engine: isCursorCloudAgentId(cleanTarget) ? "cursor" : "antigravity",
          sessionId: cleanTarget,
          resolvedFromShortId: false,
        };
      }
      if (looksLikeBareShortSessionId(cleanTarget)) {
        const res = this._resolveSessionCandidate({ rawId: cleanTarget });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(cleanTarget, res.matches);
        }
        if (res.status === "resolved") {
          return {
            kind: "session",
            engine: res.match.engine,
            sessionId: res.match.sessionId,
            resolvedFromShortId: res.resolvedFromShortId,
          };
        }
        this._throwSessionNotFoundError(cleanTarget);
      }
    }

    if (targetIsEngine) {
      return {
        kind: "engine",
        engine: cleanEngine || (cleanTarget.toLowerCase() === "auto" ? "auto" : normalizedTargetEngine),
      };
    }

    if (cleanTarget && !cleanEngine) {
      return { kind: "custom", target: cleanTarget };
    }

    return { kind: "engine", engine: cleanEngine || "auto" };
  }

  emitChange(payload = { type: "sessions_updated" }) {
    this.events.emit("change", { ...payload, time: new Date().toISOString() });
  }

  reconcileStaleTasks({ atStartup = true } = {}) {
    const tasks = this.store.listTasks({ limit: 500 });
    const latestCompletedBySession = new Map();
    const rehydrateQueued = [];
    const nowMs = Date.now();
    for (const task of tasks) {
      if (!task?.taskId) continue;

      if (task.status === "queued") {
        if (atStartup) {
          if (task.queuedDispatch?.queueKey) {
            rehydrateQueued.push(task);
          } else {
            this.store.updateTask(task.taskId, {
              status: "failed",
              statusMessage: "Queued task metadata missing after server restart",
              pid: null,
              error: { code: -32000, message: "Queued task cannot resume after server restart." },
            });
          }
        }
        continue;
      }

      const sKey = task.sessionId ? `${normalizeEngineName(task.engine)}:${task.sessionId}` : "";
      const newerCompleted = sKey ? latestCompletedBySession.get(sKey) : null;
      const isSteerOnlyCompleted = Boolean(task.status === "completed" && task.result?.steered);
      if (sKey && task.status === "completed" && !isSteerOnlyCompleted && !newerCompleted) {
        latestCompletedBySession.set(sKey, task);
      }

      if (task.status !== "working" && task.status !== "input_required") continue;

      const hasPid = Boolean(task.pid);
      const alivePid = Boolean(hasPid && isPidAlive(task.pid));
      const liveAcp = Boolean(this.acpManager?.hasTask?.(task.taskId));

      if (hasPid && !alivePid && task.engine !== "custom") {
        markTaskResultUnverified(this.store, task, "任务进程已退出，最终结果无法确认。请先检查执行记录，再决定是否回报结果或重试。");
        continue;
      }

      if (task.transport === "acp" && !liveAcp) {
        const createdMs = Date.parse(task.createdAt || task.lastUpdatedAt || "") || 0;
        if (atStartup || (createdMs > 0 && nowMs - createdMs > 15_000)) {
          this.store.updateTask(task.taskId, {
            status: "failed",
            statusMessage: "ACP session no longer active",
            pid: null,
            error: { code: -32000, message: "ACP session terminated or server restarted." },
          });
        }
        continue;
      }

      if (atStartup && task.transport === "codex_desktop_wake") {
        this._activeTaskIds.add(task.taskId);
        this._ensureMonitorTimer();
        continue;
      }
      if (atStartup && task.status === "working" && newerCompleted && !alivePid && !liveAcp) {
        markTaskResultUnverified(this.store, task);
      }
    }

    if (rehydrateQueued.length > 0) {
      // Tasks index is newest-first; rehydrate oldest queued task first to preserve FIFO order.
      for (let i = rehydrateQueued.length - 1; i >= 0; i -= 1) {
        const qt = rehydrateQueued[i];
        const qKey = qt.queuedDispatch.queueKey;
        const list = this._sessionQueues.get(qKey) || [];
        if (!list.includes(qt.taskId)) {
          list.push(qt.taskId);
          this._sessionQueues.set(qKey, list);
        }
      }
      this._ensureMonitorTimer();
    }
  }

  _syncRegisteredAgentStatus(agentId) {
    if (!agentId) return;
    const reg = this.store.resolveAgent(agentId);
    if (!reg) return;
    const tasks = this.store.listTasks({ limit: 120 });
    let nextStatus = "idle";
    for (const t of tasks) {
      if (!t || TERMINAL_TASK_STATUSES.has(t.status)) continue;
      const matchesAgent = t.targetAgent && t.targetAgent.toLowerCase() === reg.agentId.toLowerCase();
      const matchesSid = reg.targetId && t.sessionId && t.sessionId.toLowerCase() === reg.targetId.toLowerCase() && t.engine === normalizeEngineName(reg.engine);
      if (!matchesAgent && !matchesSid) continue;
      if (t.status === "input_required") {
        nextStatus = formatTaskUiStatus(t);
        break;
      }
      if (t.status === "working" || t.status === "queued") {
        nextStatus = "busy";
      }
    }
    if (reg.status !== nextStatus) {
      this.store.setAgentStatus(reg.agentId, nextStatus);
    }
  }

  deliverApprovalNotification(taskInput, { source = "", approval = null } = {}) {
    const task = taskInput?.taskId ? this.store.getTask(taskInput.taskId) || taskInput : taskInput;
    if (!task?.taskId) return { delivered: false, reason: "invalid_task" };

    const details = extractApprovalDetails(task, approval);
    const dedupKey = details.requestId ? `req:${details.requestId}` : `sum:${details.summary.slice(0, 120)}`;
    let alerted = this._approvalNotifiedKeys.get(task.taskId);
    if (!alerted) {
      alerted = new Set(Array.isArray(task.approvalNotifiedKeys) ? task.approvalNotifiedKeys : []);
      this._approvalNotifiedKeys.set(task.taskId, alerted);
    }
    if (alerted.has(dedupKey)) {
      return { delivered: false, deduplicated: true, requestId: details.requestId || undefined };
    }
    alerted.add(dedupKey);

    const candidateTargets = [];
    const seenTargets = new Set();
    for (const rawTarget of [task.replyTo, task.fromAgent, task.fromSession]) {
      const clean = String(rawTarget || "").trim();
      if (!clean || clean === "web-ui") continue;
      const reg = this.store.resolveAgent(clean);
      const bucket = reg ? reg.agentId : clean;
      const key = bucket.toLowerCase();
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);
      candidateTargets.push({ target: bucket, reg });
    }

    const title = `[等待审批] ${task.engine} ${task.taskId}${details.requestId ? ` (${details.requestId})` : ""}`;
    const lines = [
      `[LocalMCP][${details.waitingType}] 任务 ${task.taskId} (${task.engine}) 正在等待审批/人工确认`,
      `taskId: ${task.taskId}`,
      ...(details.requestId ? [`requestId: ${details.requestId}`] : []),
      ...(task.sessionId ? [`sessionId: ${task.sessionId}`] : []),
      `status: ${details.waitingType}`,
      `摘要: ${details.summary}`,
      ...(details.command && !details.summary.includes(details.command) ? [`命令: ${details.command}`] : []),
      ...(details.locations.length ? [`位置: ${details.locations.join(", ")}`] : []),
      ...(details.options.length
        ? [`可选项: ${details.options.map((o) => (typeof o === "string" ? o : `${o.optionId}(${o.name || o.kind || ""})`)).join(", ")}`]
        : []),
      `处理指引: ${details.guidance}`,
    ];
    const content = lines.join("\n");
    const meta = {
      type: "approval_required",
      ...(source ? { source } : {}),
      taskId: task.taskId,
      engine: task.engine,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      uiStatus: details.waitingType,
      ...(details.requestId ? { requestId: details.requestId } : {}),
      ...(details.command ? { command: details.command } : {}),
      summary: details.summary,
      ...(details.locations.length ? { locations: details.locations } : {}),
      ...(details.options.length ? { options: details.options } : {}),
      guidance: details.guidance,
    };

    const notifiedRecipients = [];
    for (const { target, reg } of candidateTargets) {
      try {
        this.store.enqueueMessage({
          toAgent: target,
          fromAgent: task.targetAgent || task.engine,
          title,
          content,
          taskId: task.taskId,
          delivery: "approval_wait",
          meta,
        });
        notifiedRecipients.push(target);
      } catch {}

      const parsedRef = parseEngineSessionTarget(target);
      const meshEngine =
        parsedRef && (parsedRef.engine === "claude" || parsedRef.engine === "zcode")
          ? parsedRef.engine
          : reg && (reg.engine === "claude" || reg.engine === "zcode") && reg.targetId
          ? reg.engine
          : "";
      const meshSid = parsedRef?.sessionId || reg?.targetId || "";
      if (meshEngine && meshSid) {
        const armed = readArmedEngineSession(meshEngine, meshSid, { homeDir: this.homeDir });
        if (armed) {
          void deliverEngineInboxMessage(meshEngine, {
            sessionId: armed.session,
            from: task.targetAgent || task.engine,
            title,
            body: content,
            homeDir: this.homeDir,
            waitMs: 0,
          }).catch(() => {});
        }
      }
    }

    this.emitChange({
      type: "task_approval_required",
      taskId: task.taskId,
      engine: task.engine,
      sessionId: task.sessionId || "",
      status: "input_required",
      uiStatus: details.waitingType,
      ...(details.requestId ? { requestId: details.requestId } : {}),
      summary: details.summary,
    });

    void this.audit({
      tool: "approval_notify",
      taskId: task.taskId,
      requestId: details.requestId || undefined,
      recipients: notifiedRecipients,
      uiStatus: details.waitingType,
    }).catch(() => {});

    return {
      delivered: notifiedRecipients.length > 0,
      recipients: notifiedRecipients,
      meta,
    };
  }

  _removeFromSessionQueue(taskId, queueKeyHint = "") {
    if (!taskId) return;
    if (queueKeyHint && this._sessionQueues.has(queueKeyHint)) {
      const list = this._sessionQueues.get(queueKeyHint).filter((id) => id !== taskId);
      if (list.length > 0) this._sessionQueues.set(queueKeyHint, list);
      else this._sessionQueues.delete(queueKeyHint);
      return;
    }
    for (const [k, list] of this._sessionQueues.entries()) {
      const filtered = list.filter((id) => id !== taskId);
      if (filtered.length !== list.length) {
        if (filtered.length > 0) this._sessionQueues.set(k, filtered);
        else this._sessionQueues.delete(k);
      }
    }
  }

  _handleStoreTaskUpdate(prev, task) {
    if (!task?.taskId) return;
    if (task.engine) this.touchEngineActivity(task.engine);
    const prevStatus = prev?.status || "";
    const qKey = getTaskQueueKey(task);
    if (task.status === "input_required") {
      if (task.targetAgent) this._syncRegisteredAgentStatus(task.targetAgent);
      this.deliverApprovalNotification(task);
      this._ensureMonitorTimer();
      return;
    }
    if (task.status === "working") {
      if (task.targetAgent && prevStatus !== "working") {
        this._syncRegisteredAgentStatus(task.targetAgent);
      }
      if (task.transport !== "acp") {
        this._ensureMonitorTimer();
      }
      return;
    }
    if (task.status === "queued") {
      this._ensureMonitorTimer();
      return;
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      this._approvalNotifiedKeys.delete(task.taskId);
      this._removeFromSessionQueue(task.taskId, qKey);
      if (task.targetAgent) this._syncRegisteredAgentStatus(task.targetAgent);
      if (qKey && this._sessionQueues.has(qKey) && !this._closing) {
        this._scheduleSessionDrain(qKey);
      }
    }
  }

  _scheduleSessionDrain(queueKey) {
    if (!queueKey || this._closing) return;
    const t = setTimeout(() => {
      if (!this._closing) {
        void this._drainSessionQueue(queueKey).catch(() => {});
      }
    }, 10);
    t.unref?.();
  }

  _ensureMonitorTimer() {
    if (this._monitorTimer || this._closing) return;
    this._monitorTimer = setInterval(() => {
      if (this._monitorTickInFlight) return;
      this._monitorTickInFlight = true;
      void this._tickBackgroundTasks()
        .catch(() => {})
        .finally(() => {
          this._monitorTickInFlight = false;
        });
    }, 600);
    this._monitorTimer.unref?.();
  }

  _stopMonitorTimer() {
    if (this._monitorTimer) {
      clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }
  }

  async _tickBackgroundTasks() {
    if (this._closing) {
      this._stopMonitorTimer();
      return;
    }
    // Seed active set once if empty while timer was armed externally; otherwise inspect only known active IDs.
    if (this._activeTaskIds.size === 0 && this._sessionQueues.size === 0) {
      const recentTasks = this.store.listTasks({ limit: 50 });
      for (const t of recentTasks) {
        if (t?.taskId && !TERMINAL_TASK_STATUSES.has(t.status)) {
          this._activeTaskIds.add(t.taskId);
        }
      }
    }
    const pollable = [];
    for (const taskId of Array.from(this._activeTaskIds)) {
      const t = this.store.getTask(taskId);
      if (!t || TERMINAL_TASK_STATUSES.has(t.status)) {
        this._activeTaskIds.delete(taskId);
        continue;
      }
      if (
        (t.status === "working" || t.status === "input_required") &&
        t.transport !== "acp" &&
        !this.acpManager?.hasTask?.(t.taskId) &&
        t.engine !== "custom"
      ) {
        pollable.push(t);
      }
    }
    for (const t of pollable) {
      await this._refreshTask(t.taskId).catch(() => {});
    }

    const queueKeys = Array.from(this._sessionQueues.keys());
    for (const qKey of queueKeys) {
      await this._drainSessionQueue(qKey).catch(() => {});
    }

    let hasRemaining = this._sessionQueues.size > 0;
    if (!hasRemaining) {
      for (const taskId of Array.from(this._activeTaskIds)) {
        const t = this.store.getTask(taskId);
        if (!t || TERMINAL_TASK_STATUSES.has(t.status)) {
          this._activeTaskIds.delete(taskId);
          continue;
        }
        if (
          (t.status === "working" || t.status === "input_required" || t.status === "queued") &&
          t.transport !== "acp" &&
          t.engine !== "custom"
        ) {
          hasRemaining = true;
          break;
        }
      }
    }
    if (!hasRemaining) {
      this._stopMonitorTimer();
    }
  }

  _findMatchingActiveTasks({ engine = "", sessionId = "", targetAgent = "" } = {}) {
    const normEngine = normalizeEngineName(engine);
    const cleanSid = String(sessionId || "").trim().toLowerCase();
    const cleanAgent = String(targetAgent || "").trim().toLowerCase();
    const tasks = this.store.listTasks({ limit: 200 });
    const matched = [];
    for (const t of tasks) {
      if (!t?.taskId || TERMINAL_TASK_STATUSES.has(t.status)) continue;
      if (cleanSid) {
        if (normalizeEngineName(t.engine) === normEngine && String(t.sessionId || "").trim().toLowerCase() === cleanSid) {
          matched.push(t);
        }
      } else if (cleanAgent && String(t.targetAgent || "").trim().toLowerCase() === cleanAgent) {
        matched.push(t);
      }
    }
    return matched;
  }

  _isNativeQueueEligible({ engine = "", sessionId = "", probe = null, headless = false, activeTasks = [], deliveryMode = "auto" } = {}) {
    if (headless || activeTasks.some((t) => t.transport === "codex_desktop_wake")) return false;
    const mode = String(deliveryMode || "auto").trim().toLowerCase();
    const isPersistentRpcTransport =
      (engine === "codex" && probe?.transport === "codex_app_server") ||
      (engine === "pi" && probe?.transport === "pi_rpc") ||
      (engine === "claude" && probe?.transport === "claude_stream_json") ||
      (engine === "opencode" && probe?.transport === "opencode_http" && probe?.sseSupported) ||
      (engine === "mimo" && probe?.transport === "mimo_http" && probe?.sseSupported);
    if (isPersistentRpcTransport && probe?.queueSupported) {
      if (mode === "queue" && engine !== "pi") {
        // Explicit queue mode must wait until active turn finishes instead of mid-turn steering.
        return false;
      }
      return !activeTasks.some((t) => t.status === "input_required" || t.status === "queued");
    }
    const hasBlockedOrQueued = activeTasks.some(
      (t) => Boolean(t.pid) || t.status === "input_required" || t.status === "queued"
    );
    if (hasBlockedOrQueued) return false;
    if (engine === "dsh" && probe?.transport === "dsh_http" && probe?.queueSupported) {
      return true;
    }
    if (engine === "codex" && probe?.transport === "codex_queue" && probe?.queueSupported) {
      return !activeTasks.some((t) => t.transport === "codex_exec" || t.transport === "codex_exec_resume");
    }
    if ((engine === "claude" || engine === "zcode") && sessionId && Array.isArray(probe?.armedSessions)) {
      return probe.armedSessions.includes(sessionId);
    }
    return false;
  }

  async _inspectLiveSessionState({
    engine = "",
    sessionId = "",
    targetAgent = "",
    provider = null,
    useAcp = false,
    checkExternalBusy = true,
    refreshActiveTasks = true,
  } = {}) {
    let existingTasks = this._findMatchingActiveTasks({
      engine,
      sessionId,
      targetAgent,
    });
    if (refreshActiveTasks) {
      for (const active of existingTasks) {
        if (active.status !== "queued") {
          await this._refreshTask(active.taskId).catch(() => {});
        }
      }
      existingTasks = this._findMatchingActiveTasks({
        engine,
        sessionId,
        targetAgent,
      });
    }
    const busyTasks = existingTasks.filter((t) => t.status === "working");
    const waitingTasks = existingTasks.filter((t) => t.status === "input_required");
    const queuedTasks = existingTasks.filter((t) => t.status === "queued");
    const acpBusy = Boolean(useAcp && sessionId && this.acpManager?.isSessionBusy?.(sessionId));
    let extStatus = null;
    if (checkExternalBusy && sessionId && typeof provider?.getSessionStatus === "function") {
      extStatus = await provider.getSessionStatus(sessionId).catch(() => null);
    }
    const extWaiting = Boolean(extStatus?.waiting);
    const extBusy = Boolean(extStatus?.busy);
    // Unverified-reply tasks stay input_required for explicit attribution, not for blocking live mid-turn steering.
    const blockingWaitingTasks = waitingTasks.filter((t) => !isResultVerificationOnlyTask(t));
    const isWaiting = blockingWaitingTasks.length > 0 || extWaiting;
    const isBusy = existingTasks.length > 0 || acpBusy || extBusy;
    return {
      existingTasks,
      busyTasks,
      waitingTasks,
      queuedTasks,
      acpBusy,
      extBusy,
      extWaiting,
      extStatus,
      isWaiting,
      isBusy,
    };
  }

  async _cancelActiveTask(task, provider = null, reason = "Cancelled by caller", { waitForSettleMs = 2000 } = {}) {
    const isAcp = task.transport === "acp" || this.acpManager.hasTask(task.taskId);
    let cancelMeta = { processKilled: false, remoteStopSupported: Boolean(task.remoteStopSupported) };
    let cancelError = null;
    if (isAcp) {
      const stopped = await this.acpManager
        .cancelTask(task.taskId, { sessionId: task.sessionId || "", waitForSettleMs })
        .catch((err) => {
          cancelError = err instanceof Error ? err.message : String(err);
          return false;
        });
      cancelMeta = { processKilled: Boolean(stopped), remoteStopSupported: true };
      const updated = this.store.updateTask(task.taskId, {
        status: "cancelled",
        statusMessage: reason,
        pid: null,
        remoteStopSupported: cancelMeta.remoteStopSupported,
      });
      return { task: this.store.getTask(task.taskId) || updated, cancelMeta, cancelError };
    }
    // Desktop owns the turn. A terminal store update cannot be rolled back.
    if (task.transport === "codex_desktop_wake") {
      const stopped = await provider?.cancel?.(task, reason);
      if (!stopped?.ok) {
        return {
          task: this.store.getTask(task.taskId) || task,
          cancelMeta: { ok: false, processKilled: false, remoteStopSupported: false },
          cancelError: stopped?.warning || "Stop this turn in Codex Desktop.",
        };
      }
      return {
        task: this.store.updateTask(task.taskId, { status: "cancelled", statusMessage: reason }),
        cancelMeta: stopped, cancelError: null,
      };
    }
    const taskSnapshot = { ...task };
    let updated = this.store.updateTask(task.taskId, {
      status: "cancelled",
      statusMessage: reason,
      pid: null,
    });
    if (provider?.cancel) {
      cancelMeta = await provider.cancel(taskSnapshot, reason).catch((err) => {
        cancelError = err instanceof Error ? err.message : String(err);
        return cancelMeta;
      });
      updated = this.store.updateTask(task.taskId, {
        status: "cancelled",
        statusMessage: reason,
        pid: null,
        remoteStopSupported: cancelMeta.remoteStopSupported,
      });
    }
    return { task: this.store.getTask(task.taskId) || updated, cancelMeta, cancelError };
  }

  async _cancelTasksList(tasksToCancel = [], provider = null, reason = "Interrupted by newer task (interrupt=true)") {
    const cancelledIds = [];
    for (const active of tasksToCancel) {
      if (!active?.taskId || TERMINAL_TASK_STATUSES.has(active.status)) continue;
      if (active.status === "queued") continue;
      const result = await this._cancelActiveTask(active, provider, reason);
      if (active.transport === "codex_desktop_wake" && result.cancelMeta.ok === false) throw new Error(result.cancelError);
      cancelledIds.push(active.taskId);
    }
    return cancelledIds;
  }

  async _interruptSessionAndSettle({
    engine = "",
    sessionId = "",
    targetAgent = "",
    provider = null,
    probe = null,
    useAcp = false,
    cwd = "",
    strictProjectWindow = false,
    existingTasks = [],
    extBusy = false,
    reason = "Interrupted by caller",
    settleTimeoutMs = 2000,
  } = {}) {
    const toPreempt = existingTasks.filter((t) => t.status !== "queued");
    const cancelledPids = toPreempt.map((t) => t.pid).filter((p) => Number.isInteger(p) && p > 0);
    let interruptedTaskIds = [];
    let externalInterrupted = false;
    let cancelTransport = "";

    if (toPreempt.length > 0) {
      interruptedTaskIds = await this._cancelTasksList(toPreempt, provider, reason);
    }

    if (useAcp && sessionId && (interruptedTaskIds.length === 0 || this.acpManager?.isSessionBusy?.(sessionId))) {
      const stoppedAcp = await this.acpManager
        .cancelTask("", { sessionId, waitForSettleMs: settleTimeoutMs })
        .catch(() => false);
      if (stoppedAcp) {
        externalInterrupted = true;
        cancelTransport = "acp";
      }
    }

    const shouldInvokeProviderCancel = Boolean(
      !useAcp &&
        provider?.cancel &&
        (extBusy || interruptedTaskIds.length === 0) &&
        (sessionId || probe?.transport === "cua_ui" || probe?.windowDetected)
    );
    if (shouldInvokeProviderCancel) {
      const extRes = await provider
        .cancel(
          {
            engine,
            sessionId,
            cwd,
            strictProjectWindow,
            transport: probe?.transport || "",
          },
          reason
        )
        .catch(() => null);
      if (extRes?.processKilled || extRes?.cancelled || extRes?.stopped || extRes?.ok) {
        externalInterrupted = true;
        if (extRes?.transport) cancelTransport = extRes.transport;
      }
    }

    const settle = await waitForSessionSettled({
      timeoutMs: settleTimeoutMs,
      pollMs: 60,
      checkBusy: async () => {
        if (cancelledPids.some((pid) => isPidAlive(pid))) return true;
        if (useAcp && sessionId && this.acpManager?.isSessionBusy?.(sessionId)) return true;
        if (sessionId && typeof provider?.getSessionStatus === "function") {
          const st = await provider.getSessionStatus(sessionId).catch(() => null);
          if (st?.busy) return true;
        }
        return false;
      },
    });

    return {
      interruptedTaskIds,
      externalInterrupted,
      cancelTransport,
      settle,
    };
  }

  _enqueueToSessionQueue(queueKey, taskId, { priority = "normal" } = {}) {
    const qList = this._sessionQueues.get(queueKey) || [];
    if (priority === "high") {
      // Insert after any existing high-priority items, ahead of normal queued items.
      let insertIdx = 0;
      while (insertIdx < qList.length) {
        const existing = this.store.getTask(qList[insertIdx]);
        if (existing?.queuedDispatch?.priority !== "high") break;
        insertIdx += 1;
      }
      qList.splice(insertIdx, 0, taskId);
      this._sessionQueues.set(queueKey, qList);
      return insertIdx + 1;
    }
    qList.push(taskId);
    this._sessionQueues.set(queueKey, qList);
    return qList.length;
  }

  async _tryResolveWaitingInteraction({
    taskId = "",
    engine = "",
    sessionId = "",
    message = "",
    provider = null,
    existingTask = null,
    isLiveWaiting = false,
  } = {}) {
    const cleanMsg = String(message || "").trim();
    if (!cleanMsg) return null;

    // 1. ACP / Codex RPC / OpenCode SSE / Pi pending permission (with or without explicit task_id)
    let permTask =
      existingTask &&
      existingTask.status === "input_required" &&
      (existingTask.inputRequests?.acp_permission || this.acpManager.hasPendingPermission(existingTask.taskId))
        ? existingTask
        : null;
    if (!permTask && sessionId) {
      const matched = this._findMatchingActiveTasks({ engine, sessionId }).find(
        (t) =>
          t.status === "input_required" &&
          (t.inputRequests?.acp_permission || this.acpManager.hasPendingPermission(t.taskId))
      );
      if (matched) permTask = matched;
    }
    if (permTask) {
      const pendingPerm = permTask.inputRequests?.acp_permission || {};
      const parsed = parsePermissionReplyMessage(cleanMsg, pendingPerm.options || []);
      if (parsed.matched) {
        const permRes = await this.respondToAcpPermission({
          taskId: permTask.taskId,
          sessionId: permTask.sessionId || sessionId,
          optionId: parsed.optionId || "",
          allow: parsed.allow,
          cancelled: Boolean(parsed.cancelled),
        });
        if (permRes?.ok) {
          const latestTask = this.store.getTask(permTask.taskId) || permTask;
          return {
            resolved: true,
            transport: latestTask.transport || "acp",
            foregroundVisible: false,
            task: latestTask,
          };
        }
      }
    }

    // 2. Antigravity live Connect-RPC interaction (pendingPermission / pendingQuestion)
    if (
      engine === "antigravity" &&
      sessionId &&
      typeof provider?.getLiveInteraction === "function" &&
      typeof provider?.respondToInteraction === "function" &&
      (existingTask?.status === "input_required" || isLiveWaiting)
    ) {
      const live = await provider.getLiveInteraction(sessionId).catch(() => null);
      if (live?.waiting && live.trajectoryId && Number.isInteger(live.stepIndex) && live.stepIndex >= 0) {
        if (live.pendingPermission) {
          const parsed = parsePermissionReplyMessage(cleanMsg, live.pendingPermission.options || []);
          const allow = parsed.matched ? Boolean(parsed.allow) : !/^(?:no|deny|reject|cancel|stop|拒绝|取消)$/i.test(cleanMsg);
          const cancelled = Boolean(parsed.cancelled);
          const res = await provider
            .respondToInteraction({
              sessionId,
              trajectoryId: live.trajectoryId,
              stepIndex: live.stepIndex,
              interactionType: live.pendingPermission.interactionType || "permission",
              optionId: parsed.optionId || "",
              allow,
              cancelled,
              userDenyInstruction: !allow && !cancelled ? cleanMsg : "",
              absolutePathUri: live.pendingPermission.absolutePathUri || "",
              proposedCommandLine: live.pendingPermission.proposedCommandLine || "",
            })
            .catch(() => null);
          if (res?.ok) {
            let updatedTask = existingTask;
            if (existingTask?.taskId && existingTask.status === "input_required") {
              updatedTask = this.store.updateTask(existingTask.taskId, {
                status: "working",
                statusMessage: allow ? "Antigravity permission approved" : "Antigravity permission denied",
                inputRequests: {},
              });
            }
            return {
              resolved: true,
              transport: "connect_rpc",
              foregroundVisible: true,
              interactionType: live.pendingPermission.interactionType || "permission",
              task: updatedTask,
            };
          }
        } else if (live.pendingQuestion) {
          const questions = Array.isArray(live.pendingQuestion.questions) ? live.pendingQuestion.questions : [];
          const responses = questions.map((q, idx) => {
            const opts = Array.isArray(q.options) ? q.options : [];
            const matchedOpt =
              idx === 0
                ? opts.find(
                    (o) =>
                      String(o?.id || "").toLowerCase() === cleanMsg.toLowerCase() ||
                      String(o?.label || "").toLowerCase() === cleanMsg.toLowerCase()
                  )
                : null;
            return {
              question: q.question || "",
              options: opts,
              isMultiSelect: Boolean(q.multiSelect),
              selectedOptionIds: matchedOpt ? [String(matchedOpt.id || matchedOpt.label)] : [],
              writeInResponse: idx === 0 && !matchedOpt ? cleanMsg : "",
              skipped: idx > 0,
            };
          });
          const res = await provider
            .respondToInteraction({
              sessionId,
              trajectoryId: live.trajectoryId,
              stepIndex: live.stepIndex,
              interactionType: "ask_question",
              responses,
            })
            .catch(() => null);
          if (res?.ok) {
            let updatedTask = existingTask;
            if (existingTask?.taskId && existingTask.status === "input_required") {
              updatedTask = this.store.updateTask(existingTask.taskId, {
                status: "working",
                statusMessage: "Antigravity question answered",
                inputRequests: {},
              });
            }
            return {
              resolved: true,
              transport: "connect_rpc",
              foregroundVisible: true,
              interactionType: "ask_question",
              task: updatedTask,
            };
          }
        }
      }
    }

    return null;
  }

  async _drainSessionQueue(queueKey) {
    if (!queueKey || this._drainingKeys.has(queueKey) || this._closing) return false;
    const initialQueue = this._sessionQueues.get(queueKey);
    if (!initialQueue || initialQueue.length === 0) {
      this._sessionQueues.delete(queueKey);
      return false;
    }
    this._drainingKeys.add(queueKey);
    try {
      while (!this._closing) {
        const queue = this._sessionQueues.get(queueKey);
        if (!queue || queue.length === 0) {
          this._sessionQueues.delete(queueKey);
          break;
        }
        const nextTaskId = queue[0];
        let task = this.store.getTask(nextTaskId);
        if (!task || task.status !== "queued" || !task.queuedDispatch) {
          queue.shift();
          if (queue.length === 0) this._sessionQueues.delete(queueKey);
          continue;
        }

        const spec = task.queuedDispatch;
        const provider = this.providers.get(spec.engine);

        // Refresh active non-queued blocking tasks on this session before checking emptiness.
        const matching = this._findMatchingActiveTasks({
          engine: spec.engine,
          sessionId: spec.sessionId,
          targetAgent: spec.targetKind === "registered" ? spec.targetAgent : "",
        }).filter((t) => t.status !== "queued" && t.taskId !== nextTaskId);
        for (const blocker of matching) {
          await this._refreshTask(blocker.taskId).catch(() => {});
        }
        const remainingBlockers = this._findMatchingActiveTasks({
          engine: spec.engine,
          sessionId: spec.sessionId,
          targetAgent: spec.targetKind === "registered" ? spec.targetAgent : "",
        }).filter((t) => t.status !== "queued" && t.taskId !== nextTaskId);

        if (remainingBlockers.length > 0) {
          return false;
        }
        if (spec.useAcp && spec.sessionId && this.acpManager?.isSessionBusy?.(spec.sessionId)) {
          return false;
        }
        if (spec.sessionId && typeof provider?.getSessionStatus === "function") {
          const extState = await provider.getSessionStatus(spec.sessionId, { busyOnly: true }).catch(() => null);
          if (extState?.busy) {
            return false;
          }
        }

        // Session is now idle: pop FIFO item and check quota before dispatching!
        queue.shift();
        if (queue.length === 0) this._sessionQueues.delete(queueKey);

        try {
          await this._checkQuotaBeforeDispatch(spec.engine, spec.model || "");
        } catch (quotaErr) {
          this._recordQuotaFailureOnTask(nextTaskId, quotaErr, { engine: spec.engine, model: spec.model || "" });
          continue;
        }

        const freshBaseline =
          !spec.useAcp && typeof provider?.captureBaseline === "function" && spec.sessionId
            ? provider.captureBaseline(spec.sessionId)
            : null;
        task = this.store.updateTask(nextTaskId, {
          status: "working",
          statusMessage: `Dispatched from queue to ${spec.engine}`,
          ...(freshBaseline && typeof freshBaseline === "object" ? freshBaseline : {}),
        });

        try {
          const queuedSessCtx =
            spec.sessionId && typeof provider?.resolveSessionContext === "function"
              ? provider.resolveSessionContext(spec.sessionId)
              : null;
          if (spec.useAcp) {
            const acpModeCfg = resolveAcpDispatchModeAndPolicy({
              engine: spec.engine,
              mode: spec.mode || "",
              profile: spec.profile || "",
            });
            task =
              (await this.acpManager.startTask({
                task,
                engine: spec.engine,
                prompt: spec.prompt,
                cwd: spec.cwd,
                sessionId: spec.sessionId,
                modeId: acpModeCfg.modeId,
                model: spec.model || "",
                effort: spec.effort || "",
                policyMode: acpModeCfg.policyMode,
                ...(queuedSessCtx?.bin ? { executableOverride: queuedSessCtx.bin } : {}),
                ...(queuedSessCtx?.env ? { env: queuedSessCtx.env } : {}),
              })) || task;
          } else {
            const pushRes = await this.pushTask(provider, task, {
              targetId: spec.sessionId,
              title: spec.title || `Task ${task.taskId}`,
              message:
                spec.deliveryKind === "notify"
                  ? spec.message || spec.prompt
                  : spec.targetKind === "registered" || spec.fromAgent || spec.replyTo
                  ? `${formatTaskDeliveryHeader(task.taskId, spec.sender, spec.replyTo)}\n${spec.prompt}`
                  : spec.prompt,
              cwd: spec.cwd,
              model: spec.model || "",
              effort: spec.effort || "",
              mode: spec.mode || "",
              profile: spec.profile || "",
              deliveryMode: spec.deliveryMode || "auto",
              asUser: spec.asUser !== false,
              headless: Boolean(spec.headless),
              ...(queuedSessCtx?.bin ? { bin: queuedSessCtx.bin } : {}),
              ...(queuedSessCtx?.env ? { env: queuedSessCtx.env } : {}),
              taskId: task.taskId,
              store: this.store,
            });
            task = this.store.getTask(task.taskId) || task;
            if (pushRes?.sessionId || spec.sessionId) {
              this._recordSessionIndex({
                engine: spec.engine,
                sessionId: pushRes?.sessionId || spec.sessionId,
                cwd: spec.cwd,
                title: spec.title,
              });
            }
          }
          this.emitChange({
            type: "session_dispatched",
            engine: task.engine,
            sessionId: task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`,
            taskId: task.taskId,
            delivery: "push",
            fromQueue: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err || "");
          if (["delivery_outcome_unknown", "delivery_persistence_failed"].includes(err?.issue)) {
            try {
              this.store.updateTask(nextTaskId, {
                status: err.issue === "delivery_outcome_unknown" ? "input_required" : "failed",
                statusMessage: msg || "Queued delivery requires review",
                pid: null,
              });
            } catch {}
            return false;
          }
          this._recordQuotaFailureOnTask(nextTaskId, err, { engine: spec.engine, model: spec.model || "", defaultMessage: "Queued delivery failed" });
          // Continue loop so next queued task is not stranded by an isolated error if session is idle.
          continue;
        }
        return true;
      }
    } finally {
      this._drainingKeys.delete(queueKey);
    }
    return false;
  }

  _withPiggyback(payload, fromAgent, skipPiggyback = false) {
    if (!fromAgent) return payload;
    this.store.touchAgent(fromAgent);
    if (skipPiggyback) return payload;
    const inbox = this.store.getUnreadSummary(fromAgent);
    if (!inbox) return payload;
    return { ...payload, inboxPiggyback: inbox };
  }

  probeEngines({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._probeCache.value && now - this._probeCache.at < 30_000) {
      return this._probeCache.value;
    }
    const out = [];
    for (const provider of this.providers.values()) {
      const raw = provider.probe();
      if (raw && (raw.issue !== undefined || raw.nextStep !== undefined)) {
        out.push(
          enrichProbeWithAcp(
            applyAvailabilityToProbe(raw, {
              issue: raw.issue ?? null,
              nextStep: raw.nextStep ?? "",
            }),
            { home: this.homeDir, env: this.env }
          )
        );
      } else if (raw) {
        const binName =
          raw.engine === "antigravity"
            ? ["agy"]
            : raw.engine === "workbuddy"
            ? ["codebuddy", "cbc", "workbuddy"]
            : raw.engine === "qwen-code"
            ? ["qwen", "qwen-code"]
            : [raw.engine];
        const onPath =
          typeof raw.onPath === "boolean"
            ? raw.onPath
            : raw.executable
            ? Boolean(findExecutableOnPath(binName, { env: this.env }))
            : true;
        const availability = evaluateEngineAvailability(raw, {
          onPath,
          cliEntry: raw.executable || "",
          home: this.homeDir,
          env: this.env,
          skipLiveAuthCommand: true,
        });
        out.push(enrichProbeWithAcp(applyAvailabilityToProbe(raw, availability), { home: this.homeDir, env: this.env }));
      }
      const enriched = out[out.length - 1];
      if (enriched) {
        const caps = resolveSessionControlCapabilities({ engine: enriched.engine, probe: enriched });
        if (typeof enriched.steerSupported !== "boolean") enriched.steerSupported = caps.steerSupported;
        if (typeof enriched.interruptSupported !== "boolean") enriched.interruptSupported = caps.interruptSupported;
        const launchRec = this._remoteLaunched.get(enriched.engine);
        if (launchRec) {
          if (enriched.desktopRunning || enriched.windowDetected || enriched.available || Date.now() - launchRec.launchedAt < 60_000) {
            enriched.remoteLaunched = true;
            enriched.remoteLaunchedAt = launchRec.launchedAt;
          } else {
            this._remoteLaunched.delete(enriched.engine);
          }
        }
      }
    }
    this._probeCache = { at: now, value: out };
    return out;
  }

  pickAutoEngine() {
    const probes = this.probeEngines();
    const ready = probes.find((p) => p.available);
    return ready ? ready.engine : "";
  }

  setSessionSearcher(fn) {
    this.sessionSearcher = typeof fn === "function" ? fn : null;
  }

  async listAgents({ from_agent, engine, project, query, include_sessions = true, limit = 12 } = {}, { caller = null } = {}) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    const refreshJobs = [];
    for (const provider of this.providers.values()) {
      if (typeof provider.refreshProbe === "function") {
        refreshJobs.push(provider.refreshProbe().catch(() => {}));
      }
    }
    if (refreshJobs.length > 0) {
      await Promise.all(refreshJobs);
    }

    const baseEngines = this.probeEngines({ force: refreshJobs.length > 0 });
    const quotaMap = this.quotaService
      ? await this.quotaService.getCompactQuotaMap({ maxWaitMs: this.quotaWaitMs, probes: baseEngines }).catch(() => new Map())
      : new Map();
    const engines = baseEngines.map((p) => {
      const q = quotaMap.get(p.engine) || {
        status: p.issue === "not_logged_in" ? "unauthenticated" : "unavailable",
        updatedAt: "",
        tiers: [],
        providers: [],
        observed: { sessionCount: 0 },
      };
      return { ...p, quota: q };
    });
    const probeMap = new Map(engines.map((p) => [p.engine, p]));
    const filterEngine = engine ? normalizeEngineName(engine) : "";
    const registered = this.store.listRegistered({ engine: filterEngine || undefined });
    const maxLimit = Math.max(1, Math.min(Number(limit) || 12, 50));

    let discoveredSessions = [];
    if (include_sessions) {
      const wantEngine = (name) => !filterEngine || filterEngine === name;
      const pushMetaFor = (eng) => {
        const p = probeMap.get(eng);
        const caps = resolveSessionControlCapabilities({ engine: eng, probe: p });
        return {
          supportsPush: Boolean(p?.supportsPush && p?.available),
          foregroundPush: Boolean(p?.foregroundPush),
          queueSupported: Boolean(p?.queueSupported),
          steerSupported: Boolean(p?.steerSupported ?? caps.steerSupported),
          interruptSupported: Boolean(p?.interruptSupported ?? caps.interruptSupported),
          transport: p?.transport || "none",
        };
      };
      const mapUiStatus = (st) => (st === "running" ? "busy" : st === "waiting" ? "waiting" : "idle");
      const mapScannedSession = (s) => {
        const meta = pushMetaFor(s.engine);
        const p = probeMap.get(s.engine);
        const inboxEngineOverride =
          s.engine === "zcode" || s.engine === "claude"
            ? s.inboxArmed
              ? {
                  inboxArmed: true,
                  supportsPush: true,
                  foregroundPush: true,
                  queueSupported: true,
                  steerSupported: true,
                  transport: `${s.engine}_inbox`,
                }
              : {
                  inboxArmed: false,
                  foregroundPush: Boolean(p?.windowDetected),
                  queueSupported: Boolean(s.engine === "claude" && p?.streamRpcSupported),
                  steerSupported: Boolean((s.engine === "claude" && p?.streamRpcSupported) || (!p?.cliReady && p?.windowDetected)),
                  transport:
                    s.engine === "claude" && p?.streamRpcSupported
                      ? "claude_stream_json"
                      : p?.cliReady || p?.bundledBin
                      ? `${s.engine}_cli`
                      : p?.windowDetected
                      ? "cua_ui"
                      : "inbox",
                }
            : {};
        return {
          id: s.id || `${s.engine}:${s.sessionId}`,
          agentId: formatShortAgentId(s.engine, s.sessionId),
          sessionId: s.sessionId,
          engine: s.engine,
          ...(s.title ? { title: s.title } : {}),
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.hostId ? { hostId: s.hostId } : {}),
          ...(s.hostLabel ? { hostLabel: s.hostLabel } : {}),
          status: mapUiStatus(s.status),
          ...meta,
          ...inboxEngineOverride,
          updatedAt: s.updatedAt || new Date(s.mtimeMs || 0).toISOString(),
          preview: String(s.preview || "").slice(0, 140),
        };
      };

      const cleanQuery = String(query || "").trim();
      const cleanProj = String(project || "").trim();
      let searchMeta = null;

      if (cleanQuery && typeof this.sessionSearcher === "function") {
        const searchRes = this.sessionSearcher({
          q: cleanQuery,
          engine: filterEngine,
          project: cleanProj,
          limit: maxLimit,
        });
        const matchedList = Array.isArray(searchRes?.sessions) ? searchRes.sessions : [];
        discoveredSessions = matchedList.map((s) => ({
          ...mapScannedSession(s),
          ...(s.matchSnippet ? { matchSnippet: s.matchSnippet } : {}),
          ...(Number(s.matchSeq) > 0 ? { matchSeq: Number(s.matchSeq) } : {}),
          ...(Number(s.matchCount) > 0 ? { matchCount: Number(s.matchCount) } : {}),
          ...(s.matchSource ? { matchSource: s.matchSource } : {}),
        }));
        const totalSessions = Number(searchRes?.totalMatching ?? discoveredSessions.length);
        const idxStats = searchRes?.indexStats || {};
        searchMeta = {
          query: cleanQuery,
          totalMatching: totalSessions,
          usedFts: Boolean(searchRes?.usedFts),
          indexedSessions: Number(idxStats.indexedSessions || 0),
          totalSessions: Number(idxStats.totalSessions || 0),
          totalIndexedTurns: Number(idxStats.totalIndexedTurns || 0),
        };
        const projects = discoverAgentProjects({
          homeDir: this.homeDir,
          env: this.env,
          allowedRoots: this.getAllowedRoots(),
          sessions: discoveredSessions,
          registryDir: this.store.baseDir,
        });
        const taskCap = Math.min(maxLimit, 20);
        const allRecentTasks = this.store.listTasks({ limit: 500 });
        const recentTasks = allRecentTasks.slice(0, taskCap).map((t) => ({
          taskId: t.taskId,
          status: t.status,
          engine: t.engine,
          targetAgent: t.targetAgent || undefined,
          sessionId: t.sessionId || undefined,
          title: t.title || undefined,
          transport: t.transport || undefined,
          foregroundVisible: typeof t.foregroundVisible === "boolean" ? t.foregroundVisible : undefined,
          lastUpdatedAt: t.lastUpdatedAt,
        }));
        return this._withPiggyback(
          {
            ok: true,
            engines,
            projects,
            registered,
            discoveredSessions,
            totalSessions,
            sessionsTruncated: totalSessions > discoveredSessions.length,
            searchMeta,
            recentTasks,
            totalTasks: allRecentTasks.length,
            tasksTruncated: allRecentTasks.length > recentTasks.length,
          },
          resolvedFromAgent
        );
      }

      const collected = [];
      if (wantEngine("antigravity")) {
        const ag = this.providers.get("antigravity");
        if (ag?.listSessions) {
          const agSessions = ag.listSessions({ limit: maxLimit });
          const meta = pushMetaFor("antigravity");
          for (const item of agSessions) {
            collected.push({
              id: item.id || `antigravity:${item.sessionId}`,
              ...meta,
              ...item,
            });
          }
        } else {
          collected.push(...scanAntigravitySessions(this.homeDir).map(mapScannedSession));
        }
      }

      const scannerByEngine = [
        ["codex", scanCodexSessions],
        ["claude", scanClaudeSessions],
        ["dsh", scanDshSessions],
        ["opencode", scanOpenCodeSessions],
        ["mimo", scanMiMoSessions],
        ["pi", scanPiSessions],
        ["zcode", scanZCodeSessions],
        ["workbuddy", scanWorkBuddySessions],
        ["gemini", scanGeminiSessions],
        ["doubao", scanDoubaoSessions],
        ["cursor", scanCursorSessions],
        ["accio", scanAccioSessions],
        ["factory-droid", scanFactorySessions],
        ["hermes", scanHermesSessions],
        ["openclaw", scanOpenClawSessions],
        ["moonclaw", scanMoonClawSessions],
        ["qoder", scanQoderSessions],
        ["copaw", scanCoPawSessions],
      ];
      for (const [engName, scanner] of scannerByEngine) {
        if (!wantEngine(engName)) continue;
        const provider = this.providers.get(engName);
        if (typeof provider?.listSessions === "function") {
          const customSessions = provider.listSessions({ limit: maxLimit }) || [];
          const meta = pushMetaFor(engName);
          for (const item of customSessions) {
            collected.push({
              id: item.id || `${engName}:${item.sessionId}`,
              ...meta,
              ...item,
              ...(item.cwd && !item.projectName ? { projectName: path.basename(item.cwd) } : {}),
            });
          }
        } else if (provider) {
          collected.push(...scanner(this.homeDir, "", { env: this.env }).map(mapScannedSession));
        }
      }

      const coveredEngines = new Set(["antigravity", ...scannerByEngine.map(([eng]) => eng)]);
      for (const [engName, provider] of this.providers.entries()) {
        if (coveredEngines.has(engName) || !wantEngine(engName)) continue;
        if (typeof provider?.listSessions === "function") {
          const customSessions = provider.listSessions({ limit: maxLimit }) || [];
          const meta = pushMetaFor(engName);
          for (const item of customSessions) {
            collected.push({
              id: item.id || `${engName}:${item.sessionId}`,
              ...meta,
              ...item,
              ...(item.cwd && !item.projectName ? { projectName: path.basename(item.cwd) } : {}),
            });
          }
        }
      }

      const seenIds = new Set(collected.map((item) => item?.id).filter(Boolean));
      const acpSessions = this.acpManager.listKnownSessions({ engine: filterEngine });
      const acpById = new Map(acpSessions.filter((s) => s?.id).map((s) => [s.id, s]));
      for (const acpSess of acpSessions) {
        if (!wantEngine(acpSess.engine)) continue;
        if (!seenIds.has(acpSess.id)) {
          seenIds.add(acpSess.id);
          collected.push({
            agentId: formatShortAgentId(acpSess.engine, acpSess.sessionId),
            ...acpSess,
          });
        }
      }

      const activeTasksBySession = new Map();
      for (const t of this.store.listTasks({ limit: 200 })) {
        if (!t?.sessionId || TERMINAL_TASK_STATUSES.has(t.status)) continue;
        const sKey = `${normalizeEngineName(t.engine)}:${t.sessionId}`;
        const bucket = activeTasksBySession.get(sKey) || { waitingTask: null, workingTask: null, queuedCount: 0 };
        if (t.status === "input_required" && !bucket.waitingTask) bucket.waitingTask = t;
        else if (t.status === "working" && !bucket.workingTask) bucket.workingTask = t;
        else if (t.status === "queued") bucket.queuedCount += 1;
        activeTasksBySession.set(sKey, bucket);
      }
      for (const item of collected) {
        if (!item?.id) continue;
        const acpLive = acpById.get(item.id);
        const taskInfo = activeTasksBySession.get(item.id);
        if (taskInfo?.waitingTask) {
          item.status = "waiting";
          item.uiStatus = formatTaskUiStatus(taskInfo.waitingTask);
          item.waitingApproval = item.uiStatus === "waiting_approval";
          item.activeTaskId = taskInfo.waitingTask.taskId;
        } else if (acpLive?.status === "waiting") {
          item.status = "waiting";
          item.uiStatus = "waiting_approval";
          item.waitingApproval = true;
        } else if (taskInfo?.workingTask) {
          if (item.status !== "waiting") {
            item.status = "busy";
            item.uiStatus = "busy";
          }
          item.activeTaskId = taskInfo.workingTask.taskId;
        } else if (acpLive?.status === "running" || acpLive?.status === "busy") {
          if (item.status !== "waiting") {
            item.status = "busy";
            item.uiStatus = "busy";
          }
        } else if (item.status === "waiting") {
          item.uiStatus = "waiting";
        }
        if (taskInfo?.queuedCount > 0) {
          item.queuedCount = taskInfo.queuedCount;
        }
      }

      const filteredByProj = cleanProj
        ? (() => {
            const targetKey = normalizeProjectPathKey(cleanProj);
            const lowerProj = cleanProj.toLowerCase();
            return collected.filter((s) => {
              if (s.cwd && normalizeProjectPathKey(s.cwd) === targetKey) return true;
              const bn = s.projectName || (s.cwd ? path.basename(s.cwd) : "");
              return Boolean(bn && bn.toLowerCase() === lowerProj);
            });
          })()
        : collected;

      const filteredCollected = cleanQuery
        ? (() => {
            const tokens = cleanQuery.toLowerCase().split(/\s+/).filter(Boolean);
            const matched = filteredByProj.filter((s) => {
              const hay = `${s.title || ""} ${s.preview || ""} ${s.cwd || ""} ${s.projectName || ""} ${s.id || ""} ${s.sessionId || ""} ${s.engine || ""}`.toLowerCase();
              return tokens.every((tok) => hay.includes(tok));
            });
            searchMeta = {
              query: cleanQuery,
              totalMatching: matched.length,
              usedFts: false,
              fallbackMetadataOnly: true,
            };
            return matched;
          })()
        : filteredByProj;

      const totalSessions = filteredCollected.length;
      discoveredSessions = filteredCollected
        .sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0))
        .slice(0, maxLimit);
      for (const s of collected) {
        if (s?.sessionId && s?.engine) {
          this._recordSessionIndex({
            engine: s.engine,
            sessionId: s.sessionId,
            cwd: s.cwd || "",
            title: s.title || "",
            updatedAt: s.updatedAt || "",
          });
        }
      }

      const projects = discoverAgentProjects({
        homeDir: this.homeDir,
        env: this.env,
        allowedRoots: this.getAllowedRoots(),
        sessions: discoveredSessions,
        registryDir: this.store.baseDir,
      });
      const taskCap = Math.min(maxLimit, 20);
      const allRecentTasks = this.store.listTasks({ limit: 500 });
      const recentTasks = allRecentTasks.slice(0, taskCap).map((t) => ({
        taskId: t.taskId,
        status: t.status,
        engine: t.engine,
        targetAgent: t.targetAgent || undefined,
        sessionId: t.sessionId || undefined,
        title: t.title || undefined,
        transport: t.transport || undefined,
        foregroundVisible: typeof t.foregroundVisible === "boolean" ? t.foregroundVisible : undefined,
        lastUpdatedAt: t.lastUpdatedAt,
      }));

      return this._withPiggyback(
        {
          ok: true,
          engines,
          projects,
          registered,
          discoveredSessions,
          totalSessions,
          sessionsTruncated: totalSessions > discoveredSessions.length,
          ...(searchMeta ? { searchMeta } : {}),
          recentTasks,
          totalTasks: allRecentTasks.length,
          tasksTruncated: allRecentTasks.length > recentTasks.length,
        },
        resolvedFromAgent
      );
    }

    const projects = discoverAgentProjects({
      homeDir: this.homeDir,
      env: this.env,
      allowedRoots: this.getAllowedRoots(),
      sessions: discoveredSessions,
      registryDir: this.store.baseDir,
    });
    const taskCap = Math.min(maxLimit, 20);
    const allRecentTasks = this.store.listTasks({ limit: 500 });
    const recentTasks = allRecentTasks.slice(0, taskCap).map((t) => ({
      taskId: t.taskId,
      status: t.status,
      engine: t.engine,
      targetAgent: t.targetAgent || undefined,
      sessionId: t.sessionId || undefined,
      title: t.title || undefined,
      transport: t.transport || undefined,
      foregroundVisible: typeof t.foregroundVisible === "boolean" ? t.foregroundVisible : undefined,
      lastUpdatedAt: t.lastUpdatedAt,
    }));

    return this._withPiggyback(
      {
        ok: true,
        engines,
        projects,
        registered,
        discoveredSessions,
        totalSessions: discoveredSessions.length,
        sessionsTruncated: false,
        recentTasks,
        totalTasks: allRecentTasks.length,
        tasksTruncated: allRecentTasks.length > recentTasks.length,
      },
      resolvedFromAgent
    );
  }

  async registerAgent(
    {
      agent_id,
      aliases,
      engine,
      role,
      workspace,
      delivery_mode,
      target_id,
      status,
      ttl_seconds,
      from_agent,
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    let resolvedWorkspace = "";
    if (workspace) {
      resolvedWorkspace = await this.resolveAllowedCwd(workspace);
    }
    let normalizedEngine = engine ? normalizeEngineName(engine) : "";
    let cleanTargetId = String(target_id || "").trim();
    const parsedTargetRef = cleanTargetId ? parseEngineSessionTarget(cleanTargetId) : null;
    if (parsedTargetRef) {
      if (!normalizedEngine) normalizedEngine = parsedTargetRef.engine;
      cleanTargetId = parsedTargetRef.sessionId;
    }
    if (cleanTargetId && normalizedEngine && normalizedEngine !== "custom" && !isCanonicalCandidateSessionId(normalizedEngine, cleanTargetId)) {
      const res = this._resolveSessionCandidate({ engine: normalizedEngine, rawId: cleanTargetId });
      if (res.status === "ambiguous") {
        this._throwAmbiguousSessionError(target_id, res.matches, normalizedEngine);
      }
      if (res.status === "resolved") {
        cleanTargetId = res.match.sessionId;
      } else if (isShortOrInvalidSessionId(normalizedEngine, cleanTargetId)) {
        this._throwSessionNotFoundError(target_id, normalizedEngine);
      }
    }
    const inferredDelivery =
      delivery_mode ||
      (normalizedEngine === "antigravity" || (cleanTargetId && isUuid(cleanTargetId)) ? "push" : "inbox");

    const record = this.store.registerAgent({
      agentId: agent_id,
      aliases,
      engine: normalizedEngine || (inferredDelivery === "push" && isUuid(cleanTargetId) ? "antigravity" : "custom"),
      role,
      workspace: resolvedWorkspace,
      deliveryMode: inferredDelivery,
      targetId: cleanTargetId,
      status,
      ttlSeconds: ttl_seconds,
      implicit: false,
    });
    if (record.targetId && record.engine && record.engine !== "custom") {
      this._recordSessionIndex({
        engine: record.engine,
        sessionId: record.targetId,
        cwd: record.workspace,
        title: record.agentId,
        updatedAt: record.lastSeenAt,
      });
    }

    await this.audit({
      tool: "agent_register",
      agentId: record.agentId,
      engine: record.engine,
      deliveryMode: record.deliveryMode,
    });

    const effectiveCaller = resolvedFromAgent || record.agentId;
    return this._withPiggyback(
      {
        ok: true,
        agent: {
          ...record,
          supportsPush:
            record.deliveryMode === "push" && Boolean(record.targetId || record.engine === "antigravity"),
        },
      },
      effectiveCaller
    );
  }

  async pushTask(provider, task, params) {
    const preBaseline =
      typeof provider?.captureBaseline === "function" && params?.targetId
        ? provider.captureBaseline(params.targetId)
        : null;
    if (task?.taskId) {
      const prePatch = { pushing: true };
      if (preBaseline && typeof preBaseline === "object") {
        Object.assign(prePatch, preBaseline);
      }
      this.store.updateTask(task.taskId, prePatch);
    }
    try {
      const pushRes = await provider.pushMessage(params);
      if (task?.taskId) {
        const patch = { pushing: false };
        const baseline =
          pushRes && typeof pushRes === "object" && pushRes.baseline && typeof pushRes.baseline === "object"
            ? pushRes.baseline
            : preBaseline;
        if (baseline && typeof baseline === "object") {
          Object.assign(patch, baseline);
        }
        if (pushRes?.pid) {
          patch.pid = pushRes.pid;
          patch.remoteStopSupported = true;
        } else if (typeof pushRes?.remoteStopSupported === "boolean") {
          patch.remoteStopSupported = pushRes.remoteStopSupported;
        }
        if (pushRes?.transport) {
          patch.transport = pushRes.transport;
        }
        if (typeof pushRes?.foregroundVisible === "boolean") {
          patch.foregroundVisible = pushRes.foregroundVisible;
        }
        if (typeof pushRes?.remoteStopSupported === "boolean") {
          patch.remoteStopSupported = pushRes.remoteStopSupported;
        }
        if (pushRes?.sessionId) {
          this._recordSessionIndex({
            engine: task.engine,
            sessionId: pushRes.sessionId,
            cwd: params?.cwd || task.cwd,
            title: params?.title || task.title,
          });
        }
        if (Object.keys(patch).length > 0) {
          this.store.updateTask(task.taskId, patch);
        }
      }
      return pushRes;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "");
      const quota =
        err?.quota ||
        detectQuotaSignal(msg, { engine: task?.engine, model: params?.model || task?.model, errorContext: true, nowMs: Date.now() });
      const quotaMsg = quota ? (/额度不足或请求受限/.test(msg) ? msg : formatQuotaSystemMessage(quota)) : "";
      if (quotaMsg && task?.taskId) {
        try { this.store.appendTaskOutput(task.taskId, `\n[system] ${quotaMsg}\n`); } catch {}
      }
      try {
        this.store.updateTask(task.taskId, {
          pushing: false,
          status: err?.issue === "delivery_outcome_unknown" ? "input_required" : "failed",
          statusMessage: quotaMsg || msg || "Provider delivery failed",
          pid: null,
          ...(err?.issue !== "delivery_outcome_unknown"
            ? { error: { code: -32000, message: quotaMsg || msg || "Provider delivery failed", ...(quota ? { quota } : {}) } }
            : {}),
        });
      } catch (storeError) {
        if (!["delivery_outcome_unknown", "delivery_persistence_failed"].includes(err?.issue)) throw storeError;
      }
      if (err && typeof err === "object" && (err.issue || err.nextStep)) {
        if (quota && !err.quota) err.quota = quota;
        throw err;
      }
      if (quota) {
        const quotaErr = createStructuredError(quotaMsg, {
          engine: task?.engine || "",
          issue: "quota_exhausted",
          nextStep: "请更换模型或等待恢复后重试。",
        });
        quotaErr.quota = quota;
        throw quotaErr;
      }
      throw new Error(`Provider delivery failed for task ${task.taskId}.`);
    }
  }

  async _checkQuotaBeforeDispatch(targetEngine, model = "") {
    if (!targetEngine || targetEngine === "auto") return;
    const effectiveModel = String(model || "").trim() || resolveEngineDefaultModelOverride(targetEngine, this._getEffectiveEnv());
    if (!effectiveModel || !this.quotaService?.getCompactQuotaMap) return;
    const quotas = await this.quotaService.getCompactQuotaMap({ maxWaitMs: this.quotaWaitMs }).catch(() => new Map());
    const signal = exhaustedQuotaForModel(quotas.get(targetEngine), targetEngine, effectiveModel);
    if (!signal) return;
    const message = formatQuotaSystemMessage(signal);
    const err = createStructuredError(message, { engine: targetEngine, issue: "quota_exhausted", nextStep: "请更换模型或等待恢复后重试。" });
    err.quota = signal;
    throw err;
  }

  _recordQuotaFailureOnTask(taskId, err, { engine = "", model = "", defaultMessage = "Task failed" } = {}) {
    const rawMsg = err instanceof Error ? err.message : String(err || "");
    const quota = err?.quota || detectQuotaSignal(rawMsg, { engine, model, errorContext: true, nowMs: Date.now() });
    const message = quota
      ? (/额度不足或请求受限/.test(rawMsg) ? rawMsg : formatQuotaSystemMessage(quota))
      : rawMsg || defaultMessage;
    if (quota && taskId) {
      try { this.store.appendTaskOutput(taskId, `\n[system] ${message}\n`); } catch {}
    }
    try {
      const updated = this.store.updateTask(taskId, {
        status: "failed",
        statusMessage: message,
        pid: null,
        error: { code: -32000, message, ...(quota ? { quota } : {}) },
      });
      if (updated?.targetAgent) this._syncRegisteredAgentStatus(updated.targetAgent);
      this.emitChange({
        type: "task_updated",
        taskId,
        engine: updated?.engine || engine || "",
        sessionId: updated?.sessionId || "",
        status: "failed",
        uiStatus: "error",
        ...(quota ? { quota } : {}),
      });
    } catch {}
    return { quota, message };
  }

  async manageProject(
    {
      action = "list",
      project = "",
      name = "",
      path: explicitPath = "",
      cwd = "",
      parent_dir = "",
      git_init,
      engines,
      engine = "",
      query = "",
      limit = 30,
      from_agent = "",
    } = {},
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    const mode = String(action || "list").trim().toLowerCase();

    if (mode === "list") {
      const agentsRes = await this.listAgents(
        {
          from_agent,
          engine: engine || undefined,
          include_sessions: true,
          limit: 50,
        },
        { caller }
      );
      let projects = Array.isArray(agentsRes?.projects) ? agentsRes.projects : [];
      const cleanEngine = engine ? normalizeEngineName(engine) : "";
      if (cleanEngine) {
        projects = projects.filter((p) => Array.isArray(p.engines) && p.engines.includes(cleanEngine));
      }
      const cleanQuery = String(query || project || name || "").trim().toLowerCase();
      if (cleanQuery) {
        projects = projects.filter(
          (p) =>
            String(p.name || "").toLowerCase().includes(cleanQuery) ||
            String(p.path || "").toLowerCase().includes(cleanQuery)
        );
      }
      const capped = projects.slice(0, Math.max(1, Math.min(Number(limit) || 30, 100)));
      return this._withPiggyback(
        {
          ok: true,
          action: "list",
          count: capped.length,
          totalCount: projects.length,
          truncated: projects.length > capped.length,
          projects: capped,
        },
        resolvedFromAgent
      );
    }

    if (mode !== "create" && mode !== "register") {
      throw new Error(`Unsupported agent_project action '${action}'. Use 'list', 'create', or 'register'.`);
    }

    const result = await createOrRegisterAgentProject({
      action: mode,
      project,
      name,
      path: explicitPath,
      cwd,
      parent_dir,
      git_init,
      engines,
      homeDir: this.homeDir,
      allowedRoots: this.getAllowedRoots(),
      defaultCwd: this.defaultCwd,
      resolveAllowedCwd: this.resolveAllowedCwd,
      registryDir: this.store.baseDir,
      providers: this.providers,
    });

    await this.audit({
      tool: "agent_project",
      action: mode,
      project: result.project?.name,
      path: result.project?.path,
      registeredCount: result.registeredEngines?.length || 0,
    });
    this.emitChange({
      type: "projects_updated",
      action: mode,
      path: result.project?.path || "",
    });
    return this._withPiggyback(result, resolvedFromAgent);
  }

  async dispatchTask(
    {
      target = "",
      engine = "",
      prompt,
      project = "",
      cwd,
      create_project = false,
      git_init = true,
      new_session = false,
      interrupt = false,
      delivery_mode = "",
      title = "",
      model = "",
      effort = "",
      profile = "",
      preset = "",
      mode = "",
      sandbox = "",
      approvalPolicy = "",
      as_user = true,
      headless = false,
      wait_seconds = 0,
      from_agent = "",
      from_session = "",
      reply_to = "",
      ttl_seconds,
      contextBlocks = null,
      handoffMeta = null,
      botContext = null,
      _committeeSubtask = false,
    },
    { caller = null, originalSessionKey = "" } = {}
  ) {
    if (!String(prompt || "").trim()) {
      throw new Error("prompt is required.");
    }
    const parsedSlash = parseSlashPresetCommand(prompt);
    const activePresetId = normalizeWorkflowPresetId(preset || parsedSlash.presetId);
    const activePresetMeta = activePresetId ? WORKFLOW_PRESETS[activePresetId] : null;
    if (activePresetMeta) {
      const directive = buildWorkflowPresetInstruction({
        presets: [activePresetId],
        profileArg: parsedSlash.profileArg,
        forwardedSkills: parsedSlash.forwardedSkills,
      });
      const bodyText = parsedSlash.matched ? parsedSlash.remainingPrompt : String(prompt || "").trim();
      prompt = [directive, bodyText].filter(Boolean).join("\n\n");
      if (!title) {
        const shortTopic = (bodyText || activePresetMeta.slash).replace(/\s+/g, " ").slice(0, 60);
        title = `${activePresetMeta.titlePrefix} ${shortTopic}`.trim();
      }
      if (activePresetMeta.prefersNewSession && !new_session && !String(target || "").includes(":")) {
        new_session = true;
      }
    }
    const { resolvedFromAgent, resolvedFromSession, resolvedSender, resolvedReplyTo } = resolveCallerOrigin(
      { from_agent, from_session, reply_to },
      caller
    );
    if (resolvedFromAgent) {
      this.store.touchAgent(resolvedFromAgent);
    }

    let projectTarget = null;
    try {
      projectTarget = await resolveProjectTarget({
        project,
        cwd,
        homeDir: this.homeDir,
        allowedRoots: this.getAllowedRoots(),
        resolveAllowedCwd: this.resolveAllowedCwd,
        registryDir: this.store.baseDir,
      });
    } catch (err) {
      if (!create_project || (!String(project || "").trim() && !String(cwd || "").trim())) {
        throw err;
      }
      const createdProj = await createOrRegisterAgentProject({
        action: "create",
        project,
        name: project,
        path: !project && cwd ? cwd : "",
        cwd,
        git_init,
        homeDir: this.homeDir,
        allowedRoots: this.getAllowedRoots(),
        defaultCwd: this.defaultCwd,
        resolveAllowedCwd: this.resolveAllowedCwd,
        registryDir: this.store.baseDir,
        providers: this.providers,
      });
      this.emitChange({ type: "projects_updated", action: "create", path: createdProj.project.path });
      projectTarget = {
        cwd: createdProj.project.path,
        projectName: createdProj.project.name,
        git: null,
        matchedBy: "created",
      };
    }
    const resolvedCwd = projectTarget.cwd;
    const ttlMs = ttl_seconds ? Math.max(60, Number(ttl_seconds)) * 1000 : DEFAULT_TASK_TTL_MS;
    let rawTargetInput = String(target || "").trim();
    let rawEngineInput = String(engine || "").trim();
    let forceAcp = String(profile || "").trim().toLowerCase() === "acp";
    if (/^acp:/i.test(rawEngineInput)) {
      forceAcp = true;
      rawEngineInput = rawEngineInput.slice(4).trim();
    }
    if (!forceAcp && /^acp:/i.test(rawTargetInput)) {
      const maybeEng = normalizeEngineName(rawTargetInput.slice(4));
      if (ENGINE_NAMES.has(maybeEng)) {
        forceAcp = true;
        rawTargetInput = maybeEng;
      }
    }
    const cleanTarget = rawTargetInput;
    const cleanEngine = rawEngineInput ? normalizeEngineName(rawEngineInput) : "";
    const normalizedTargetEngine = cleanTarget ? normalizeEngineName(cleanTarget) : "";

    const forceNewSession = Boolean(new_session);
    const resolvedSpec = this._resolveTargetSpec({ cleanTarget, cleanEngine, forceNewSession });
    // The local workroom passes the full bound key out of band. Never
    // reinterpret it as a registered agent, a prefix or a new-session target.
    if (originalSessionKey) {
      if (resolvedSpec.kind !== "session" || !["codex", "opencode"].includes(resolvedSpec.engine) ||
          resolvedSpec.engine + ":" + resolvedSpec.sessionId !== originalSessionKey) {
        throw new Error("The bound conversation is no longer available.");
      }
      profile = "rpc";
    }
    const registeredTarget = resolvedSpec.kind === "registered" ? resolvedSpec.registeredTarget : null;
    const checkQuotaBeforeDispatch = async (targetEngine) => this._checkQuotaBeforeDispatch(targetEngine, model);
    if (resolvedSpec.kind === "session" || resolvedSpec.kind === "engine" || registeredTarget?.engine) {
      const targetEngine = registeredTarget ? normalizeEngineName(registeredTarget.engine) : resolvedSpec.engine;
      if (targetEngine && targetEngine !== "auto") await checkQuotaBeforeDispatch(targetEngine);
    }
    if (registeredTarget?.workspace) await this.resolveAllowedCwd(registeredTarget.workspace);
    const strictProjectWindow = Boolean(String(project || "").trim() || String(cwd || "").trim() || registeredTarget?.workspace);

    const effectiveDeliveryMode = normalizeDeliveryMode({
      deliveryMode: delivery_mode,
      interrupt,
    });
    const effectiveInterrupt = effectiveDeliveryMode === "interrupt";

    let chosenEngine = "";
    let task = null;
    let delivery = "direct";
    let transport = "";
    let foregroundVisible;
    let queued = false;
    let queuePosition = 0;
    let queuePriority = "";
    let queueKey = "";
    let blockingTaskId = "";
    let interruptedTaskIds = [];
    let externalInterrupted = false;
    let steered = false;
    let steerStrategy = "";
    let steerTargetTaskId = "";
    let steerFallback = "";
    let steerHint = "";
    let sessionRebound = false;
    let previousSessionId = "";

    const checkBusyAndQueueOrPreempt = async ({
      targetKind,
      targetAgentName,
      targetEngine,
      targetSessionId,
      provider,
      probe,
      useAcp = false,
      effectiveCwd,
      taskTitle,
      dispatchMessage,
    }) => {
      const qKey = buildSessionQueueKey(targetEngine, targetSessionId, targetSessionId ? "" : targetAgentName);
      if (!qKey) return { handled: false, qKey: "" };
      queueKey = qKey;

      const liveState = await this._inspectLiveSessionState({
        engine: targetEngine,
        sessionId: targetSessionId,
        targetAgent: targetKind === "registered" ? targetAgentName : "",
        provider,
        useAcp,
        checkExternalBusy: true,
      });
      const existingTasks = liveState.existingTasks;
      const nativeQueue = this._isNativeQueueEligible({
        engine: targetEngine,
        sessionId: targetSessionId,
        probe,
        headless: Boolean(headless),
        activeTasks: existingTasks,
        deliveryMode: effectiveDeliveryMode,
      });

      const isBusy = liveState.isBusy;
      const isWaiting = liveState.isWaiting;
      const extBusy = liveState.extBusy;
      if (originalSessionKey && (isBusy || isWaiting)) {
        throw new Error("The original conversation is busy. Try again after the current turn.");
      }

      const enqueueHubTask = ({ priority = "normal", fallbackReason = "", hint = "" } = {}) => {
        const activeBlocker =
          existingTasks.find((t) => t.status === "working" || t.status === "input_required") ||
          existingTasks[0] ||
          null;
        blockingTaskId = activeBlocker?.taskId || "";
        const caps = resolveSessionControlCapabilities({ engine: targetEngine, probe, useAcp });
        task = this.store.createTask({
          engine: targetEngine,
          targetAgent: targetAgentName,
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          sessionId: targetSessionId,
          title: taskTitle,
          prompt,
          cwd: effectiveCwd,
          status: "queued",
          statusMessage:
            priority === "high"
              ? blockingTaskId
                ? `Priority-queued behind ${blockingTaskId} for ${targetEngine} session`
                : `Priority-queued waiting for ${targetEngine} session`
              : blockingTaskId
              ? `Queued behind ${blockingTaskId} until ${targetEngine} session is idle`
              : `Queued waiting for ${targetEngine} session to become idle`,
          ttlMs,
          remoteStopSupported: useAcp ? true : caps.interruptSupported,
          queuedDispatch: {
            queueKey: qKey,
            priority,
            deliveryMode: effectiveDeliveryMode === "steer" ? "auto" : effectiveDeliveryMode,
            targetKind,
            targetAgent: targetAgentName,
            engine: targetEngine,
            sessionId: targetSessionId,
            prompt,
            message: dispatchMessage,
            cwd: effectiveCwd,
            title: taskTitle,
            model,
            effort,
            profile,
            mode,
            asUser: as_user !== false,
            headless: Boolean(headless),
            useAcp: Boolean(useAcp),
            sender: resolvedSender,
            replyTo: resolvedReplyTo,
            fromAgent: resolvedFromAgent,
            ttlMs,
            blockingTaskId,
          },
        });
        queuePosition = this._enqueueToSessionQueue(qKey, task.taskId, { priority });
        if (priority === "high") queuePriority = "high";
        this._ensureMonitorTimer();
        delivery = "queue";
        transport = useAcp ? "acp" : probe?.transport || "";
        foregroundVisible = useAcp ? false : probe?.foregroundPush;
        queued = true;
        if (fallbackReason) steerFallback = fallbackReason;
        if (hint) steerHint = hint;
        if (targetKind === "registered") {
          this._syncRegisteredAgentStatus(targetAgentName);
        }
        return { handled: true, qKey };
      };

      if (effectiveInterrupt) {
        const intRes = await this._interruptSessionAndSettle({
          engine: targetEngine,
          sessionId: targetSessionId,
          targetAgent: targetKind === "registered" ? targetAgentName : "",
          provider,
          probe,
          useAcp,
          cwd: effectiveCwd,
          strictProjectWindow,
          existingTasks,
          extBusy,
          reason: "Interrupted by newer task (interrupt=true)",
        });
        interruptedTaskIds = intRes.interruptedTaskIds;
        externalInterrupted = intRes.externalInterrupted;
        return { handled: false, qKey };
      }

      if (effectiveDeliveryMode === "steer") {
        if (!isBusy) {
          return { handled: false, qKey };
        }
        if (isWaiting) {
          return enqueueHubTask({
            priority: "high",
            fallbackReason: "waiting_interaction",
            hint: `Session is waiting for approval or user input; call agent_notify to reply, or pass delivery_mode='interrupt' to abort and redirect.`,
          });
        }
        if (!useAcp && typeof provider?.steer === "function") {
          const activePrimary =
            existingTasks.find((t) => t.status === "working") || existingTasks[0] || null;
          const steerTask = this.store.createTask({
            engine: targetEngine,
            targetAgent: targetAgentName,
            fromAgent: resolvedFromAgent,
            fromSession: resolvedFromSession,
            replyTo: resolvedReplyTo,
            sessionId: targetSessionId,
            title: taskTitle,
            prompt,
            cwd: effectiveCwd,
            ttlMs,
            remoteStopSupported: resolveSessionControlCapabilities({ engine: targetEngine, probe, useAcp }).interruptSupported,
          });
          const isHumanUiRelay = resolvedFromAgent === "web-ui" && !resolvedReplyTo && targetKind !== "registered";
          const formattedMsg =
            !isHumanUiRelay && (targetKind === "registered" || resolvedSender || resolvedReplyTo)
              ? `${formatTaskDeliveryHeader(steerTask.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}`
              : prompt;
          const steerRes = await provider
            .steer({
              targetId: targetSessionId,
              title: taskTitle,
              message: formattedMsg,
              cwd: effectiveCwd,
              model,
              effort,
              mode,
              profile,
              asUser: as_user !== false,
              headless: Boolean(headless),
              fromAgent: resolvedFromAgent || "",
              taskId: steerTask.taskId,
              store: this.store,
            })
            .catch((err) => {
              if (["delivery_outcome_unknown", "delivery_persistence_failed"].includes(err?.issue)) {
                try {
                  this.store.updateTask(steerTask.taskId, {
                    status: err.issue === "delivery_outcome_unknown" ? "input_required" : "failed",
                    statusMessage: err.issue === "delivery_outcome_unknown" ? "Delivery outcome unknown; check the target session before retrying" : "Delivery state could not be saved; message was not sent",
                  });
                } catch {}
                throw err;
              }
              return { supported: false, reason: "steer_call_failed" };
            });

          if (steerRes && steerRes.supported !== false && steerRes.delivered) {
            const latestSteerTask = this.store.getTask(steerTask.taskId) || steerTask;
            const strategy = steerRes.steerStrategy || resolveSessionControlCapabilities({ engine: targetEngine, probe }).steerStrategy;
            const targetTid = steerRes.targetTaskId || activePrimary?.taskId || "";
            const didSteer = steerRes.steered !== false;
            if (didSteer && latestSteerTask.status === "working") {
              task = this.store.updateTask(steerTask.taskId, {
                status: "completed",
                statusMessage: `Steered active ${targetEngine} session (${strategy})`,
                ...(steerRes.transport ? { transport: steerRes.transport } : {}),
                ...(typeof steerRes.foregroundVisible === "boolean"
                  ? { foregroundVisible: steerRes.foregroundVisible }
                  : {}),
                ...(steerRes.sessionId ? { sessionId: steerRes.sessionId } : {}),
                result: {
                  summary: steerRes.output || `Steered active ${targetEngine} turn.`,
                  sessionId: steerRes.sessionId || targetSessionId || undefined,
                  steered: true,
                  steerStrategy: strategy,
                  ...(targetTid ? { targetTaskId: targetTid } : {}),
                },
              });
            } else {
              task = this.store.getTask(steerTask.taskId) || steerTask;
            }
            delivery = "push";
            transport = steerRes.transport || task.transport || probe?.transport || "";
            foregroundVisible =
              typeof steerRes.foregroundVisible === "boolean" ? steerRes.foregroundVisible : task.foregroundVisible;
            steered = didSteer;
            steerStrategy = strategy;
            steerTargetTaskId = targetTid;
            if (!didSteer && steerRes.queued) {
              queued = true;
            }
            return { handled: true, qKey };
          }
          // Native steer unsupported on this live transport; discard placeholder task and priority-queue cleanly.
          this.store.updateTask(steerTask.taskId, {
            status: "cancelled",
            statusMessage: "Replaced by priority queue fallback",
            pid: null,
          });
        }
        return enqueueHubTask({
          priority: "high",
          fallbackReason: "priority_queue",
          hint: formatSteerFallbackHint({
            engine: targetEngine,
            transport: useAcp ? "acp" : probe?.transport || targetEngine,
          }),
        });
      }

      if (nativeQueue) {
        return { handled: false, qKey };
      }

      if (!isBusy) {
        return { handled: false, qKey };
      }

      return enqueueHubTask({ priority: "normal" });
    };

    if (registeredTarget) {
      const regEngine = normalizeEngineName(registeredTarget.engine);
      const regProvider = this.providers.get(regEngine);
      if (typeof regProvider?.refreshProbe === "function") {
        await regProvider.refreshProbe().catch(() => {});
      }
      const regProbe = regProvider?.probe();
      const canPushProvider = registeredTarget.deliveryMode === "push" && Boolean(regProbe?.available);
      const effectiveTargetId = resolvedSpec.resolvedTargetId || registeredTarget.targetId || "";

      if (canPushProvider && (effectiveTargetId || regProbe?.windowDetected)) {
        const provider = regProvider;
        chosenEngine = regEngine;
        const regCwd = registeredTarget.workspace || resolvedCwd;
        const regTitle = title || `Task for ${registeredTarget.agentId}`;
        if (effectiveTargetId) {
          this._recordSessionIndex({
            engine: chosenEngine,
            sessionId: effectiveTargetId,
            cwd: regCwd,
            title: regTitle,
          });
        }
        const gate = await checkBusyAndQueueOrPreempt({
          targetKind: "registered",
          targetAgentName: registeredTarget.agentId,
          targetEngine: chosenEngine,
          targetSessionId: effectiveTargetId,
          provider,
          probe: regProbe,
          useAcp: false,
          effectiveCwd: regCwd,
          taskTitle: regTitle,
          dispatchMessage: prompt,
        });
        if (!gate.handled) {
          task = this.store.createTask({
            engine: chosenEngine,
            targetAgent: registeredTarget.agentId,
            fromAgent: resolvedFromAgent,
            fromSession: resolvedFromSession,
            replyTo: resolvedReplyTo,
            sessionId: effectiveTargetId,
            model,
            title: regTitle,
            prompt,
            cwd: regCwd,
            ttlMs,
            remoteStopSupported: chosenEngine !== "antigravity",
          });
          if (interruptedTaskIds.length > 0) {
            task = this.store.updateTask(task.taskId, { interruptedTaskIds }) || task;
          }
          const pushRes = await this.pushTask(provider, task, {
            targetId: effectiveTargetId,
            title: title || `Task ${task.taskId}`,
            message: `${formatTaskDeliveryHeader(task.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}`,
            cwd: regCwd,
            model,
            effort,
            mode,
            profile,
            deliveryMode: effectiveDeliveryMode,
            asUser: as_user !== false,
            headless: Boolean(headless),
            taskId: task.taskId,
            store: this.store,
          });
          transport = pushRes?.transport || "";
          foregroundVisible = pushRes?.foregroundVisible;
          if (pushRes?.steered) {
            steered = true;
            steerStrategy = pushRes.steerStrategy || steerStrategy;
            steerTargetTaskId = pushRes.targetTaskId || steerTargetTaskId;
          }
          task = this.store.getTask(task.taskId) || task;
          this.store.setAgentStatus(registeredTarget.agentId, "busy");
          delivery = "push";
        }
      } else if (canPushProvider && !effectiveTargetId) {
        chosenEngine = regEngine;
      } else {
        chosenEngine = regEngine || "custom";
        task = this.store.createTask({
          engine: chosenEngine,
          targetAgent: registeredTarget.agentId,
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          title: title || `Task for ${registeredTarget.agentId}`,
          prompt,
          cwd: registeredTarget.workspace || resolvedCwd,
          status: "working",
          statusMessage: `Queued in inbox for ${registeredTarget.agentId}`,
          ttlMs,
          remoteStopSupported: false,
        });
        this.store.enqueueMessage({
          toAgent: registeredTarget.agentId,
          fromAgent: resolvedFromAgent || "orchestrator",
          title: title || `Task ${task.taskId}`,
          content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${prompt}` : prompt,
          taskId: task.taskId,
          delivery: "inbox",
        });
        this.store.setAgentStatus(registeredTarget.agentId, "busy");
        delivery = "inbox";
      }
    } else if (resolvedSpec.kind === "session") {
      const sessionSpec = { engine: resolvedSpec.engine, sessionId: resolvedSpec.sessionId };
      const provider = this.providers.get(sessionSpec.engine);
      if (typeof provider?.refreshProbe === "function") {
        const preProbe = provider.probe?.();
        const fastProbe = Boolean(
          preProbe?.available && preProbe?.cliReady && preProbe?.transport && preProbe.transport !== "cua_ui"
        );
        const probeOptions = originalSessionKey && sessionSpec.engine === "opencode"
          ? { discoveredOnly: true }
          : fastProbe ? { fast: true } : undefined;
        await provider.refreshProbe(probeOptions).catch(() => {});
      }
      const latestProbe = provider?.probe();
      const acpInfo = detectAcpAgent(sessionSpec.engine, { home: this.homeDir, env: this.env });
      const acpCapable = Boolean(
        acpInfo.acpSupported ||
          this.acpManager.hasSession(sessionSpec.sessionId) ||
          this.acpManager.hasCustomClientFactory
      );
      const useAcpSession = Boolean(
        !originalSessionKey && !provider?.usesCustomSpawnCli &&
          acpCapable &&
          (forceAcp ||
            latestProbe?.transport === "acp" ||
            this.acpManager.hasSession(sessionSpec.sessionId) ||
            (resolvedFromAgent === "web-ui" &&
              sessionSpec.engine === "antigravity" &&
              !latestProbe?.running &&
              !latestProbe?.foregroundPush))
      );

      if (!useAcpSession && (!provider || !latestProbe?.available || typeof provider.pushMessage !== "function")) {
        const availability = latestProbe
          ? latestProbe.issue !== undefined
            ? { issue: latestProbe.issue, nextStep: latestProbe.nextStep || "" }
            : evaluateEngineAvailability(latestProbe, { home: this.homeDir, skipLiveAuthCommand: true })
          : evaluateEngineAvailability({ engine: sessionSpec.engine, installed: false, available: false });
        throw createStructuredError(
          `Engine '${sessionSpec.engine}' is unavailable for session push (${sessionSpec.sessionId})${
            latestProbe?.detail ? `: ${latestProbe.detail}` : ""
          }.`,
          {
            engine: sessionSpec.engine,
            issue: availability.issue || "not_running",
            nextStep: availability.nextStep || "",
          }
        );
      }
      chosenEngine = sessionSpec.engine;
      const sessCtx =
        typeof provider?.resolveSessionContext === "function"
          ? provider.resolveSessionContext(sessionSpec.sessionId)
          : null;
      const effectiveSessionCwd =
        (!strictProjectWindow &&
          (sessCtx?.cwd ||
            (typeof provider?.resolveSessionCwd === "function"
              ? provider.resolveSessionCwd(sessionSpec.sessionId)
              : ""))) ||
        resolvedCwd;
      this._recordSessionIndex({
        engine: chosenEngine,
        sessionId: sessionSpec.sessionId,
        cwd: effectiveSessionCwd,
        title: title || "Follow-up task",
      });
      const shortAgent = formatShortAgentId(chosenEngine, sessionSpec.sessionId);
      const gate = await checkBusyAndQueueOrPreempt({
        targetKind: "session",
        targetAgentName: shortAgent,
        targetEngine: chosenEngine,
        targetSessionId: sessionSpec.sessionId,
        provider,
        probe: latestProbe,
        useAcp: useAcpSession,
        effectiveCwd: effectiveSessionCwd,
        taskTitle: title || "Follow-up task",
        dispatchMessage: prompt,
      });
      if (!gate.handled) {
        task = this.store.createTask({
          engine: chosenEngine,
          targetAgent: shortAgent,
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          sessionId: sessionSpec.sessionId,
          model,
          title: title || "Follow-up task",
          prompt,
          cwd: effectiveSessionCwd,
          ttlMs,
          ...(useAcpSession ? { transport: "acp", foregroundVisible: false } : {}),
          remoteStopSupported: useAcpSession ? true : chosenEngine !== "antigravity",
        });
        if (interruptedTaskIds.length > 0) {
          task = this.store.updateTask(task.taskId, { interruptedTaskIds }) || task;
        }
        if (useAcpSession) {
          const acpModeCfg = resolveAcpDispatchModeAndPolicy({
            engine: chosenEngine,
            mode,
            profile,
          });
          task =
            (await this.acpManager.startTask({
              task,
              engine: chosenEngine,
              prompt,
              cwd: effectiveSessionCwd,
              sessionId: sessionSpec.sessionId,
              modeId: acpModeCfg.modeId,
              model,
              effort,
              policyMode: acpModeCfg.policyMode,
              ...(Array.isArray(contextBlocks) && contextBlocks.length > 0 ? { contextBlocks } : {}),
              ...(botContext ? { botContext } : {}),
              ...(sessCtx?.bin ? { executableOverride: sessCtx.bin } : {}),
              ...(sessCtx?.env ? { env: sessCtx.env } : {}),
            })) || task;
          if (task?.sessionId && task.sessionId !== sessionSpec.sessionId) {
            sessionRebound = true;
            previousSessionId = sessionSpec.sessionId;
            this._recordSessionIndex({
              engine: chosenEngine,
              sessionId: task.sessionId,
              cwd: effectiveSessionCwd,
              title: task.title || "Follow-up task",
              updatedAt: task.lastUpdatedAt,
            });
          }
          transport = "acp";
          foregroundVisible = false;
          delivery = "push";
        } else {
          const isHumanUiRelay = resolvedFromAgent === "web-ui" && !resolvedReplyTo;
          const pushRes = await this.pushTask(provider, task, {
            targetId: sessionSpec.sessionId,
            ...(originalSessionKey ? { originalSessionOnly: true } : {}),
            title: title || `Task ${task.taskId}`,
            message: isHumanUiRelay
              ? prompt
              : `${formatTaskDeliveryHeader(task.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}`,
            cwd: effectiveSessionCwd,
            model,
            effort,
            mode,
            profile,
            deliveryMode: effectiveDeliveryMode,
            asUser: as_user !== false,
            headless: Boolean(headless),
            ...(sessCtx?.bin ? { bin: sessCtx.bin } : {}),
            ...(sessCtx?.env ? { env: sessCtx.env } : {}),
            ...(botContext ? { botContext } : {}),
            config: this.config,
            taskId: task.taskId,
            store: this.store,
          });
          transport = pushRes?.transport || "";
          foregroundVisible = pushRes?.foregroundVisible;
          if (pushRes?.steered) {
            steered = true;
            steerStrategy = pushRes.steerStrategy || steerStrategy;
            steerTargetTaskId = pushRes.targetTaskId || steerTargetTaskId;
          }
          task = this.store.getTask(task.taskId) || task;
          delivery = "push";
        }
      }
    } else if (resolvedSpec.kind === "custom") {
      chosenEngine = "custom";
      this.store.registerAgent({
        agentId: resolvedSpec.target,
        engine: "custom",
        deliveryMode: "inbox",
        implicit: true,
      });
      task = this.store.createTask({
        engine: "custom",
        targetAgent: resolvedSpec.target,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        title: title || `Task for ${resolvedSpec.target}`,
        prompt,
        cwd: resolvedCwd,
        status: "working",
        statusMessage: `Queued in inbox for ${resolvedSpec.target}`,
        ttlMs,
        remoteStopSupported: false,
      });
      this.store.enqueueMessage({
        toAgent: resolvedSpec.target,
        fromAgent: resolvedFromAgent || "orchestrator",
        title: title || `Task ${task.taskId}`,
        content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${prompt}` : prompt,
        taskId: task.taskId,
        delivery: "inbox",
      });
      delivery = "inbox";
    }

    if (!task) {
      const requestedEngine = resolvedSpec.kind === "engine" ? resolvedSpec.engine : cleanEngine || chosenEngine || "auto";
      const resolvedEngine = requestedEngine === "auto" ? this.pickAutoEngine() : requestedEngine;
      if (!resolvedEngine || !this.providers.has(resolvedEngine)) {
        const probes = this.probeEngines();
        const available = probes.filter((e) => e.available).map((e) => e.engine);
        const blockedInstalled = requestedEngine === "auto" ? probes.find((e) => e.installed && e.issue) : null;
        const availability = blockedInstalled
          ? { issue: blockedInstalled.issue, nextStep: blockedInstalled.nextStep || "" }
          : evaluateEngineAvailability({ engine: requestedEngine, installed: false, available: false });
        throw createStructuredError(
          `No available local agent engine matched '${requestedEngine}'. Available engines: ${
            available.length ? available.join(", ") : "none"
          }.`,
          { engine: requestedEngine, issue: availability.issue, nextStep: availability.nextStep }
        );
      }
      if (requestedEngine === "auto") await checkQuotaBeforeDispatch(resolvedEngine);
      const provider = this.providers.get(resolvedEngine);
      if (typeof provider.refreshProbe === "function") {
        const preProbe = provider.probe?.();
        const fastProbe = Boolean(
          preProbe?.available && preProbe?.cliReady && preProbe?.transport && preProbe.transport !== "cua_ui"
        );
        await provider.refreshProbe(fastProbe ? { fast: true } : undefined).catch(() => {});
      }
      const latestProbe = provider.probe();
      const acpInfo = detectAcpAgent(resolvedEngine, { home: this.homeDir, env: this.env });
      const acpCapable = Boolean(acpInfo.acpSupported || this.acpManager.hasCustomClientFactory);
      const useAcpNew = Boolean(
        !provider?.usesCustomSpawnCli &&
          acpCapable &&
          (latestProbe?.transport === "acp" ||
            forceAcp ||
            (!latestProbe?.installed && acpInfo.acpSupported) ||
            (resolvedEngine === "antigravity" &&
              !latestProbe?.running &&
              !latestProbe?.foregroundPush &&
              ((resolvedFromAgent === "web-ui" && (Boolean(latestProbe?.executable) || acpInfo.acpSupported)) ||
                (headless && Boolean(latestProbe?.executable)))) ||
            (resolvedEngine === "cursor" &&
              !latestProbe?.available &&
              (Boolean(headless) || resolvedFromAgent === "web-ui")))
      );

      if (!latestProbe.available && !useAcpNew) {
        const availability =
          latestProbe.issue !== undefined
            ? { issue: latestProbe.issue, nextStep: latestProbe.nextStep || "" }
            : evaluateEngineAvailability(latestProbe, { home: this.homeDir, skipLiveAuthCommand: true });
        throw createStructuredError(`Engine '${resolvedEngine}' is not available: ${latestProbe.detail}`, {
          engine: resolvedEngine,
          issue: availability.issue || "not_running",
          nextStep: availability.nextStep || "",
        });
      }

      task = this.store.createTask({
        engine: resolvedEngine,
        model: String(model || "").trim() || resolveEngineDefaultModelOverride(resolvedEngine, this._getEffectiveEnv()),
        targetAgent: registeredTarget?.agentId || resolvedEngine,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        title: title || `${resolvedEngine} task`,
        prompt,
        cwd: registeredTarget?.workspace || resolvedCwd,
        ttlMs,
        ...(useAcpNew ? { transport: "acp", foregroundVisible: false } : {}),
        remoteStopSupported: useAcpNew ? true : resolvedEngine !== "antigravity",
      });

      const dispatchEnv = this._getEffectiveEnv();
      const effectiveDispatchModel =
        String(model || "").trim() || resolveEngineDefaultModelOverride(resolvedEngine, dispatchEnv);
      const effectiveDispatchEffort =
        String(effort || "").trim() || resolveEngineDefaultEffortOverride(resolvedEngine, dispatchEnv);

      try {
        if (useAcpNew) {
          const acpModeCfg = resolveAcpDispatchModeAndPolicy({
            engine: resolvedEngine,
            mode,
            profile,
          });
          task =
            (await this.acpManager.startTask({
              task,
              engine: resolvedEngine,
              prompt,
              cwd: task.cwd,
              modeId: acpModeCfg.modeId,
              model: effectiveDispatchModel,
              effort: effectiveDispatchEffort,
              policyMode: acpModeCfg.policyMode,
              ...(Array.isArray(contextBlocks) && contextBlocks.length > 0 ? { contextBlocks } : {}),
              ...(botContext ? { botContext } : {}),
            })) || task;
          transport = "acp";
          foregroundVisible = false;
        } else {
          const isCuaDispatch = latestProbe?.transport === "cua_ui";
          const outboundPrompt =
            isCuaDispatch && (resolvedReplyTo || resolvedSender)
              ? `${formatTaskDeliveryHeader(task.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}${formatCuaMcpCallbackHint({
                  taskId: task.taskId,
                  replyTo: resolvedReplyTo,
                })}`
              : prompt;
          const launched = await provider.dispatch({
            prompt: outboundPrompt,
            cwd: task.cwd,
            strictProjectWindow,
            title: task.title,
            model: effectiveDispatchModel,
            effort: effectiveDispatchEffort,
            profile,
            mode,
            ...(resolvedEngine === "codex" && (profile === "desktop" || profile === "rpc") ? { sandbox, approvalPolicy } : {}),
            ...(botContext ? { botContext } : {}),
            config: this.config,
            headless: Boolean(headless),
            taskId: task.taskId,
            store: this.store,
          });
          transport = launched.transport || "";
          foregroundVisible = launched.foregroundVisible;
          if (launched.initialOutput) {
            this.store.appendTaskOutput(task.taskId, `${launched.initialOutput}\n`);
          }
          task = this.store.updateTask(task.taskId, {
            sessionId: launched.sessionId || task.sessionId,
            pid: launched.pid ?? task.pid,
            ...(launched.fallbackReason ? { fallbackReason: launched.fallbackReason } : {}),
            status: launched.status || "working",
            statusMessage: launched.statusMessage || task.statusMessage,
            ...(transport ? { transport } : {}),
            ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
            ...(launched.status === "completed" && launched.initialOutput
              ? { result: { summary: launched.initialOutput, ...(launched.sessionId ? { sessionId: launched.sessionId } : {}) } }
              : {}),
            remoteStopSupported:
              launched.remoteStopSupported !== undefined ? launched.remoteStopSupported : task.remoteStopSupported,
          });
          if (launched.needsResultVerification) {
            const action = task.sessionId
              ? "请先检查目标会话，再决定是否重试或回报结果。"
              : `请先检查目标界面。确认结果后可调用 agent_result(task_id="${task.taskId}", action="complete", result_text="核查结果") 回报；不要盲目重复派发。`;
            task = markTaskResultUnverified(this.store, task, `已尝试向目标界面发送消息，送达和任务结果尚未确认。${action}`) || task;
          }
        }
        if (task.sessionId) {
          this._recordSessionIndex({
            engine: task.engine,
            sessionId: task.sessionId,
            cwd: task.cwd,
            title: task.title,
            updatedAt: task.lastUpdatedAt,
          });
        }
        if (registeredTarget && task.sessionId) {
          this.store.registerAgent({
            agentId: registeredTarget.agentId,
            targetId: task.sessionId,
            deliveryMode: "push",
            status: "busy",
          });
        }
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        const quota =
          err?.quota ||
          detectQuotaSignal(rawMessage, { engine: resolvedEngine, model: effectiveDispatchModel, errorContext: true, nowMs: Date.now() });
        const message = quota
          ? (/额度不足或请求受限/.test(rawMessage) ? rawMessage : formatQuotaSystemMessage(quota))
          : rawMessage;
        if (quota) {
          try { this.store.appendTaskOutput(task.taskId, `\n[system] ${message}\n`); } catch {}
        }
        try {
          task = this.store.updateTask(task.taskId, {
            status: err?.issue === "delivery_outcome_unknown" ? "input_required" : "failed",
            statusMessage: message,
            ...(err?.issue !== "delivery_outcome_unknown" ? { error: { code: -32000, message, ...(quota ? { quota } : {}) } } : {}),
          });
        } catch (storeError) {
          if (!["delivery_outcome_unknown", "delivery_persistence_failed"].includes(err?.issue)) throw storeError;
        }
        if (quota && !err?.issue) {
          const quotaErr = createStructuredError(message, {
            engine: resolvedEngine,
            issue: "quota_exhausted",
            nextStep: "请更换模型或等待恢复后重试。",
          });
          quotaErr.quota = quota;
          throw quotaErr;
        }
        throw err;
      }
    }

    const waitMs = Math.min(Math.max(Number(wait_seconds) || 0, 0), 20) * 1000;
    if (waitMs > 0 && !TERMINAL_TASK_STATUSES.has(task.status)) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        if (task.status === "queued" && queueKey) {
          await this._drainSessionQueue(queueKey).catch(() => {});
        }
        const refreshed = await this._refreshTask(task.taskId);
        if (refreshed) task = refreshed;
        if (TERMINAL_TASK_STATUSES.has(task.status) || task.status === "input_required") {
          break;
        }
      }
    }

    await this.audit({
      tool: "agent_dispatch",
      taskId: task.taskId,
      engine: task.engine,
      targetAgent: task.targetAgent,
      delivery,
      ...(queued ? { queued: true, queuePosition } : {}),
      ...(interruptedTaskIds.length > 0 ? { interruptedTaskIds } : {}),
      transport: transport || task.transport || undefined,
      foregroundVisible: typeof foregroundVisible === "boolean" ? foregroundVisible : task.foregroundVisible,
      status: task.status,
    });

    this.emitChange({
      type: queued ? "task_queued" : "session_dispatched",
      engine: task.engine,
      sessionId: task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`,
      taskId: task.taskId,
      delivery,
      ...(queued ? { queued: true, queuePosition } : {}),
      ...(transport || task.transport ? { transport: transport || task.transport } : {}),
      ...(typeof (foregroundVisible ?? task.foregroundVisible) === "boolean"
        ? { foregroundVisible: foregroundVisible ?? task.foregroundVisible }
        : {}),
    });

    let committeeViews = null;
    if (
      activePresetId === "committee" &&
      !_committeeSubtask &&
      !queued &&
      resolvedSpec.kind !== "session" &&
      resolvedSpec.kind !== "registered" &&
      task?.engine
    ) {
      const probes = this.probeEngines();
      const contrastEngine = probes.find(
        (p) => p.available && p.engine !== task.engine && (p.supportsPush || p.acpSupported)
      );
      if (contrastEngine) {
        try {
          const second = await this.dispatchTask(
            {
              engine: contrastEngine.engine,
              prompt,
              cwd: task.cwd,
              project,
              new_session: true,
              title: `${WORKFLOW_PRESETS.committee.titlePrefix} [Panel B] ${task.title || ""}`.trim(),
              preset: "committee",
              headless,
              from_agent,
              from_session,
              reply_to,
              ttl_seconds,
              _committeeSubtask: true,
            },
            { caller }
          );
          if (second?.task) {
            committeeViews = [this._formatTaskView(task), second.task];
          }
        } catch {
          // Single-panel fallback if contrasting member fails to dispatch.
        }
      }
    }

    const resolvedProjectName = projectTarget?.projectName || (task.cwd ? path.basename(task.cwd) : "");
    return this._withPiggyback(
      {
        ok: true,
        delivery,
        ...(activePresetId ? { preset: activePresetId } : {}),
        ...(committeeViews ? { committeeTasks: committeeViews } : {}),
        ...(queued
          ? {
              queued: true,
              ...(queuePosition ? { queuePosition } : {}),
              ...(queuePriority ? { priority: queuePriority } : {}),
              ...(blockingTaskId ? { blockingTaskId } : {}),
            }
          : {}),
        ...(steered
          ? {
              steered: true,
              ...(steerStrategy ? { steerStrategy } : {}),
              ...(steerTargetTaskId ? { targetTaskId: steerTargetTaskId } : {}),
            }
          : {}),
        ...(steerFallback
          ? {
              steerSupported: false,
              steerFallback,
              ...(steerHint ? { hint: steerHint } : {}),
            }
          : {}),
        ...(interruptedTaskIds.length > 0 || externalInterrupted
          ? {
              interrupted: true,
              ...(interruptedTaskIds.length > 0 ? { interruptedTaskIds } : {}),
              ...(externalInterrupted ? { externalInterrupted: true } : {}),
            }
          : {}),
        ...(transport || task.transport ? { transport: transport || task.transport } : {}),
        ...(typeof (foregroundVisible ?? task.foregroundVisible) === "boolean"
          ? { foregroundVisible: foregroundVisible ?? task.foregroundVisible }
          : {}),
        ...(task.fallbackReason ? { fallbackReason: task.fallbackReason } : {}),
        ...(sessionRebound ? { sessionRebound: true, previousSessionId } : {}),
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(resolvedProjectName ? { project: resolvedProjectName } : {}),
        task: this._formatTaskView(task),
      },
      resolvedFromAgent
    );
  }

  async _refreshTask(taskId) {
    let task = this.store.getTask(taskId);
    if (!task) return null;
    if (TERMINAL_TASK_STATUSES.has(task.status)) return task;
    if (task.status === "input_required" && task.inputRequests?.result_verification) return task;
    if (task.status === "queued" || task.pushing) return task;
    if (task.transport === "acp" || this.acpManager.hasTask(task.taskId)) {
      return task;
    }
    const existingPromise = this._inspectInFlight.get(taskId);
    if (existingPromise) {
      return await existingPromise;
    }

    const runRefresh = (async () => {
      let current = this.store.getTask(taskId) || task;
      const prevStatus = current.status;
      const provider = this.providers.get(current.engine);
      if (provider?.inspect) {
        this._inspectingTasks.add(taskId);
        let inspected = null;
        try {
          inspected = await provider.inspect(current).catch((err) => {
            console.error(`[AgentHub] provider.inspect failed for ${current.taskId}:`, err instanceof Error ? err.message : String(err));
            return null;
          });
        } finally {
          this._inspectingTasks.delete(taskId);
        }
        const latest = this.store.getTask(taskId);
        const newInputRequest = latest?.status === "input_required" &&
          (current.status !== "input_required" || JSON.stringify(latest.inputRequests || null) !== JSON.stringify(current.inputRequests || null));
        if (latest && (TERMINAL_TASK_STATUSES.has(latest.status) || latest.inputRequests?.result_verification || newInputRequest)) {
          return latest;
        }
        if (inspected) {
          if (inspected.unattributedQuota && inspected.unattributedQuota.rawExcerpt !== current.unattributedQuota?.rawExcerpt) {
            this.store.appendTaskOutput(taskId, `\n[system] ${inspected.unattributedQuotaMessage}\n`);
          }
          if (inspected.inputRequests?.result_verification && !current.inputRequests?.result_verification) {
            this.store.appendTaskOutput(taskId, `\n[system] ${inspected.statusMessage}\n`);
          }
          if (inspected.status === "failed" && inspected.error?.message && (current.engine === "antigravity" || inspected.error?.quota)) {
            this.store.appendTaskOutput(taskId, `\n[system] ${inspected.error.message}\n`);
          }
          if (current.transport === "codex_desktop_wake" && inspected.status === "completed" && inspected.result?.summary) {
            this.store.appendTaskOutput(taskId, inspected.result.summary);
          }
          current = this.store.updateTask(current.taskId, inspected) || current;
          if (current.targetAgent && (TERMINAL_TASK_STATUSES.has(current.status) || current.status === "input_required")) {
            this._syncRegisteredAgentStatus(current.targetAgent);
          }
          if (current.status !== prevStatus) {
            this.emitChange({
              type: "task_updated",
              taskId: current.taskId,
              engine: current.engine,
              sessionId: current.sessionId || "",
              status: current.status,
              uiStatus: formatTaskUiStatus(current),
            });
          }
        }
      }
      return current;
    })();
    this._inspectInFlight.set(taskId, runRefresh);
    try {
      return await runRefresh;
    } finally {
      if (this._inspectInFlight.get(taskId) === runRefresh) {
        this._inspectInFlight.delete(taskId);
      }
    }
  }

  _formatTaskView(task) {
    const includeLogTail = Boolean(task?.logPath && (task.status === "failed" || task.status === "cancelled"));
    const logTail = includeLogTail ? readTaskLogTail(task.logPath) : "";
    const view = {
      taskId: task.taskId,
      status: task.status,
      uiStatus: formatTaskUiStatus(task),
      statusMessage: task.statusMessage,
      ...(task.dshReplyUnverified ? { issue: "DSH_REPLY_UNVERIFIED" } : {}),
      createdAt: task.createdAt,
      lastUpdatedAt: task.lastUpdatedAt,
      ttlMs: task.ttlMs,
      ...(task.pollIntervalMs ? { pollIntervalMs: task.pollIntervalMs } : {}),
      engine: task.engine,
      targetAgent: task.targetAgent || undefined,
      sessionId: task.sessionId || undefined,
      fromAgent: task.fromAgent || undefined,
      ...(task.fromSession ? { fromSession: task.fromSession } : {}),
      ...(task.replyTo ? { replyTo: task.replyTo } : {}),
      title: task.title || undefined,
      ...(task.transport ? { transport: task.transport } : {}),
      ...(typeof task.foregroundVisible === "boolean" ? { foregroundVisible: task.foregroundVisible } : {}),
      ...(task.sessionRebound ? { sessionRebound: true } : {}),
      ...(task.requestedSessionId ? { requestedSessionId: task.requestedSessionId } : {}),
      remoteStopSupported: task.remoteStopSupported,
      ...(task.fallbackReason ? { fallbackReason: task.fallbackReason } : {}),
      ...(task.logPath ? { logPath: task.logPath } : {}),
      ...(logTail ? { logTail } : {}),
    };
    if (task.status === "completed" && task.result !== undefined) {
      view.result = task.result;
    }
    if (task.status === "failed" && task.error !== undefined) {
      view.error = task.error;
    }
    if (task.status === "input_required" && task.inputRequests !== undefined) {
      view.inputRequests = task.inputRequests;
    }
    return view;
  }

  _withLogSummary(payload, task) {
    if (!task?.logPath) return payload;
    const includeTail = task.status === "failed" || task.status === "cancelled";
    const logTail = includeTail ? readTaskLogTail(task.logPath) : "";
    return {
      ...payload,
      logPath: task.logPath,
      ...(logTail ? { logTail } : {}),
    };
  }

  async getOrUpdateResult(
    {
      task_id,
      action = "get",
      message = "",
      result_text = "",
      output_cursor,
      max_chars = 4000,
      from_agent = "",
      from_session = "",
    },
    { caller = null, requireResultVerification = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent, from_session }, caller);
    let task = this.store.getTask(task_id);
    if (!task) {
      throw new Error(`Task not found or expired: ${task_id}`);
    }
    if (requireResultVerification && (task.status !== "input_required" || !task.inputRequests?.result_verification?.requestId ||
        task.inputRequests.result_verification.requestId !== requireResultVerification.requestId ||
        task.engine !== requireResultVerification.engine || task.sessionId !== requireResultVerification.sessionId)) {
      throw new Error("待核查任务状态已改变或不属于此会话");
    }

    if (action === "cancel") {
      const qKey = getTaskQueueKey(task);
      const wasQueued = task.status === "queued";
      if (wasQueued) {
        this._removeFromSessionQueue(task.taskId, qKey);
      }
      const provider = this.providers.get(task.engine);
      let cancelMeta = { processKilled: false, remoteStopSupported: Boolean(task.remoteStopSupported) };
      let cancelError = null;
      const cancelReason = message || (wasQueued ? "Cancelled while queued" : "Cancelled by caller");
      if (!wasQueued && !TERMINAL_TASK_STATUSES.has(task.status)) {
        const cancelResult = await this._cancelActiveTask(task, provider, cancelReason);
        task = cancelResult.task;
        cancelMeta = cancelResult.cancelMeta;
        cancelError = cancelResult.cancelError;
      } else {
        task = this.store.updateTask(task.taskId, {
          status: "cancelled",
          statusMessage: cancelReason,
          pid: null,
          remoteStopSupported: cancelMeta.remoteStopSupported,
        });
      }
      if (task.targetAgent) {
        this._syncRegisteredAgentStatus(task.targetAgent);
      }
      await this.audit({ tool: "agent_result", action: "cancel", taskId: task.taskId, status: task.status });
      return this._withPiggyback(
        this._withLogSummary(
          {
            ok: task.transport !== "codex_desktop_wake" || cancelMeta.ok !== false,
            action: "cancel",
            processKilled: cancelMeta.processKilled,
            remoteStopSupported: cancelMeta.remoteStopSupported,
            ...(cancelError ? { warnings: [`Cancel hook failed: ${cancelError}`] } : {}),
            task: this._formatTaskView(task),
          },
          task
        ),
        resolvedFromAgent
      );
    }

    if (action === "complete" || action === "fail" || action === "input_required") {
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw new Error(`Task ${task.taskId} is already in terminal state '${task.status}'.`);
      }
      if (action === "complete" && !String(result_text || "").trim() && !String(message || "").trim()) {
        throw new Error("完成任务需要提供结果或说明。");
      }
      const reportedOutput = String(result_text || "").trim() ? result_text : action === "complete" ? message : "";
      if (reportedOutput) this.store.appendTaskOutput(task.taskId, `${reportedOutput}\n`);
      const patch =
        action === "complete"
          ? {
              status: "completed",
              statusMessage: message || "Completed by target agent",
              result: { summary: reportedOutput },
            }
          : action === "fail"
          ? {
              status: "failed",
              statusMessage: message || result_text || "Failed",
              error: { code: -32000, message: message || result_text || "Task failed" },
            }
          : {
              status: "input_required",
              statusMessage: message || "Waiting for input",
              inputRequests: {
                input_1: { kind: "message", prompt: message || result_text || "Input required" },
              },
            };
      task = this.store.updateTask(task.taskId, patch);
      if (task.targetAgent) {
        this._syncRegisteredAgentStatus(task.targetAgent);
      }
      if (action !== "input_required" && task.fromAgent && task.fromAgent !== resolvedFromAgent) {
        const rawInboxText = result_text || message || task.statusMessage || "";
        const inboxText = rawInboxText.length > 1000 ? `${rawInboxText.slice(0, 980)}... (truncated)` : rawInboxText;
        this.store.enqueueMessage({
          toAgent: task.fromAgent,
          fromAgent: resolvedFromAgent || task.targetAgent || "agent",
          title: `Task ${task.taskId} ${task.status}`,
          content: inboxText,
          taskId: task.taskId,
          delivery: "inbox",
        });
      }
      let auditWarning = false;
      try {
        await this.audit({ tool: "agent_result", action, taskId: task.taskId, status: task.status });
      } catch (err) {
        if (!requireResultVerification) throw err;
        auditWarning = true;
      }
      return this._withPiggyback(
        this._withLogSummary({ ok: true, action, task: this._formatTaskView(task), ...(auditWarning ? { auditWarning: true } : {}) }, task),
        resolvedFromAgent
      );
    }

    if (task.status === "queued") {
      const qKey = getTaskQueueKey(task);
      if (qKey) {
        await this._drainSessionQueue(qKey).catch(() => {});
        task = this.store.getTask(task.taskId) || task;
      }
    }
    task = (await this._refreshTask(task.taskId)) || task;
    const output = this.store.readTaskOutput(task.taskId, {
      cursor: output_cursor !== undefined ? output_cursor : null,
      maxChars: max_chars,
    });

    return this._withPiggyback(
      this._withLogSummary(
        {
          ok: true,
          task: this._formatTaskView(task),
          output,
        },
        task
      ),
      resolvedFromAgent
    );
  }

  async notifyOrInbox(
    {
      action,
      to_agent = "",
      engine = "",
      message = "",
      title = "",
      cwd = "",
      as_user = true,
      delivery_mode = "",
      interrupt = false,
      task_id = "",
      from_agent = "",
      from_session = "",
      reply_to = "",
      mark_read = true,
      include_read = false,
      limit = 20,
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent, resolvedFromSession, resolvedSender, resolvedReplyTo } = resolveCallerOrigin(
      { from_agent, from_session, reply_to },
      caller
    );
    const cleanAction = String(action || "").trim().toLowerCase();
    const mode = cleanAction || ((to_agent || task_id) && (message || interrupt) ? "send" : "inbox");
    if (mode === "inbox") {
      const owner = from_agent || to_agent || (caller?.explicit ? caller.id : "");
      if (!owner) {
        throw new Error("from_agent (or to_agent) is required when reading inbox.");
      }
      this.store.touchAgent(owner);
      const inboxResult = this.store.readInbox(owner, {
        markRead: mark_read !== false,
        includeRead: Boolean(include_read),
        limit,
      });
      return { ok: true, action: "inbox", ...inboxResult };
    }

    const effectiveDeliveryMode = normalizeDeliveryMode({
      deliveryMode: delivery_mode,
      interrupt,
      action: mode,
    });
    const isInterruptOnly = mode === "interrupt" && !String(message || "").trim();

    const existingTaskForNotify = task_id ? this.store.getTask(task_id) : null;
    const inferredToFromTask =
      !String(to_agent || "").trim() && existingTaskForNotify
        ? existingTaskForNotify.sessionId && existingTaskForNotify.engine && existingTaskForNotify.engine !== "custom"
          ? `${normalizeEngineName(existingTaskForNotify.engine)}:${existingTaskForNotify.sessionId}`
          : existingTaskForNotify.targetAgent || ""
        : "";
    const cleanTo = String(to_agent || "").trim() || inferredToFromTask;
    const cleanEngine = engine ? normalizeEngineName(engine) : "";
    if (!cleanTo || (!isInterruptOnly && !String(message || "").trim())) {
      throw new Error(
        isInterruptOnly
          ? "to_agent (or task_id) is required when interrupting a session."
          : "to_agent and message are required when sending a notification."
      );
    }
    if (resolvedFromAgent) {
      this.store.touchAgent(resolvedFromAgent);
    }

    const resolvedCwd = cwd ? await this.resolveAllowedCwd(cwd) : "";
    const resolvedTarget = this._resolveTargetSpec({ cleanTarget: cleanTo, cleanEngine, forceNewSession: false });
    const reg = resolvedTarget.kind === "registered" ? resolvedTarget.registeredTarget : null;
    let delivery = "inbox";
    let pushError = "";
    let pushOutput = "";
    let transport = "";
    let foregroundVisible;
    let steered = false;
    let steerStrategy = "";
    let steerTargetTaskId = "";
    let steerFallback = "";
    let steerHint = "";
    let sessionRebound = false;
    let previousSessionId = "";
    let queued = false;
    let queuePosition = 0;
    let queuePriority = "";
    let queuedTask = null;
    let interruptedTaskIds = [];
    let externalInterrupted = false;
    let settleWaitMs = 0;

    const pushEngine =
      reg?.deliveryMode === "push"
        ? normalizeEngineName(reg.engine)
        : resolvedTarget.kind === "session" || resolvedTarget.kind === "engine"
        ? resolvedTarget.engine
        : "";
    const pushTargetId =
      resolvedTarget.kind === "registered"
        ? resolvedTarget.resolvedTargetId
        : resolvedTarget.kind === "session"
        ? resolvedTarget.sessionId
        : "";

    const existingTaskBefore = task_id ? this.store.getTask(task_id) : null;
    const targetMatchesTask = Boolean(
      existingTaskBefore &&
        (existingTaskBefore.targetAgent === (reg?.agentId || cleanTo) ||
          (Boolean(pushTargetId) && existingTaskBefore.sessionId === pushTargetId))
    );
    const shouldResumeTask = Boolean(
      existingTaskBefore && existingTaskBefore.status === "input_required" && targetMatchesTask
    );

    const provider = pushEngine && this.providers.has(pushEngine) ? this.providers.get(pushEngine) : null;
    if (provider && typeof provider.refreshProbe === "function") {
      await provider.refreshProbe().catch(() => {});
    }
    const probe = provider ? provider.probe() : null;
    const pushSessCtx =
      provider && pushTargetId && typeof provider?.resolveSessionContext === "function"
        ? provider.resolveSessionContext(pushTargetId)
        : null;
    const useAcpPush = Boolean(
      provider && pushTargetId && (probe?.transport === "acp" || this.acpManager.hasSession(pushTargetId))
    );
    const effectivePushCwd =
      resolvedCwd ||
      reg?.workspace ||
      pushSessCtx?.cwd ||
      (provider && pushTargetId && typeof provider?.resolveSessionCwd === "function"
        ? provider.resolveSessionCwd(pushTargetId)
        : "") ||
      this.defaultCwd;

    // 1. Handle standalone or pre-send interrupt before anything else
    if (effectiveDeliveryMode === "interrupt" && provider) {
      const liveBeforeInt = await this._inspectLiveSessionState({
        engine: pushEngine,
        sessionId: pushTargetId,
        targetAgent: reg ? reg.agentId : "",
        provider,
        useAcp: useAcpPush,
        checkExternalBusy: true,
      });
      const intRes = await this._interruptSessionAndSettle({
        engine: pushEngine,
        sessionId: pushTargetId,
        targetAgent: reg ? reg.agentId : "",
        provider,
        probe,
        useAcp: useAcpPush,
        cwd: effectivePushCwd,
        strictProjectWindow: Boolean(resolvedCwd || reg?.workspace),
        existingTasks: liveBeforeInt.existingTasks,
        extBusy: liveBeforeInt.extBusy,
        reason: title || (isInterruptOnly ? "Interrupted via agent_notify" : "Interrupted by agent_notify redirect"),
      });
      interruptedTaskIds = intRes.interruptedTaskIds;
      externalInterrupted = intRes.externalInterrupted;
      settleWaitMs = intRes.settle?.waitedMs || 0;
      if (intRes.cancelTransport) transport = intRes.cancelTransport;

      if (isInterruptOnly) {
        await this.audit({
          tool: "agent_notify",
          action: "interrupt",
          toAgent: reg ? reg.agentId : cleanTo,
          fromAgent: resolvedFromAgent || undefined,
          interruptedTaskIds,
          externalInterrupted,
          transport: transport || probe?.transport || undefined,
        });
        this.emitChange({
          type: "session_interrupted",
          engine: pushEngine || reg?.engine || "custom",
          sessionId: pushEngine && pushTargetId ? `${pushEngine}:${pushTargetId}` : reg ? reg.agentId : cleanTo,
          interruptedTaskIds,
          externalInterrupted,
        });
        return this._withPiggyback(
          {
            ok: true,
            action: "interrupt",
            toAgent: reg ? reg.agentId : cleanTo,
            ...(pushTargetId ? { sessionId: pushTargetId } : {}),
            interrupted: Boolean(interruptedTaskIds.length > 0 || externalInterrupted),
            ...(interruptedTaskIds.length > 0 ? { interruptedTaskIds } : {}),
            ...(externalInterrupted ? { externalInterrupted: true } : {}),
            settleWaitMs,
            ...(transport || probe?.transport ? { transport: transport || probe?.transport } : {}),
          },
          resolvedFromAgent
        );
      }
    } else if (isInterruptOnly) {
      // Custom/registered agent without live provider: cancel any matching Hub tasks.
      const existingTasks = this._findMatchingActiveTasks({
        engine: pushEngine || reg?.engine || "",
        sessionId: pushTargetId,
        targetAgent: reg ? reg.agentId : cleanTo,
      });
      interruptedTaskIds = await this._cancelTasksList(
        existingTasks,
        null,
        title || "Interrupted via agent_notify"
      );
      return this._withPiggyback(
        {
          ok: true,
          action: "interrupt",
          toAgent: reg ? reg.agentId : cleanTo,
          interrupted: interruptedTaskIds.length > 0,
          ...(interruptedTaskIds.length > 0 ? { interruptedTaskIds } : {}),
        },
        resolvedFromAgent
      );
    }

    // 2. Resolve pending approvals / interactive questions (ACP, Codex RPC, OpenCode SSE, Pi, Antigravity Connect-RPC)
    if (effectiveDeliveryMode !== "interrupt") {
      const matchingWaitingTask =
        existingTaskBefore?.status === "input_required"
          ? existingTaskBefore
          : pushTargetId
          ? this._findMatchingActiveTasks({ engine: pushEngine, sessionId: pushTargetId }).find(
              (t) => t.status === "input_required"
            ) || null
          : null;
      const interactionRes = await this._tryResolveWaitingInteraction({
        taskId: matchingWaitingTask?.taskId || task_id,
        engine: pushEngine || matchingWaitingTask?.engine || existingTaskBefore?.engine || "",
        sessionId: pushTargetId || matchingWaitingTask?.sessionId || existingTaskBefore?.sessionId || "",
        message,
        provider,
        existingTask: matchingWaitingTask || existingTaskBefore,
        isLiveWaiting: Boolean(matchingWaitingTask) || (pushEngine === "antigravity" && Boolean(pushTargetId) && parsePermissionReplyMessage(message, []).matched),
      });
      if (interactionRes?.resolved) {
        const latestTask = interactionRes.task;
        await this.audit({
          tool: "agent_notify",
          action: mode,
          toAgent: reg ? reg.agentId : cleanTo,
          fromAgent: resolvedFromAgent || undefined,
          delivery: "push",
          transport: interactionRes.transport,
          taskId: latestTask?.taskId || task_id || undefined,
        });
        return this._withPiggyback(
          {
            ok: true,
            action: mode,
            toAgent: reg ? reg.agentId : cleanTo,
            ...(latestTask?.sessionId || pushTargetId ? { sessionId: latestTask?.sessionId || pushTargetId } : {}),
            delivery: "push",
            transport: interactionRes.transport,
            foregroundVisible: Boolean(interactionRes.foregroundVisible),
            resumed: true,
            ...(interactionRes.interactionType ? { interactionResolved: interactionRes.interactionType } : {}),
            ...(latestTask ? { task: this._formatTaskView(latestTask) } : {}),
          },
          resolvedFromAgent
        );
      }
    }

    const deliveryPrefix =
      resolvedSender || resolvedReplyTo
        ? `[${[
            resolvedSender ? `from: ${resolvedSender}` : "",
            resolvedReplyTo ? `reply_to: ${resolvedReplyTo}` : "",
          ]
            .filter(Boolean)
            .join(" | ")}] `
        : "";
    const cuaReplySuffix =
      probe?.transport === "cua_ui" && resolvedReplyTo
        ? formatCuaMcpCallbackHint({ taskId: existingTaskBefore?.taskId || task_id || "", replyTo: resolvedReplyTo })
        : "";
    const formattedNotifyMessage = `${deliveryPrefix}${message}${cuaReplySuffix}`;

    const enqueueNotifyFallback = ({ priority = "normal", fallbackReason = "", hint = "", activeTasks = [] } = {}) => {
      const qKey = buildSessionQueueKey(
        pushEngine,
        pushTargetId,
        pushTargetId ? "" : reg ? reg.agentId : cleanTo
      );
      if (!qKey) return false;
      const activeBlocker =
        activeTasks.find((t) => t.status === "working" || t.status === "input_required") || activeTasks[0] || null;
      const caps = resolveSessionControlCapabilities({ engine: pushEngine, probe, useAcp: useAcpPush });
      queuedTask = this.store.createTask({
        engine: pushEngine,
        targetAgent: reg ? reg.agentId : formatShortAgentId(pushEngine, pushTargetId || cleanTo),
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        sessionId: pushTargetId,
        title: title || (resolvedSender ? `Message from ${resolvedSender}` : "Agent Notification"),
        prompt: message,
        cwd: effectivePushCwd,
        status: "queued",
        statusMessage:
          priority === "high"
            ? `Priority-queued steer message for ${pushEngine} session`
            : `Queued message waiting for ${pushEngine} session to become idle`,
        ttlMs: DEFAULT_TASK_TTL_MS,
        remoteStopSupported: useAcpPush ? true : caps.interruptSupported,
        queuedDispatch: {
          queueKey: qKey,
          priority,
          deliveryKind: "notify",
          deliveryMode: "auto",
          targetKind: reg ? "registered" : "session",
          targetAgent: reg ? reg.agentId : formatShortAgentId(pushEngine, pushTargetId || cleanTo),
          engine: pushEngine,
          sessionId: pushTargetId,
          prompt: message,
          message: formattedNotifyMessage,
          cwd: effectivePushCwd,
          title: title || (resolvedSender ? `Message from ${resolvedSender}` : "Agent Notification"),
          asUser: as_user !== false,
          headless: false,
          useAcp: useAcpPush,
          sender: resolvedSender,
          replyTo: resolvedReplyTo,
          fromAgent: resolvedFromAgent,
          ttlMs: DEFAULT_TASK_TTL_MS,
          blockingTaskId: activeBlocker?.taskId || "",
        },
      });
      queuePosition = this._enqueueToSessionQueue(qKey, queuedTask.taskId, { priority });
      if (priority === "high") queuePriority = "high";
      this._ensureMonitorTimer();
      delivery = "queue";
      transport = useAcpPush ? "acp" : probe?.transport || "";
      foregroundVisible = useAcpPush ? false : probe?.foregroundPush;
      queued = true;
      if (fallbackReason) steerFallback = fallbackReason;
      if (hint) steerHint = hint;
      return true;
    };

    let pushBaseline = null;
    let pushPid = null;
    let dshDeliveryTask = null;
    const dshDeliveryContext = () => {
      if (pushEngine !== "dsh") return {};
      if (shouldResumeTask) return { taskId: task_id, store: this.store };
      try {
        if (!dshDeliveryTask) {
          const created = this.store.createTask({
            engine: "dsh",
            targetAgent: reg ? reg.agentId : formatShortAgentId(pushEngine, pushTargetId || cleanTo),
            fromAgent: resolvedFromAgent,
            fromSession: resolvedFromSession,
            replyTo: resolvedReplyTo,
            sessionId: pushTargetId,
            title: title || "DSH notification",
            prompt: message,
            cwd: effectivePushCwd,
          });
          const saved = created?.taskId ? this.store.getTask(created.taskId) : null;
          if (!saved || saved.taskId !== created.taskId || TERMINAL_TASK_STATUSES.has(saved.status)) throw new Error("Task creation could not be verified");
          dshDeliveryTask = saved;
        }
        return { taskId: dshDeliveryTask.taskId, store: this.store };
      } catch (cause) {
        const error = new Error("Unable to save DSH delivery task; message was not sent.");
        error.issue = "delivery_persistence_failed";
        error.cause = cause;
        throw error;
      }
    };
    const markDshDeliveryError = (err) => {
      if (!dshDeliveryTask) return;
      err.taskId = dshDeliveryTask.taskId;
      try {
        this.store.updateTask(dshDeliveryTask.taskId, {
          status: err.issue === "delivery_outcome_unknown" ? "input_required" : "failed",
          statusMessage: err.issue === "delivery_outcome_unknown" ? "Delivery outcome unknown; check the target session before retrying" : "Delivery state could not be saved; message was not sent",
        });
      } catch {}
    };
    const completeDshDeliveryTask = (sessionId) => {
      if (!dshDeliveryTask) return;
      try {
        const saved = this.store.updateTask(dshDeliveryTask.taskId, {
          status: "completed",
          statusMessage: "DSH notification accepted",
          result: { summary: "DSH notification accepted", ...(sessionId ? { sessionId } : {}) },
        });
        if (!saved || saved.status !== "completed") throw new Error("Task acknowledgement could not be saved");
        dshDeliveryTask = saved;
      } catch (cause) {
        const error = new Error("DSH accepted the notification but its task state could not be saved; check the session before retrying.");
        error.issue = "delivery_outcome_unknown";
        error.taskId = dshDeliveryTask.taskId;
        error.cause = cause;
        throw error;
      }
    };
    if (provider) {
      const shouldCheckLiveState =
        effectiveDeliveryMode === "steer" ||
        effectiveDeliveryMode === "queue" ||
        (effectiveDeliveryMode === "auto" && !shouldResumeTask && Boolean(pushTargetId));
      const liveState = shouldCheckLiveState
        ? await this._inspectLiveSessionState({
            engine: pushEngine,
            sessionId: pushTargetId,
            targetAgent: reg ? reg.agentId : "",
            provider,
            useAcp: useAcpPush,
            checkExternalBusy: effectiveDeliveryMode === "steer" || effectiveDeliveryMode === "queue",
            refreshActiveTasks: effectiveDeliveryMode === "steer" || effectiveDeliveryMode === "queue",
          })
        : { existingTasks: [], busyTasks: [], waitingTasks: [], isBusy: false, isWaiting: false, acpBusy: false, extBusy: false };

      let handledBySteerOrQueue = false;

      if (effectiveDeliveryMode === "steer" && liveState.isBusy) {
        if (liveState.isWaiting) {
          handledBySteerOrQueue = enqueueNotifyFallback({
            priority: "high",
            fallbackReason: "waiting_interaction",
            hint: "Session is waiting for approval or user input; send an approval/answer or pass delivery_mode='interrupt'.",
            activeTasks: liveState.existingTasks,
          });
        } else if (!useAcpPush && typeof provider.steer === "function") {
          const activePrimary = liveState.busyTasks[0] || liveState.existingTasks[0] || null;
          const steerRes = await provider
            .steer({
              targetId: pushTargetId,
              title: title || (resolvedSender ? `Steer from ${resolvedSender}` : "Steering Guidance"),
              message: formattedNotifyMessage,
              cwd: effectivePushCwd,
              strictProjectWindow: Boolean(resolvedCwd || reg?.workspace),
              asUser: as_user !== false,
              fromAgent: resolvedFromAgent || "",
              ...dshDeliveryContext(),
              ...(pushSessCtx?.bin ? { bin: pushSessCtx.bin } : {}),
              ...(pushSessCtx?.env ? { env: pushSessCtx.env } : {}),
            })
            .catch((err) => {
              if (["delivery_outcome_unknown", "delivery_persistence_failed"].includes(err?.issue)) {
                markDshDeliveryError(err);
                throw err;
              }
              return { supported: false, reason: "steer_call_failed" };
            });
          if (steerRes && steerRes.supported !== false && steerRes.delivered) {
            completeDshDeliveryTask(steerRes.sessionId || pushTargetId);
            delivery = "push";
            pushOutput = steerRes.output || "";
            pushPid = steerRes.pid || null;
            transport = steerRes.transport || probe?.transport || "";
            foregroundVisible = steerRes.foregroundVisible;
            steered = steerRes.steered !== false;
            steerStrategy = steerRes.steerStrategy || resolveSessionControlCapabilities({ engine: pushEngine, probe }).steerStrategy;
            steerTargetTaskId = steerRes.targetTaskId || activePrimary?.taskId || "";
            if (!steered && steerRes.queued) queued = true;
            handledBySteerOrQueue = true;
          }
        }
        if (!handledBySteerOrQueue) {
          if (dshDeliveryTask) {
            this.store.updateTask(dshDeliveryTask.taskId, { status: "cancelled", statusMessage: "Steer not sent; using queue fallback" });
            dshDeliveryTask = null;
          }
          handledBySteerOrQueue = enqueueNotifyFallback({
            priority: "high",
            fallbackReason: "priority_queue",
            hint: formatSteerFallbackHint({
              engine: pushEngine,
              transport: useAcpPush ? "acp" : probe?.transport || pushEngine,
            }),
            activeTasks: liveState.existingTasks,
          });
        }
      } else if (effectiveDeliveryMode === "queue" && liveState.isBusy) {
        const nativeQ = this._isNativeQueueEligible({
          engine: pushEngine,
          sessionId: pushTargetId,
          probe,
          headless: false,
          activeTasks: liveState.existingTasks,
          deliveryMode: "queue",
        });
        if (!nativeQ) {
          handledBySteerOrQueue = enqueueNotifyFallback({
            priority: "normal",
            activeTasks: liveState.existingTasks,
          });
        }
      } else if (effectiveDeliveryMode === "auto" && !shouldResumeTask && liveState.isBusy) {
        // Prevent spawning colliding concurrent one-shot CLI --resume or overlapping ACP prompts!
        const hasCollidingCli = liveState.busyTasks.some((t) => Boolean(t.pid)) &&
          !this._isNativeQueueEligible({
            engine: pushEngine,
            sessionId: pushTargetId,
            probe,
            headless: false,
            activeTasks: liveState.existingTasks,
            deliveryMode: "auto",
          });
        if (liveState.acpBusy || hasCollidingCli) {
          handledBySteerOrQueue = enqueueNotifyFallback({
            priority: "normal",
            activeTasks: liveState.existingTasks,
          });
        }
      }

      if (!handledBySteerOrQueue && useAcpPush) {
        const acpTask = this.store.createTask({
          engine: pushEngine,
          targetAgent: formatShortAgentId(pushEngine, pushTargetId),
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          sessionId: pushTargetId,
          title: title || "ACP notification",
          prompt: message,
          cwd: effectivePushCwd,
          ttlMs: DEFAULT_TASK_TTL_MS,
          transport: "acp",
          foregroundVisible: false,
          remoteStopSupported: true,
        });
        await this.acpManager.startTask({
          task: acpTask,
          engine: pushEngine,
          prompt: message,
          cwd: acpTask.cwd,
          sessionId: pushTargetId,
          ...(pushSessCtx?.bin ? { executableOverride: pushSessCtx.bin } : {}),
          ...(pushSessCtx?.env ? { env: pushSessCtx.env } : {}),
        });
        delivery = "push";
        transport = "acp";
        foregroundVisible = false;
      } else if (!handledBySteerOrQueue && probe?.available && provider.pushMessage && (pushTargetId || probe.windowDetected)) {
        if (pushTargetId) {
          this._recordSessionIndex({
            engine: pushEngine,
            sessionId: pushTargetId,
            cwd: effectivePushCwd,
            title: title || reg?.agentId || "",
          });
        }
        const preBaseline =
          typeof provider.captureBaseline === "function" ? provider.captureBaseline(pushTargetId) : null;
        try {
          const pushRes = await provider.pushMessage({
            targetId: pushTargetId,
            title: title || (resolvedSender ? `Message from ${resolvedSender}` : "Agent Notification"),
            message: formattedNotifyMessage,
            cwd: effectivePushCwd,
            strictProjectWindow: Boolean(resolvedCwd || reg?.workspace),
            deliveryMode: effectiveDeliveryMode,
            asUser: as_user !== false,
            fromAgent: resolvedFromAgent || "",
            ...(pushSessCtx?.bin ? { bin: pushSessCtx.bin } : {}),
            ...(pushSessCtx?.env ? { env: pushSessCtx.env } : {}),
            ...(pushEngine === "dsh" ? dshDeliveryContext() : { taskId: shouldResumeTask ? task_id : undefined, store: shouldResumeTask ? this.store : undefined }),
          });
          completeDshDeliveryTask(pushRes?.sessionId || pushTargetId);
          delivery = "push";
          pushOutput = pushRes?.output || "";
          pushPid = pushRes?.pid || null;
          transport = pushRes?.transport || "";
          foregroundVisible = pushRes?.foregroundVisible;
          if (pushRes?.steered) {
            steered = true;
            steerStrategy = pushRes.steerStrategy || steerStrategy;
            steerTargetTaskId = pushRes.targetTaskId || steerTargetTaskId;
          }
          if (pushRes?.sessionId) {
            this._recordSessionIndex({
              engine: pushEngine,
              sessionId: pushRes.sessionId,
              cwd: effectivePushCwd,
              title: title || reg?.agentId || "",
            });
          }
          pushBaseline =
            pushRes && typeof pushRes === "object" && pushRes.baseline && typeof pushRes.baseline === "object"
              ? pushRes.baseline
              : preBaseline;
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err || "");
          const quota =
            err?.quota ||
            detectQuotaSignal(rawMsg, { engine: pushEngine, errorContext: true, nowMs: Date.now() });
          if (
            err?.issue === "invalid_session_id" ||
            err?.issue === "session_not_found" ||
            err?.issue === "ambiguous_session_id" ||
            err?.issue === "delivery_outcome_unknown" ||
            err?.issue === "delivery_persistence_failed" ||
            err?.issue === "quota_exhausted" ||
            quota
          ) {
            markDshDeliveryError(err);
            if (quota && !err?.issue) {
              const quotaMsg = /额度不足或请求受限/.test(rawMsg) ? rawMsg : formatQuotaSystemMessage(quota);
              const quotaErr = createStructuredError(quotaMsg, {
                engine: pushEngine,
                issue: "quota_exhausted",
                nextStep: "请更换模型或等待恢复后重试。",
              });
              quotaErr.quota = quota;
              throw quotaErr;
            }
            throw err;
          }
          pushError = rawMsg;
          delivery = "inbox_fallback";
        }
      } else if (!handledBySteerOrQueue) {
        pushError = probe?.issue
          ? `Engine '${pushEngine}' unavailable for push (${probe.issue}): ${probe.nextStep || probe.detail || ""}`.trim()
          : `Engine '${pushEngine}' unavailable for push`;
        delivery = "inbox_fallback";
      }
    }

    let inboxEntry = null;
    if (delivery !== "push" && delivery !== "queue") {
      inboxEntry = this.store.enqueueMessage({
        toAgent: reg ? reg.agentId : cleanTo,
        fromAgent: resolvedFromAgent || "external",
        title: title || "Notification",
        content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${message}` : message,
        taskId: task_id,
        delivery,
      });
    }

    let updatedTask = queuedTask || (dshDeliveryTask && delivery === "push" ? this.store.getTask(dshDeliveryTask.taskId) : null);
    if (shouldResumeTask && delivery !== "queue") {
      updatedTask = this.store.updateTask(task_id, {
        status: "working",
        statusMessage: `Input supplied by ${resolvedFromAgent || "caller"}`,
        ...(pushBaseline || {}),
        ...(pushPid ? { pid: pushPid, remoteStopSupported: true } : {}),
        ...(transport ? { transport } : {}),
        ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
      });
      if (updatedTask?.targetAgent) {
        this._syncRegisteredAgentStatus(updatedTask.targetAgent);
      }
    }

    await this.audit({
      tool: "agent_notify",
      action: mode,
      toAgent: reg ? reg.agentId : cleanTo,
      fromAgent: resolvedFromAgent || undefined,
      delivery,
      ...(steered ? { steered: true, steerStrategy } : {}),
      ...(queued ? { queued: true, queuePosition } : {}),
      ...(interruptedTaskIds.length > 0 || externalInterrupted ? { interrupted: true, interruptedTaskIds } : {}),
      transport: transport || undefined,
      foregroundVisible: typeof foregroundVisible === "boolean" ? foregroundVisible : undefined,
      taskId: updatedTask?.taskId || task_id || undefined,
    });

    this.emitChange({
      type: queued ? "task_queued" : "session_notified",
      engine: pushEngine || reg?.engine || "custom",
      sessionId: pushEngine && pushTargetId ? `${pushEngine}:${pushTargetId}` : reg ? reg.agentId : cleanTo,
      delivery,
      ...(steered ? { steered: true } : {}),
      ...(queued ? { queued: true, queuePosition } : {}),
      ...(transport ? { transport } : {}),
      ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
    });

    return this._withPiggyback(
      {
        ok: true,
        action: mode,
        toAgent: reg ? reg.agentId : cleanTo,
        ...(pushTargetId ? { sessionId: pushTargetId } : {}),
        delivery,
        ...(steered
          ? {
              steered: true,
              ...(steerStrategy ? { steerStrategy } : {}),
              ...(steerTargetTaskId ? { targetTaskId: steerTargetTaskId } : {}),
            }
          : {}),
        ...(steerFallback
          ? {
              steerSupported: false,
              steerFallback,
              ...(steerHint ? { hint: steerHint } : {}),
            }
          : {}),
        ...(queued
          ? {
              queued: true,
              ...(queuePosition ? { queuePosition } : {}),
              ...(queuePriority ? { priority: queuePriority } : {}),
            }
          : {}),
        ...(interruptedTaskIds.length > 0 || externalInterrupted
          ? {
              interrupted: true,
              ...(interruptedTaskIds.length > 0 ? { interruptedTaskIds } : {}),
              ...(externalInterrupted ? { externalInterrupted: true } : {}),
              ...(settleWaitMs ? { settleWaitMs } : {}),
            }
          : {}),
        ...(transport ? { transport } : {}),
        ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
        ...(pushOutput ? { pushOutput } : {}),
        ...(pushError ? { pushFallbackReason: pushError } : {}),
        ...(inboxEntry ? { messageId: inboxEntry.messageId } : {}),
        ...(updatedTask ? { task: this._formatTaskView(updatedTask) } : {}),
      },
      resolvedFromAgent
    );
  }
  async prewarmEngine(engine, { cwd = "" } = {}) {
    const cleanEngine = normalizeEngineName(engine);
    if (!cleanEngine) return { ok: false, warmed: false };
    const provider = this.providers.get(cleanEngine);
    if (!provider || typeof provider.prewarm !== "function") {
      return { ok: true, warmed: false, engine: cleanEngine };
    }
    try {
      const res = await provider.prewarm({ cwd: cwd || this.defaultCwd || "" });
      return { ok: true, engine: cleanEngine, ...(res && typeof res === "object" ? res : {}) };
    } catch {
      return { ok: false, warmed: false, engine: cleanEngine };
    }
  }

  async launchEngine(engine, { cwd = "", waitReadyMs = 7000, pollIntervalMs = 500, ...launchOverrides } = {}) {
    const cleanEngine = normalizeEngineName(engine);
    if (!cleanEngine) {
      throw createStructuredError("Missing target engine.", { issue: "not_installed" });
    }
    const existing = this._launchInFlight.get(cleanEngine);
    if (existing) {
      return await existing;
    }
    const provider = this.providers.get(cleanEngine) || null;
    if (!provider) {
      const availability = evaluateEngineAvailability({ engine: cleanEngine, installed: false, available: false });
      throw createStructuredError(`Engine '${cleanEngine}' is not installed on this machine.`, {
        engine: cleanEngine,
        issue: availability.issue || "not_installed",
        nextStep: availability.nextStep || "",
      });
    }
    const runPromise = (async () => {
      const res = await launchAgentEngine({
        engine: cleanEngine,
        provider,
        homeDir: this.homeDir,
        env: this._getEffectiveEnv(),
        cwd: String(cwd || "").trim(),
        waitReadyMs,
        pollIntervalMs,
        ...launchOverrides,
        registerTimer: (timer) => {
          if (this._closing) {
            clearTimeout(timer);
            return;
          }
          this._launchTimers.add(timer);
        },
        onStatusChange: (ev) => {
          if (this._closing) return;
          this._probeCache = { at: 0, value: null };
          this.emitChange(ev || { type: "engine_status_changed", engine: cleanEngine, ready: true });
        },
      });
      const nowMs = Date.now();
      if (res.launched) {
        this._remoteLaunched.set(cleanEngine, {
          engine: cleanEngine,
          pid: res.pid || null,
          targetPath: res.targetPath || "",
          targetLabel: res.targetLabel || "",
          launchedAt: nowMs,
          lastActivityAt: nowMs,
        });
        this._ensureIdleSweepTimer();
      } else if (res.alreadyRunning) {
        this.touchEngineActivity(cleanEngine, nowMs);
      }
      this._probeCache = { at: 0, value: null };
      this.emitChange({
        type: "engine_launched",
        engine: cleanEngine,
        launched: Boolean(res.launched),
        alreadyRunning: Boolean(res.alreadyRunning),
        ready: Boolean(res.ready),
      });
      return res;
    })();
    this._launchInFlight.set(cleanEngine, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this._launchInFlight.get(cleanEngine) === runPromise) {
        this._launchInFlight.delete(cleanEngine);
      }
    }
  }

  touchEngineActivity(engine, atMs = Date.now()) {
    const cleanEngine = normalizeEngineName(engine);
    if (!cleanEngine) return;
    const rec = this._remoteLaunched.get(cleanEngine);
    if (rec && atMs > rec.lastActivityAt) {
      rec.lastActivityAt = atMs;
    }
  }

  setEngineActivityResolver(fn) {
    this._engineLastActivityResolver = typeof fn === "function" ? fn : null;
  }

  getIdleAutoStopMinutes() {
    return this._idleAutoStopMinutes;
  }

  setIdleAutoStopMinutes(minutes) {
    this._idleAutoStopMinutes = normalizeAgentIdleStopMinutes(minutes, 0);
    this._ensureIdleSweepTimer();
    return this._idleAutoStopMinutes;
  }

  _ensureIdleSweepTimer() {
    if (this._closing) return;
    if (this._idleAutoStopMinutes <= 0 || this._remoteLaunched.size === 0) {
      if (this._idleSweepTimer) {
        clearInterval(this._idleSweepTimer);
        this._idleSweepTimer = null;
      }
      return;
    }
    if (this._idleSweepTimer) return;
    this._idleSweepTimer = setInterval(() => {
      void this.sweepIdleLaunchedEngines().catch(() => {});
    }, 60_000);
    this._idleSweepTimer.unref?.();
  }

  _hasActiveTasksForEngine(cleanEngine) {
    try {
      const tasks = this.store.listTasks({ limit: 200 }) || [];
      return tasks.some(
        (t) =>
          t &&
          normalizeEngineName(t.engine) === cleanEngine &&
          (t.status === "working" || t.status === "queued" || t.status === "input_required")
      );
    } catch {
      return false;
    }
  }

  async stopEngine(engine, { reason = "manual", waitStopMs = 4000, pollIntervalMs = 400, ...stopOverrides } = {}) {
    const cleanEngine = normalizeEngineName(engine);
    if (!cleanEngine) {
      throw createStructuredError("Missing target engine.", { issue: "not_installed" });
    }
    if (this._hasActiveTasksForEngine(cleanEngine)) {
      throw createStructuredError(`Engine '${cleanEngine}' still has active running tasks.`, {
        engine: cleanEngine,
        issue: "busy",
      });
    }
    const provider = this.providers.get(cleanEngine) || null;
    if (!provider) {
      throw createStructuredError(`Engine '${cleanEngine}' is not installed on this machine.`, {
        engine: cleanEngine,
        issue: "not_installed",
      });
    }
    const launchRecord = this._remoteLaunched.get(cleanEngine) || null;
    const res = await stopAgentEngine({
      engine: cleanEngine,
      provider,
      launchRecord,
      homeDir: this.homeDir,
      env: this._getEffectiveEnv(),
      waitStopMs,
      pollIntervalMs,
      ...stopOverrides,
    });
    if (res.stopped || res.alreadyStopped || res.requested) {
      this._remoteLaunched.delete(cleanEngine);
      this._ensureIdleSweepTimer();
    }
    this._probeCache = { at: 0, value: null };
    this.emitChange({
      type: "engine_stopped",
      engine: cleanEngine,
      reason,
      stopped: Boolean(res.stopped || res.alreadyStopped),
    });
    return { ...res, reason };
  }

  async sweepIdleLaunchedEngines({ nowMs = Date.now(), ...stopOverrides } = {}) {
    if (this._closing || this._idleAutoStopMinutes <= 0 || this._remoteLaunched.size === 0) {
      return { checked: 0, stopped: [] };
    }
    const idleLimitMs = this._idleAutoStopMinutes * 60_000;
    const entries = Array.from(this._remoteLaunched.values());
    const stoppedEngines = [];
    for (const rec of entries) {
      const eng = rec.engine;
      if (this._hasActiveTasksForEngine(eng)) {
        rec.lastActivityAt = Math.max(rec.lastActivityAt, nowMs);
        continue;
      }
      let effectiveLastMs = rec.lastActivityAt || rec.launchedAt || 0;
      if (typeof this._engineLastActivityResolver === "function") {
        try {
          const diskLastMs = Number(this._engineLastActivityResolver(eng) || 0);
          if (diskLastMs > effectiveLastMs) {
            effectiveLastMs = diskLastMs;
            rec.lastActivityAt = diskLastMs;
          }
        } catch {}
      }
      if (nowMs - effectiveLastMs < idleLimitMs) continue;
      try {
        const res = await this.stopEngine(eng, { reason: "idle_timeout", ...stopOverrides });
        if (res.stopped || res.alreadyStopped || res.requested) {
          stoppedEngines.push(eng);
        }
      } catch {}
    }
    return { checked: entries.length, stopped: stoppedEngines };
  }
}

export function createAgentHub(options) {
  return new AgentHub(options);
}
