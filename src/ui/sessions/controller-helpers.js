import { existsSync, statSync } from "node:fs";
import path from "node:path";

import {
  extractAntigravityConversationId,
  isAntigravityRpcEnvelope,
} from "../../agents/providers/antigravity.js";
import { findAntigravityTranscriptLocation } from "../../agents/providers/antigravity-transcript.js";
import { isUuid } from "../../agents/providers/bin-resolve.js";
import { isPidAlive } from "../../agents/process-utils.js";
import { aggregateEngineViews } from "../../agents/catalog.js";
import { resolveSessionControlCapabilities } from "../../agents/session-control.js";
import { isResultVerificationOnlyTask, sanitizeSensitiveText } from "../../agents/store.js";
import { readTaskLogTail } from "../../agents/task-log.js";
import { buildFastDshIndexEntries, listAllCodexRolloutFiles } from "../session-index.js";
import { loadAccioSessionDetail } from "./accio.js";
import { loadAntigravitySessionDetail } from "./antigravity.js";
import { loadClaudeSessionDetail } from "./claude.js";
import { loadCodexSessionDetail } from "./codex.js";
import {
  isCursorCloudAgentId,
  loadCursorSessionDetail,
  parseCursorDeepLink,
  resolveCursorStoragePaths,
} from "./cursor.js";
import { loadDoubaoSessionDetail } from "./doubao.js";
import { loadDshSessionDetail } from "./dsh.js";
import {
  loadEcosystemSessionDetail,
  loadMoonClawSessionDetail,
  loadQoderSessionDetail,
} from "./ecosystem.js";
import { loadFactorySessionDetail } from "./factory.js";
import { loadGeminiSessionDetail } from "./gemini.js";
import { loadHermesSessionDetail } from "./hermes.js";
import { MAX_SESSIONS_PER_ENGINE, normalizeToolStep } from "./io-cache.js";
import { loadMiMoSessionDetail } from "./mimo.js";
import { loadOpenClawSessionDetail } from "./openclaw.js";
import { loadOpenCodeSessionDetail } from "./opencode.js";
import { loadWorkBuddySessionDetail } from "./workbuddy.js";
import { loadZCodeSessionDetail } from "./zcode.js";

import { isFallbackSessionTitle } from "../ui-db.js";
export { isFallbackSessionTitle };

export function sanitizeTaskTimelineOutput(rawText) {
  const text = String(rawText || "");
  if (!text.trim()) return "";
  if (isAntigravityRpcEnvelope(text)) return "";
  return text;
}

const checkedTaskOutputs = new WeakMap();

export function healAntigravityMisboundTask(agentHub, task) {
  if (!task || task.engine !== "antigravity" || !task.taskId) return task;
  const store = agentHub?.store;
  const terminal = ["completed", "failed", "cancelled"].includes(task.status);
  const stamp = terminal && task.lastUpdatedAt && task.sessionId + ":" + task.lastUpdatedAt;
  let checked = store && checkedTaskOutputs.get(store);
  if (stamp && checked?.get(task.taskId) === stamp) return task;
  const candidates = [];
  if (task.result?.summary) candidates.push(String(task.result.summary));
  try {
    const out = agentHub?.store?.readTaskOutput?.(task.taskId, { cursor: null, maxChars: 16384 });
    if (out?.text) candidates.push(String(out.text));
    if (stamp && store && out?.mtimeMs && !candidates.some((raw) => raw.includes("conversationId"))) {
      if (!checked) {
        checked = new Map();
        checkedTaskOutputs.set(store, checked);
      }
      if (checked.size >= 512) checked.clear();
      checked.set(task.taskId, stamp);
    }
  } catch {}
  for (const raw of candidates) {
    if (!raw || !raw.includes("conversationId")) continue;
    if (!isAntigravityRpcEnvelope(raw) && !/"newConversation"\s*:/.test(raw)) continue;
    const realSid = extractAntigravityConversationId(raw);
    if (realSid && isUuid(realSid) && realSid !== task.sessionId) {
      task.sessionId = realSid;
      try {
        agentHub?.store?.repairTaskSessionId?.(task.taskId, realSid);
      } catch {}
      try {
        agentHub?._recordSessionIndex?.({
          engine: task.engine,
          sessionId: realSid,
          cwd: task.cwd || "",
          title: task.title || "",
          updatedAt: task.lastUpdatedAt || task.createdAt || "",
        });
      } catch {}
      return task;
    }
  }
  return task;
}

export function mapTaskStatusToUi(task) {
  if (!task) return "ready";
  if (task.status === "working" || task.status === "queued") {
    if (task.pid && !isPidAlive(task.pid)) return "error";
    return "running";
  }
  if (task.status === "input_required") return "waiting";
  if (task.status === "failed") return "error";
  return "ready";
}

export const SQLITE_FILE_RE = /\.(?:sqlite|sqlite3|db|vscdb)$/i;

const SESSION_LOOKUP_ENGINE_ALIASES = Object.freeze({
  ag: "antigravity",
  agy: "antigravity",
  "antigravity-acp": "antigravity",
  antigravity_acp: "antigravity",
  "claude-code": "claude",
  claude_code: "claude",
  claudecode: "claude",
  "claude-cli": "claude",
  claude_cli: "claude",
  "codex-cli": "codex",
  codex_cli: "codex",
  "openai-codex": "codex",
  "gemini-cli": "gemini",
  gemini_cli: "gemini",
  "doubao-cli": "doubao",
  doubao_cli: "doubao",
  "doubao-acp": "doubao",
  "cursor-agent": "cursor",
  "cursor-cloud": "cursor",
  grokbuild: "cursor",
  "grok-build": "cursor",
  grok_build: "cursor",
  "opencode-v2": "opencode",
  "opencode-ai": "opencode",
  mimocode: "mimo",
  "mimo-code": "mimo",
  "mimo-cli": "mimo",
  codebuddy: "workbuddy",
  "codebuddy-code": "workbuddy",
  cbc: "workbuddy",
  factory: "factory-droid",
  "factory-desktop": "factory-droid",
  moltbot: "openclaw",
  clawdbot: "openclaw",
  "ali-accio": "accio",
  "alibaba-accio": "accio",
});

export function normalizeSessionLookupId(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return "";
  const cursorLink = parseCursorDeepLink(clean);
  if (cursorLink?.sessionId) return `cursor:${cursorLink.sessionId}`;
  const colonIdx = clean.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = clean.slice(0, colonIdx).trim().toLowerCase();
    const rest = clean.slice(colonIdx + 1).trim();
    const mapped = SESSION_LOOKUP_ENGINE_ALIASES[rawPrefix];
    if (mapped && rest) return `${mapped}:${rest}`;
  }
  if (isCursorCloudAgentId(clean)) return `cursor:${clean}`;
  return clean;
}

export const NON_STOPPABLE_TRANSPORTS = new Set([
  "codex_queue",
  "opencode_http",
  "mimo_http",
  "cua_ui",
  "zcode_inbox",
  "claude_inbox",
  "inbox",
]);

export function statSourceFingerprint(sourcePath) {
  const clean = String(sourcePath || "").trim();
  if (!clean || !existsSync(clean)) {
    return {
      exists: false,
      isSqlite: SQLITE_FILE_RE.test(clean),
      isDirectory: false,
      mtimeMs: 0,
      size: 0,
    };
  }
  try {
    const st = statSync(clean);
    const isDirectory = typeof st.isDirectory === "function" && st.isDirectory();
    const isSqlite = !isDirectory && SQLITE_FILE_RE.test(clean);
    let mtimeMs = Number(st.mtimeMs) || 0;
    let size = Number(st.size) || 0;
    if (isSqlite) {
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${clean}${suffix}`;
        if (!existsSync(sidecar)) continue;
        try {
          const sideSt = statSync(sidecar);
          if (Number(sideSt.mtimeMs) > mtimeMs) mtimeMs = Number(sideSt.mtimeMs);
          if (suffix === "-wal") size += Number(sideSt.size) || 0;
        } catch {}
      }
    }
    return { exists: true, isSqlite, isDirectory, mtimeMs, size };
  } catch {
    return {
      exists: false,
      isSqlite: SQLITE_FILE_RE.test(clean),
      isDirectory: false,
      mtimeMs: 0,
      size: 0,
    };
  }
}

export function resolveEngineStopCapability(probe) {
  if (!probe || typeof probe !== "object") {
    return { stopMode: "unsupported", remoteStopSupported: false };
  }
  const engine = String(probe.engine || "").trim().toLowerCase();
  const transport = String(probe.transport || "").trim().toLowerCase();
  if (transport === "acp" || probe.acpSupported) {
    return { stopMode: "hard", remoteStopSupported: true };
  }
  if ((transport === "opencode_http" || transport === "mimo_http") && probe.sseSupported === true) {
    return { stopMode: "hard", remoteStopSupported: true };
  }
  if (NON_STOPPABLE_TRANSPORTS.has(transport)) {
    return { stopMode: "unsupported", remoteStopSupported: false };
  }
  if (engine === "antigravity") {
    const supported = Boolean(
      probe.running ||
        probe.desktopRunning ||
        probe.hasAgyCli ||
        transport === "agy_cli" ||
        transport === "agentapi_connectrpc"
    );
    return { stopMode: supported ? "hard" : "unsupported", remoteStopSupported: supported };
  }
  if (engine === "dsh") {
    const supported = Boolean(
      probe.available &&
        (transport === "dsh_http" || transport === "dsh_cli" || probe.running || probe.cliInstalled)
    );
    return { stopMode: supported ? "hard" : "unsupported", remoteStopSupported: supported };
  }
  if (
    transport === "codex_exec" ||
    transport === "codex_app_server" ||
    transport === "pi_rpc" ||
    transport === "claude_stream_json" ||
    transport === "claude_cli" ||
    transport === "zcode_cli" ||
    transport === "zcode_app_server" ||
    transport === "opencode_cli" ||
    transport === "mimo_cli" ||
    transport === "gemini_cli" ||
    transport === "doubao_cli" ||
    transport === "codebuddy_cli" ||
    transport === "workbuddy_cli" ||
    transport === "agy_cli" ||
    transport.endsWith("_cli") ||
    transport.endsWith("_rpc")
  ) {
    return { stopMode: "hard", remoteStopSupported: true };
  }
  return { stopMode: "unsupported", remoteStopSupported: false };
}

export function resolveSessionStopCapability({
  engine = "",
  status = "ready",
  transport = "",
  activeTask = null,
  probe = null,
  hasAlivePid = false,
  isLiveAcp = false,
  queuedCount = 0,
} = {}) {
  const normEngine = String(engine || activeTask?.engine || "").trim().toLowerCase();
  const normStatus = String(status || "ready").trim().toLowerCase();
  const normTransport = String(activeTask?.transport || transport || "").trim().toLowerCase();
  const qCount = Math.max(0, Number(queuedCount || 0));

  const isRunning = normStatus === "running";
  const isWaiting = normStatus === "waiting";

  let supportsHardStop = false;
  if (hasAlivePid || isLiveAcp) {
    supportsHardStop = true;
  } else if (
    normTransport === "acp" ||
    normTransport === "codex_app_server" ||
    normTransport === "pi_rpc" ||
    normTransport === "claude_stream_json" ||
    normTransport === "zcode_app_server" ||
    normTransport.endsWith("_rpc")
  ) {
    supportsHardStop = true;
  } else if (normTransport === "opencode_http" || normTransport === "mimo_http") {
    supportsHardStop = activeTask?.remoteStopSupported === true || probe?.sseSupported === true;
  } else if (NON_STOPPABLE_TRANSPORTS.has(normTransport)) {
    supportsHardStop = false;
  } else if (normEngine === "antigravity") {
    supportsHardStop = Boolean(
      probe?.running ||
        probe?.desktopRunning ||
        normTransport === "agentapi_connectrpc" ||
        normTransport === "agy_cli" ||
        activeTask?.remoteStopSupported === true
    );
  } else if (normEngine === "dsh") {
    supportsHardStop = Boolean(
      normTransport === "dsh_http" ||
        normTransport === "dsh_cli" ||
        probe?.transport === "dsh_http" ||
        probe?.running ||
        activeTask?.remoteStopSupported === true
    );
  } else if (activeTask && activeTask.remoteStopSupported === true) {
    supportsHardStop = true;
  }

  if (supportsHardStop) {
    const canStopWaiting = Boolean(
      isWaiting &&
        (normEngine === "antigravity" ||
          isLiveAcp ||
          hasAlivePid ||
          normTransport === "dsh_http" ||
          normTransport === "acp")
    );
    return {
      stopMode: "hard",
      remoteStopSupported: true,
      canStop: Boolean(isRunning || canStopWaiting || qCount > 0),
    };
  }
  if (qCount > 0) {
    return {
      stopMode: "queue_only",
      remoteStopSupported: false,
      canStop: true,
    };
  }
  return {
    stopMode: "unsupported",
    remoteStopSupported: false,
    canStop: false,
  };
}

export function formatEngineViews(probes, { includeCatalog = false } = {}) {
  const views = (Array.isArray(probes) ? probes : []).map((p) => {
    const stopCap = resolveEngineStopCapability(p);
    const controlCaps = resolveSessionControlCapabilities({ engine: p.engine, probe: p });
    const steerSupported =
      typeof p.steerSupported === "boolean" ? p.steerSupported : controlCaps.steerSupported;
    const interruptSupported =
      typeof p.interruptSupported === "boolean" ? p.interruptSupported : controlCaps.interruptSupported;
    return {
      engine: p.engine,
      ...(includeCatalog && p.label ? { label: p.label } : {}),
      installed: Boolean(p.installed),
      available: Boolean(p.available),
      running: Boolean(p.running),
      cliInstalled: Boolean(p.cliInstalled),
      cliReady: Boolean(p.cliReady),
      desktopInstalled: Boolean(p.desktopInstalled),
      desktopRunning: Boolean(p.desktopRunning),
      desktopLaunchable: Boolean(p.desktopLaunchable || p.desktopExecutable || p.desktopInstalled),
      remoteLaunched: Boolean(p.remoteLaunched),
      canStopDesktop: Boolean(p.desktopRunning && (p.remoteLaunched || p.transport === "cua_ui")),
      canLaunch: Boolean(
        p.canLaunch !== undefined
          ? p.canLaunch
          : !p.available &&
              p.installed &&
              Boolean(p.desktopExecutable || p.desktopInstalled) &&
              (p.issue === "not_running" || p.activationMode === "needs_desktop_open")
      ),
      activationMode: p.activationMode || (p.available ? "cli_ready" : "not_installed"),
      supportsPush: Boolean(p.supportsPush),
      foregroundPush: Boolean(p.foregroundPush),
      queueSupported: Boolean(p.queueSupported),
      steerSupported: Boolean(steerSupported),
      steerStrategy: controlCaps.steerStrategy,
      interruptSupported: Boolean(interruptSupported),
      bundledBin: Boolean(p.bundledBin),
      ...(p.hostId ? { hostId: p.hostId } : {}),
      ...(p.hostLabel ? { hostLabel: p.hostLabel } : {}),
      ...(Array.isArray(p.embeddedHosts) && p.embeddedHosts.length > 0 ? { embeddedHosts: p.embeddedHosts } : {}),
      ...(Array.isArray(p.embeddedKernels) && p.embeddedKernels.length > 0 ? { embeddedKernels: p.embeddedKernels } : {}),
      ...(includeCatalog && Array.isArray(p.aliases) && p.aliases.length > 0 ? { aliases: p.aliases } : {}),
      ...(Array.isArray(p.dataDirs) && p.dataDirs.length > 0 ? { dataDirs: p.dataDirs } : {}),
      windowDetected: Boolean(p.windowDetected),
      transport: p.transport || "none",
      acpSupported: Boolean(p.acpSupported),
      ...(includeCatalog ? { acpCapable: Boolean(p.acpSupported || p.acpRegistryId) } : {}),
      acpCommand: p.acpCommand || "",
      ...(includeCatalog && p.acpRegistryId ? { acpRegistryId: p.acpRegistryId } : {}),
      ...(includeCatalog && p.vendor ? { vendor: p.vendor } : {}),
      ...(includeCatalog && p.category ? { category: p.category } : {}),
      ...(includeCatalog && p.installLink ? { installLink: p.installLink } : {}),
      protocolVersion: p.acpSupported ? p.protocolVersion ?? 1 : null,
      foregroundHint: p.foregroundHint || "",
      stopMode: stopCap.stopMode,
      remoteStopSupported: stopCap.remoteStopSupported,
      issue: p.issue ?? null,
      nextStep: p.nextStep || "",
    };
  });
  return includeCatalog ? aggregateEngineViews(views, { includeCatalog: true }) : views;
}

export function buildAcpRawItems(acpEvents, taskCwd) {
  if (!Array.isArray(acpEvents?.items)) return null;
  const out = [];
  for (const ev of acpEvents.items) {
    if (!ev) continue;
    if (ev.kind === "thought" || ev.kind === "thinking") {
      out.push({ kind: "thinking", text: ev.text || "", time: ev.timestamp || "" });
    } else if (ev.kind === "user" || ev.kind === "assistant") {
      out.push({ kind: ev.kind, text: ev.text || "", time: ev.timestamp || "" });
    } else if (ev.kind === "plan" && Array.isArray(ev.entries)) {
      out.push({
        kind: "tool",
        name: "update_plan",
        arguments: {
          todos: ev.entries.map((entry) => ({
            content: entry?.content || entry?.title || "",
            status: entry?.status || "pending",
          })),
        },
        status: "ok",
        time: ev.timestamp || "",
      });
    } else if (ev.kind === "tool") {
      const diffObj = ev.diff || (Array.isArray(ev.diffs) ? ev.diffs[0] : null);
      const args = diffObj
        ? {
            file_path: ev.filePath || diffObj.path || "",
            old_string: diffObj.oldText ?? "",
            new_string: diffObj.newText ?? "",
          }
        : ev.rawInput !== undefined
        ? ev.rawInput
        : ev.input || ev.title || "";
      const step = normalizeToolStep(
        {
          id: ev.toolCallId || "",
          name: diffObj ? "edit_file" : ev.name || "acp_tool",
          arguments: args,
          output: ev.output || "",
          status: ev.status === "error" ? "error" : ev.status === "running" ? "running" : "ok",
          isError: ev.status === "error",
          time: ev.timestamp || "",
        },
        taskCwd
      );
      if (!diffObj && ev.title && ev.title !== step.summary && (!step.summary || step.summary === step.name)) {
        step.summary = sanitizeSensitiveText(ev.title).slice(0, 140);
      }
      out.push({ kind: "tool", ...step });
    }
  }
  return out;
}

export function attachReplyCapabilities(items, probeMap, registered) {
  for (const item of items) {
    const p = probeMap.get(item.engine);
    if (item.transport === "acp") {
      item.canReply = true;
      item.acpSupported = true;
      item.foregroundPush = false;
      item.queueSupported = true;
      item.steerSupported = false;
    } else if (item.engine === "zcode" || item.engine === "claude") {
      if (item.inboxArmed) {
        item.canReply = true;
        item.foregroundPush = true;
        item.queueSupported = true;
        item.steerSupported = true;
        item.transport = `${item.engine}_inbox`;
      } else if (p?.available && p?.supportsPush) {
        item.canReply = true;
        if (item.engine === "claude" && p.streamRpcSupported) {
          item.foregroundPush = Boolean(p.foregroundPush);
          item.queueSupported = Boolean(p.queueSupported);
          item.steerSupported = true;
          item.transport = p.transport || "claude_stream_json";
        } else if (item.engine === "zcode" && p.appServerSupported) {
          item.foregroundPush = Boolean(p.foregroundPush);
          item.queueSupported = Boolean(p.queueSupported);
          item.steerSupported = true;
          item.transport = p.transport || "zcode_app_server";
        } else {
          item.foregroundPush = Boolean(p.windowDetected);
          item.queueSupported = false;
          item.transport = p.windowDetected ? "cua_ui" : p.bundledBin ? `${item.engine}_cli` : "inbox";
          item.steerSupported = Boolean(
            typeof p.steerSupported === "boolean"
              ? p.steerSupported
              : item.transport === "cua_ui" || (!p.cliReady && p.windowDetected)
          );
        }
      }
    } else if (p?.available && p?.supportsPush) {
      item.canReply = true;
      item.foregroundPush = Boolean(p.foregroundPush);
      item.queueSupported = Boolean(p.queueSupported);
      item.transport = p.transport || "";
      const caps = resolveSessionControlCapabilities({
        engine: item.engine,
        probe: p,
        transport: item.transport,
      });
      item.steerSupported = Boolean(typeof p.steerSupported === "boolean" ? p.steerSupported : caps.steerSupported);
    } else if (item.engine === "dsh") {
      const reg = registered.find(
        (r) => r.engine === "dsh" && (!item.cwd || !r.workspace || path.resolve(r.workspace) === path.resolve(item.cwd))
      );
      if (reg) {
        item.canReply = true;
        item.registeredAgentId = reg.agentId;
        item.steerSupported = Boolean(p?.steerSupported ?? p?.transport === "dsh_http");
      }
    } else if (item.engine === "antigravity" && p?.acpSupported) {
      item.canReply = true;
      item.acpSupported = true;
      item.steerSupported = false;
    }
  }
}

export function stripInternalSession(s) {
  if (!s) return s;
  const { mtimeMs, _dshMeta, _openCodeMeta, _cursorMeta, _logTerminalDone, rolloutPath, source, sourcePath, sourceMtimeMs, sourceSize, ...rest } = s;
  if (typeof rest.preview === "string" && rest.preview.length > 140) {
    rest.preview = rest.preview.slice(0, 140);
  }
  return rest;
}

export function mergeCollabSummaries(hubSum, hintSum) {
  if (!hubSum && !hintSum) return undefined;
  if (!hubSum) return hintSum;
  if (!hintSum) return hubSum;
  const peers = [];
  const seen = new Set();
  for (const p of [...(hubSum.peers || []), ...(hintSum.peers || [])]) {
    const k = p?.id || `${p?.engine || ""}:${p?.title || ""}`;
    if (!k || seen.has(k)) continue;
    seen.add(k);
    peers.push(p);
    if (peers.length >= 4) break;
  }
  const subagents = Array.isArray(hubSum.subagents) && hubSum.subagents.length > 0
    ? hubSum.subagents
    : Array.isArray(hintSum.subagents)
    ? hintSum.subagents
    : undefined;
  const subagentCount = Math.max(Number(hubSum.subagentCount || 0), Number(hintSum.subagentCount || 0));
  const runningSubagentCount = Math.max(
    Number(hubSum.runningSubagentCount || 0),
    Number(hintSum.runningSubagentCount || 0)
  );
  return {
    dispatchedCount: Math.max(Number(hubSum.dispatchedCount || 0), Number(hintSum.dispatchedCount || 0)),
    runningCount: Math.max(Number(hubSum.runningCount || 0), Number(hintSum.runningCount || 0), runningSubagentCount),
    receivedCount: Math.max(Number(hubSum.receivedCount || 0), Number(hintSum.receivedCount || 0)),
    peers,
    ...(subagents ? { subagents, subagentCount, runningSubagentCount } : {}),
  };
}

export function extractCollabSummaryFromTimeline(timeline) {
  let dispatchedCount = 0;
  let runningCount = 0;
  let receivedCount = 0;
  const peers = [];
  const seen = new Set();
  for (const item of Array.isArray(timeline) ? timeline : []) {
    if (item?.kind === "user" && item.inboundCollab) {
      receivedCount += 1;
      const ic = item.inboundCollab;
      const k = ic.fromId || ic.fromRef || ic.fromTitle;
      if (k && !seen.has(k) && peers.length < 4) {
        seen.add(k);
        peers.push({
          id: ic.fromId || "",
          title: ic.fromTitle || ic.fromRef || "Agent",
          engine: ic.fromEngine || "",
          direction: "inbound",
          status: "ok",
        });
      }
    } else if (item?.kind === "process_group" && Array.isArray(item.steps)) {
      for (const st of item.steps) {
        if (st?.stepKind === "collab" && st.collab) {
          const c = st.collab;
          if (c.direction === "inbound") receivedCount += 1;
          else dispatchedCount += 1;
          if (c.status === "running" || c.status === "waiting") runningCount += 1;
          const k = c.peerId || c.peerTitle || c.peerAgentLabel;
          if (k && !seen.has(k) && peers.length < 4) {
            seen.add(k);
            peers.push({
              id: c.peerId || "",
              title: c.peerTitle || c.peerAgentLabel || "Agent",
              engine: c.peerEngine || "",
              direction: c.direction || "outbound",
              status: c.status || "ok",
            });
          }
        }
      }
    }
  }
  if (dispatchedCount === 0 && receivedCount === 0) return null;
  return { dispatchedCount, runningCount, receivedCount, peers };
}

export function getTasksGroupedBySession(agentHub) {
  const tasks = agentHub.store.listTasks({ limit: 200 });
  tasks.sort((a, b) => {
    const tb = Date.parse(b.lastUpdatedAt || b.createdAt || "") || 0;
    const ta = Date.parse(a.lastUpdatedAt || a.createdAt || "") || 0;
    return tb - ta;
  });
  const grouped = new Map();
  for (const t of tasks) {
    if (!t?.taskId) continue;
    healAntigravityMisboundTask(agentHub, t);
    const sid = t.sessionId || "";
    const key = sid ? `${t.engine}:${sid}` : `task:${t.taskId}`;
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push(t);
  }
  return grouped;
}

export function hasCleanExitInTaskLog(logPath) {
  const tail = readTaskLogTail(logPath, { maxLines: 30, maxChars: 4000 });
  if (!tail) return false;
  const lines = tail.split(/\r?\n/);
  let cleanFound = false;
  for (const line of lines) {
    if (/\[exit\]\s+code=0(?:\s|$)/i.test(line)) {
      cleanFound = true;
      continue;
    }
    if (/\[exit\]\s+code=(?!0(?:\s|$))\S+/i.test(line) || /\[abort\]/i.test(line)) {
      cleanFound = false;
      continue;
    }
    if (/"eventName"\s*:\s*"cli_task_finished"/.test(line) && /"code"\s*:\s*"ok"/i.test(line)) {
      cleanFound = true;
      continue;
    }
    if (
      /"type"\s*:\s*"result"/.test(line) &&
      /"subtype"\s*:\s*"success"/.test(line) &&
      !/"is_error"\s*:\s*true/i.test(line)
    ) {
      cleanFound = true;
    }
  }
  return cleanFound;
}

export function resolveSessionTaskCalibration(agentHub, scheduleTaskInspectReconcile, tasksForKey, probe, existing, nowMs = Date.now()) {
  if (!Array.isArray(tasksForKey) || tasksForKey.length === 0) return null;

  const authTask =
    tasksForKey.find(
      (t) =>
        (t.status === "working" || t.status === "input_required") &&
        ((t.pid && isPidAlive(t.pid)) || agentHub.acpManager?.hasTask?.(t.taskId))
    ) ||
    tasksForKey.find((t) => t.status === "input_required" || t.status === "working") ||
    tasksForKey.find((t) => t.status !== "queued") ||
    tasksForKey[0];

  for (const older of tasksForKey) {
    if (older === authTask) continue;
    if (older.status !== "working" && older.status !== "input_required") continue;
    if (authTask.status === "queued") continue;
    if (!authTask.interruptedTaskIds?.includes?.(older.taskId) && older.status === "input_required") continue;
    const olderAlive = Boolean((older.pid && isPidAlive(older.pid)) || agentHub.acpManager?.hasTask?.(older.taskId));
    if (!olderAlive) {
      const newerDone = authTask.status === "completed" && !authTask.result?.steered;
      if (newerDone) {
        scheduleTaskInspectReconcile(older, {
          markUnverified: true,
        });
      }
    }
  }

  const hasAlivePid = Boolean(authTask.pid && isPidAlive(authTask.pid));
  const hasDeadPid = Boolean(authTask.pid && !isPidAlive(authTask.pid));
  const isAlreadyTerminal =
    authTask.status === "completed" ||
    authTask.status === "cancelled" ||
    authTask.status === "canceled" ||
    authTask.status === "failed";
  const rawUiStatus = mapTaskStatusToUi(authTask);
  const isLiveAcp = Boolean(agentHub.acpManager?.hasTask?.(authTask.taskId));
  const isOrphanAcp = Boolean(
    (rawUiStatus === "running" || rawUiStatus === "waiting") &&
      authTask.transport === "acp" &&
      agentHub.acpManager &&
      !isLiveAcp
  );
  const taskCreatedMs = Date.parse(authTask.createdAt || authTask.lastUpdatedAt || "") || 0;
  const taskUpdatedMs = Date.parse(authTask.lastUpdatedAt || authTask.createdAt || "") || taskCreatedMs;
  const diskMtimeMs = Number(existing?.sourceMtimeMs || existing?.mtimeMs || 0);

  let effStatus = existing?.status || "ready";
  let showPendingPermission = false;
  let synthesizedVerification = null;

  const baselineMtime = Number(authTask.baselineMtimeMs || authTask.baseline?.mtimeMs || 0);
  const dispatchedAtMs = Number(authTask.dispatchedAtMs || 0) || taskCreatedMs;

  if (hasDeadPid && !isAlreadyTerminal) {
    effStatus = "waiting";
    const pendingTask = scheduleTaskInspectReconcile(authTask, {
      markUnverified: true,
      reason: "任务进程已退出，最终结果无法确认。请先检查执行记录，再决定是否回报结果或重试。",
    });
    synthesizedVerification = pendingTask?.inputRequests?.result_verification || null;
    showPendingPermission = true;
  } else if (isOrphanAcp) {
    effStatus = existing ? existing.status || "ready" : "error";
    scheduleTaskInspectReconcile(authTask, {
      markFailed: true,
      reason: "ACP session no longer active",
    });
  } else if (rawUiStatus === "running" || rawUiStatus === "waiting") {
    if (hasAlivePid || isLiveAcp) {
      effStatus = rawUiStatus;
      showPendingPermission = authTask.status === "input_required";
    } else {
      const updatedAfterBaseline =
        baselineMtime > 0
          ? diskMtimeMs > baselineMtime
          : dispatchedAtMs > 0 && diskMtimeMs > dispatchedAtMs;
      const completedOnDisk = Boolean(
        authTask.status === "working" && authTask.engine !== "antigravity" && existing && existing._logTerminalDone && existing.status === "ready" && updatedAfterBaseline
      );
      const logStagnantPastTask = Boolean(
        authTask.status !== "input_required" &&
          existing &&
          existing.status === "ready" &&
          diskMtimeMs > 0 &&
          diskMtimeMs <= taskCreatedMs + 1000 &&
          nowMs - taskUpdatedMs > 180_000
      );
      const quietSinceMs = nowMs - Math.max(taskUpdatedMs, diskMtimeMs);
      const staleTimeout =
        authTask.status !== "input_required" &&
        ((nowMs - taskUpdatedMs > 10 * 60_000 && !probe?.desktopRunning && Boolean(existing)) ||
          (Boolean(existing) && quietSinceMs > 30 * 60_000));

      if (existing?._liveAuthoritative && existing?.status === "waiting") {
        effStatus = "waiting";
        showPendingPermission = true;
      } else if (
        existing?._liveAuthoritative &&
        existing?.status === "ready" &&
        isResultVerificationOnlyTask(authTask)
      ) {
        effStatus = "ready";
        showPendingPermission = false;
      } else if (completedOnDisk) {
        effStatus = "waiting";
        const pendingTask = scheduleTaskInspectReconcile(authTask, {
          markUnverified: true,
          reason: "会话已有回复，但无法确认是否属于此任务。请先检查会话，再回报此任务的结果。",
        });
        synthesizedVerification = pendingTask?.inputRequests?.result_verification || null;
        showPendingPermission = true;
      } else if (logStagnantPastTask || staleTimeout) {
        effStatus = rawUiStatus;
        scheduleTaskInspectReconcile(authTask);
      } else {
        effStatus = rawUiStatus;
        showPendingPermission = authTask.status === "input_required";
        if (
          authTask.engine === "antigravity" ||
          authTask.transport === "dsh_http" ||
          authTask.transport === "opencode_http" ||
          authTask.transport === "mimo_http"
        ) {
          scheduleTaskInspectReconcile(authTask);
        }
      }
    }
  } else if (rawUiStatus === "error") {
    effStatus = nowMs - taskUpdatedMs < 300_000 ? "error" : existing?.status || "ready";
  } else {
    const isCompletedSteerOnly = Boolean(
      authTask.status === "completed" && authTask.result?.steered
    );
    if (isCompletedSteerOnly) {
      if (existing?.status === "waiting") {
        effStatus = "waiting";
      } else if (existing?._logTerminalDone && existing?.status === "ready") {
        effStatus = "ready";
      } else if (existing?.status === "running" || (nowMs - taskUpdatedMs < 30_000 && !existing?._logTerminalDone)) {
        effStatus = "running";
      } else {
        effStatus = existing?.status || "ready";
      }
    } else {
      const newerDiskActive = Boolean(
        authTask.transport !== "acp" &&
          existing &&
          (existing.status === "waiting" || (existing.status === "running" && !existing._logTerminalDone)) &&
          (existing._liveAuthoritative || (existing.sourcePath && diskMtimeMs > taskUpdatedMs + 1000))
      );
      effStatus = newerDiskActive ? existing.status : "ready";
    }
  }

  const acpTimeline = authTask.transport === "acp" ? agentHub.acpManager?.readTaskTimeline?.(authTask.taskId) : null;
  const rawDshApproval = authTask.inputRequests?.dsh_approval || null;
  const canReplyDshPerm = typeof agentHub?.providers?.get?.("dsh")?.respondToPermission === "function";
  const normalizedDshPerm = rawDshApproval
    ? {
        engine: "dsh",
        requestId: String(rawDshApproval.requestId || authTask.taskId || "dsh_approval"),
        kind: String(rawDshApproval.kind || "approval"),
        title: String(rawDshApproval.summary || "DSH waiting for approval"),
        command: String(rawDshApproval.command || ""),
        locations: [],
        allowDenyInstruction: canReplyDshPerm,
        remoteReplySupported: canReplyDshPerm,
        options: canReplyDshPerm
          ? [
              { optionId: "allow_once", kind: "allow_once", allow: true, labelKey: "permissionAllowOnce", name: "Allow Once" },
              { optionId: "deny", kind: "reject_once", allow: false, labelKey: "permissionRejectOnce", name: "Reject" },
            ]
          : [],
      }
    : null;
  const pendingQuestion = showPendingPermission
    ? ((synthesizedVerification || authTask.inputRequests?.result_verification)
        ? { taskId: authTask.taskId, requestId: (synthesizedVerification || authTask.inputRequests.result_verification).requestId, resultVerification: true, questions: [{ question: (synthesizedVerification || authTask.inputRequests.result_verification).summary, options: [] }] }
        : null) || authTask.inputRequests?.codex_question ||
      authTask.inputRequests?.antigravity_question ||
      existing?.pendingQuestion ||
      null
    : effStatus === "waiting"
    ? existing?.pendingQuestion || null
    : null;
  const pendingPermission = showPendingPermission
    ? (pendingQuestion
        ? null
        : authTask.inputRequests?.acp_permission ||
          authTask.inputRequests?.antigravity_permission ||
          normalizedDshPerm ||
          acpTimeline?.pendingPermission ||
          existing?.pendingPermission ||
          null)
    : effStatus === "waiting" && !pendingQuestion
    ? existing?.pendingPermission || null
    : null;

  const stopCap = resolveSessionStopCapability({
    engine: authTask.engine || existing?.engine || "",
    status: effStatus,
    transport: authTask.transport || existing?.transport || "",
    activeTask: authTask,
    probe,
    hasAlivePid,
    isLiveAcp,
    queuedCount: Number(existing?.queuedCount || 0),
  });

  const lastError =
    effStatus === "error"
      ? sanitizeSensitiveText(String(authTask.error?.message || authTask.statusMessage || "").trim()).slice(0, 500)
      : "";
  const lastErrorTaskId = effStatus === "error" ? String(authTask.taskId || "") : "";
  const lastErrorAt = effStatus === "error" ? String(authTask.lastUpdatedAt || authTask.createdAt || "") : "";

  return {
    authTask,
    effStatus,
    hasAlivePid,
    isLiveAcp,
    pendingPermission,
    pendingQuestion,
    canStop: stopCap.canStop,
    stopMode: stopCap.stopMode,
    remoteStopSupported: stopCap.remoteStopSupported,
    taskUpdatedMs,
    lastError,
    lastErrorTaskId,
    lastErrorAt,
  };
}

export function resolveSourceFingerprint(homeDir, engine, sid, existing, { env = process.env } = {}) {
  let sourcePath = String(existing?.sourcePath || existing?.rolloutPath || existing?._dshMeta?.zstdFile || "");
  if (engine === "cursor") {
    const storage = resolveCursorStoragePaths({ homeDir, env });
    const candidates = new Set();
    if (sourcePath && existsSync(sourcePath)) candidates.add(sourcePath);
    if (existing?._cursorMeta?.globalDbPath && existsSync(existing._cursorMeta.globalDbPath)) {
      candidates.add(existing._cursorMeta.globalDbPath);
    }
    if (existing?._cursorMeta?.searchDbPath && existsSync(existing._cursorMeta.searchDbPath)) {
      candidates.add(existing._cursorMeta.searchDbPath);
    }
    if (existing?._cursorMeta?.transcriptPath && existsSync(existing._cursorMeta.transcriptPath)) {
      candidates.add(existing._cursorMeta.transcriptPath);
    }
    for (const p of storage.globalDbPaths) candidates.add(p);
    for (const p of storage.searchDbPaths) candidates.add(p);
    let maxMtime = Number(existing?.sourceMtimeMs || existing?.mtimeMs || 0);
    let totalSize = 0;
    let firstPath = sourcePath;
    for (const p of candidates) {
      const st = statSourceFingerprint(p);
      if (!st.exists) continue;
      if (!firstPath) firstPath = p;
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      totalSize += st.size;
    }
    if (firstPath) {
      return {
        sourcePath: firstPath,
        isSqlite: SQLITE_FILE_RE.test(firstPath),
        isDirectory: false,
        mtimeMs: maxMtime,
        size: totalSize,
      };
    }
  }
  if (engine === "antigravity" && (!sourcePath || !existsSync(sourcePath))) {
    const loc = findAntigravityTranscriptLocation(sid, { homeDir });
    sourcePath = loc?.filePath || "";
  } else if (engine === "codex" && (!sourcePath || !existsSync(sourcePath))) {
    const codexRoot = path.join(homeDir, ".codex", "sessions");
    if (sid && existsSync(codexRoot)) {
      const match = listAllCodexRolloutFiles(codexRoot).find((f) => f.name.includes(sid));
      if (match) sourcePath = match.full;
    }
  } else if (engine === "dsh" && (!sourcePath || !existsSync(sourcePath))) {
    const found = buildFastDshIndexEntries(homeDir, { limit: MAX_SESSIONS_PER_ENGINE }).find((x) => x.sessionId === sid);
    if (found?._dshMeta?.zstdFile) sourcePath = found._dshMeta.zstdFile;
  } else if (engine === "zcode" && (!sourcePath || !existsSync(sourcePath))) {
    const zdb = path.join(homeDir, ".zcode", "cli", "db", "db.sqlite");
    if (existsSync(zdb)) sourcePath = zdb;
  } else if (engine === "workbuddy" && (!sourcePath || !existsSync(sourcePath))) {
    const wbDb = path.join(homeDir, ".workbuddy", "workbuddy.db");
    if (existsSync(wbDb)) sourcePath = wbDb;
  }
  if (sourcePath && existsSync(sourcePath)) {
    const st = statSourceFingerprint(sourcePath);
    if (st.exists) {
      if (st.isSqlite) {
        return {
          sourcePath,
          isSqlite: true,
          isDirectory: false,
          mtimeMs: Math.max(st.mtimeMs, Number(existing?.sourceMtimeMs || existing?.mtimeMs || 0)),
          size: st.size,
        };
      }
      return {
        sourcePath,
        isSqlite: false,
        isDirectory: st.isDirectory,
        mtimeMs: st.mtimeMs,
        size: st.size,
      };
    }
  }
  if (engine === "codex") {
    const histDb = path.join(homeDir, ".codex", "thread_history_1.sqlite");
    if (existsSync(histDb)) {
      const st = statSourceFingerprint(histDb);
      if (st.exists) {
        return {
          sourcePath: histDb,
          isSqlite: true,
          isDirectory: false,
          mtimeMs: Math.max(st.mtimeMs, Number(existing?.sourceMtimeMs || existing?.mtimeMs || 0)),
          size: st.size,
        };
      }
    }
  }
  return {
    sourcePath,
    isSqlite: SQLITE_FILE_RE.test(sourcePath),
    isDirectory: false,
    mtimeMs: Number(existing?.sourceMtimeMs || existing?.mtimeMs) || 0,
    size: Number(existing?.sourceSize) || 0,
  };
}

export function applyActiveRuntimeStatusToTimeline(timeline, activeBackgroundTasks = [], activeSubagents = []) {
  if (!Array.isArray(timeline) || timeline.length === 0) return timeline;
  const activeTaskIds = new Set();
  for (const t of Array.isArray(activeBackgroundTasks) ? activeBackgroundTasks : []) {
    if (t?.taskId) activeTaskIds.add(String(t.taskId).trim());
  }
  const activeSubIds = new Set();
  for (const s of Array.isArray(activeSubagents) ? activeSubagents : []) {
    const cid = String(s?.conversationId || "").trim().toLowerCase();
    if (!cid) continue;
    activeSubIds.add(cid);
    activeSubIds.add(`antigravity:${cid}`);
  }
  if (activeTaskIds.size === 0 && activeSubIds.size === 0) return timeline;

  const isStepActive = (st) => {
    if (!st || typeof st !== "object") return false;
    if (st.stepKind === "collab" && st.collab && activeSubIds.size > 0) {
      const peerSid = String(st.collab.peerSessionId || "").trim().toLowerCase();
      const peerId = String(st.collab.peerId || "").trim().toLowerCase();
      if ((peerSid && activeSubIds.has(peerSid)) || (peerId && activeSubIds.has(peerId))) {
        return true;
      }
    }
    if (st.stepKind === "tool" && activeTaskIds.size > 0) {
      const bgId = String(st.bgTaskId || "").trim();
      if (bgId && activeTaskIds.has(bgId)) return true;
      if (st.outputPreview) {
        const m = String(st.outputPreview).match(/task id:\s*([^\s\r\n]+)/i);
        if (m && m[1] && activeTaskIds.has(m[1].trim())) return true;
      }
    }
    return false;
  };

  const patchStep = (st) => {
    if (!isStepActive(st)) return st;
    if (st.stepKind === "collab" && st.collab) {
      if (st.status === "running" && st.collab.status === "running") return st;
      return {
        ...st,
        status: "running",
        collab: { ...st.collab, status: "running" },
      };
    }
    if (st.status === "running") return st;
    return { ...st, status: "running" };
  };

  return timeline.map((turn) => {
    if (!turn || turn.kind !== "process_group") return turn;
    let changed = false;
    const nextSteps = Array.isArray(turn.steps)
      ? turn.steps.map((st) => {
          const ps = patchStep(st);
          if (ps !== st) changed = true;
          return ps;
        })
      : turn.steps;
    const nextTools = Array.isArray(turn.tools)
      ? turn.tools.map((st) => {
          const ps = patchStep(st);
          if (ps !== st) changed = true;
          return ps;
        })
      : turn.tools;
    if (!changed) return turn;
    return {
      ...turn,
      steps: nextSteps,
      tools: nextTools,
    };
  });
}

export function buildDetailVersion(merged, totalTurns, sourceMtimeMs = 0, sourceSize = 0) {
  const qLen = Number(merged?.queuedCount || 0);
  const permKey = merged?.pendingPermission?.requestId || "";
  const status = String(merged?.status || "ready");
  const canStopBit = merged?.canStop ? 1 : 0;
  const stopMode = String(merged?.stopMode || "");
  const errKey =
    status === "error"
      ? `${String(merged?.lastErrorTaskId || "")}:${String(merged?.lastError || "").length}`
      : "";
  const bgTaskSig = Array.isArray(merged?.activeBackgroundTasks) && merged.activeBackgroundTasks.length > 0
    ? merged.activeBackgroundTasks.map((t) => t?.taskId || "").filter(Boolean).join(",")
    : "";
  const subSig = Array.isArray(merged?.activeSubagents) && merged.activeSubagents.length > 0
    ? merged.activeSubagents.map((s) => s?.conversationId || "").filter(Boolean).join(",")
    : "";
  const asyncSig = bgTaskSig || subSig ? `:${bgTaskSig}/${subSig}` : "";
  const mt = Math.round(Number(sourceMtimeMs || merged?.sourceMtimeMs || merged?.mtimeMs || 0));
  const sz = Number(sourceSize || merged?.sourceSize || 0);
  const replySig = merged?.engine === "opencode" && merged.canReply ? ":reply" : "";
  return `${mt}:${sz}:${Number(totalTurns || 0)}:${status}:${qLen}:${canStopBit}:${stopMode}:${permKey}:${errKey}${asyncSig}${replySig}`;
}

export function loadFullParsedDetailByEngine(
  homeDir,
  engine,
  sid,
  existing,
  { collabCtx = null, tailOnly = false, tailLimit = 15, allowIncremental = true, env = process.env } = {}
) {
  if (engine === "codex") return loadCodexSessionDetail(homeDir, sid, existing, { collabCtx, tailOnly, tailLimit, allowIncremental });
  if (engine === "dsh") return loadDshSessionDetail(homeDir, sid, existing, { collabCtx });
  if (engine === "antigravity") return loadAntigravitySessionDetail(homeDir, sid, existing, { collabCtx, tailOnly, tailLimit, allowIncremental });
  if (engine === "claude") return loadClaudeSessionDetail(homeDir, sid, existing, { collabCtx, tailOnly, tailLimit, allowIncremental });
  if (engine === "opencode") return loadOpenCodeSessionDetail(homeDir, sid, existing, { collabCtx, env });
  if (engine === "mimo") return loadMiMoSessionDetail(homeDir, sid, existing, { collabCtx, env });
  if (engine === "zcode") return loadZCodeSessionDetail(homeDir, sid, existing, { collabCtx });
  if (engine === "workbuddy") return loadWorkBuddySessionDetail(homeDir, sid, existing, { collabCtx });
  if (engine === "cursor") return loadCursorSessionDetail(homeDir, sid, existing, { collabCtx, env });
  if (engine === "gemini") return loadGeminiSessionDetail(homeDir, sid, existing);
  if (engine === "doubao") return loadDoubaoSessionDetail(homeDir, sid, existing, { env });
  if (engine === "accio") return loadAccioSessionDetail(homeDir, sid, existing);
  if (engine === "factory-droid") return loadFactorySessionDetail(homeDir, sid, existing);
  if (engine === "hermes") return loadHermesSessionDetail(homeDir, sid, existing);
  if (engine === "openclaw") return loadOpenClawSessionDetail(homeDir, sid, existing, { env });
  if (engine === "moonclaw") return loadMoonClawSessionDetail(homeDir, sid, existing, { env });
  if (engine === "qoder") return loadQoderSessionDetail(homeDir, sid, existing);
  return loadEcosystemSessionDetail(homeDir, engine, sid, existing, { env });
}
