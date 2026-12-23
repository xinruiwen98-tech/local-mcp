import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeRunningSendMode } from "../../core/config.js";
import { formatShortAgentId, markTaskResultUnverified } from "../../agents/hub.js";
import { detectAcpAgent, resolveAcpAgentDefinition } from "../../agents/acp-registry.js";
import {
  detectAntigravityStorageFromPath,
  findAntigravityTranscriptLocation,
  resolveAntigravityBrainDir,
  resolveAntigravityCliBrainDir,
} from "../../agents/providers/antigravity-transcript.js";
import { getEngineModelCatalog, getEngineModelCatalogSync, normalizeEffortToken } from "../../agents/model-catalog.js";
import { getEnginePermissionSpec, isAcpPolicyMode } from "../../agents/permission-modes.js";
import { resolveSessionControlCapabilities } from "../../agents/session-control.js";
import { isPlaceholderModelName } from "../copy.js";
import { isPidAlive, killProcessTree } from "../../agents/process-utils.js";
import { normalizeProjectPathKey } from "../../agents/projects.js";
import { createQuotaService } from "../engine-quota.js";
import { annotateSessionsWithProjects, hydrateDshEntryIfNeeded, paginateSessionsIndex } from "../session-index.js";
import { createStepDetailStore } from "../step-details.js";
import { openUiDb } from "../ui-db.js";
import {
  attachReplyCapabilities,
  formatEngineViews,
  normalizeSessionLookupId,
  resolveSessionStopCapability,
  resolveSourceFingerprint,
  stripInternalSession,
} from "./controller-helpers.js";
import { createDetailLoader } from "./detail-loader.js";
import {
  buildAcpHandoffPromptBlocks,
  createHandoffSnapshotAsync,
  createHandoffError,
  createInMemorySessionChainsRepository,
  formatNativeShortcutPrompt,
  readHandoffSnapshot,
  resolveDefaultHandoffDir,
  stripLeadingHandoffShortcut,
  supportsProtocolContextHook,
} from "../handoff.js";
import { summarizeTitle } from "./io-cache.js";
import { createSnapshotStore } from "./snapshot-store.js";
import { createTurnIndexer } from "./turn-indexer.js";
import { discoverOpenCodeLocations } from "../../agents/embedded-runtimes.js";
import { createAntigravityUsageObserver } from "./antigravity-usage-observer.js";
import { createClaudeUsageObserver } from "./claude-usage-observer.js";
import { createCodexUsageObserver } from "./codex-usage-observer.js";
import { createDshUsageObserver } from "./dsh-usage-observer.js";
import { createGeminiUsageObserver } from "./gemini-usage-observer.js";
import { createOpenCodeUsageObserver } from "./opencode-usage-observer.js";
import { mergeObservedUsageSummary } from "./usage-observer.js";
import { createWorkBuddyUsageObserver } from "./workbuddy-usage-observer.js";

export function createSessionController({
  config,
  agentHub,
  homeDir = os.homedir(),
  dbPath,
  env = process.env,
  fetchFn,
  enableTurnIndexer = true,
  enableBackgroundSync = true,
  hasActiveConsumers = null,
} = {}) {
  const events = new EventEmitter();
  events.setMaxListeners(50);

  const resolvedDbPath =
    dbPath !== undefined
      ? dbPath
      : process.env.LOCALMCP_UI_DB_PATH !== undefined
      ? process.env.LOCALMCP_UI_DB_PATH
      : path.join(homeDir, ".local-mcp", "ui-cache.sqlite");
  const uiDb = resolvedDbPath ? openUiDb(resolvedDbPath) : null;
  const sessionChains = uiDb?.chains || createInMemorySessionChainsRepository();
  const handoffDir = resolveDefaultHandoffDir(homeDir);
  const stepDetailStore = createStepDetailStore({ dbPath: resolvedDbPath });
  const customTitlesPath = resolvedDbPath ? path.join(path.dirname(resolvedDbPath), "session-titles.json") : "";
  const customTitles = new Map();
  if (customTitlesPath && existsSync(customTitlesPath)) {
    try {
      const parsed = JSON.parse(readFileSync(customTitlesPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const clean = String(v || "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
          if (k && clean) customTitles.set(k, clean);
        }
      }
    } catch {
      // ignore corrupted custom titles file
    }
  }

  const sessionPrefsPath = resolvedDbPath ? path.join(path.dirname(resolvedDbPath), "session-prefs.json") : "";
  // Map<sessionId, { pinnedAt: number, scope: "global" | "project" }>
  const pinnedSessions = new Map();
  const archivedSessions = new Map();
  let runningSendModePref = normalizeRunningSendMode(config?.state?.runningSendMode || "steer");
  let agentIdleStopMinutesPref = normalizeAgentIdleStopMinutesPref(config?.state?.agentIdleStopMinutes ?? 0);

  function normalizeAgentIdleStopMinutesPref(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(1440, Math.round(n));
  }

  function normalizePinScope(rawScope, { defaultScope = "" } = {}) {
    const clean = String(rawScope ?? "").trim().toLowerCase();
    if (clean === "project") return "project";
    if (clean === "global") return "global";
    if (clean === "none" || clean === "off" || clean === "unpin" || clean === "false") return "";
    return defaultScope;
  }

  if (sessionPrefsPath && existsSync(sessionPrefsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(sessionPrefsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawPinnedScopes =
          parsed.pinnedScopes && typeof parsed.pinnedScopes === "object" && !Array.isArray(parsed.pinnedScopes)
            ? parsed.pinnedScopes
            : {};
        if (parsed.pinned && typeof parsed.pinned === "object") {
          for (const [k, v] of Object.entries(parsed.pinned)) {
            if (!k) continue;
            let ts = 0;
            let scope = "";
            if (v && typeof v === "object") {
              ts = Number(v.pinnedAt ?? v.ts ?? 0) || 0;
              scope = normalizePinScope(v.scope ?? v.pinScope, { defaultScope: "" });
            } else {
              ts = Number(v) || 0;
            }
            if (!scope) {
              scope = normalizePinScope(rawPinnedScopes[k], { defaultScope: "global" });
            }
            if (ts > 0) pinnedSessions.set(k, { pinnedAt: ts, scope });
          }
        }
        if (parsed.archived && typeof parsed.archived === "object") {
          for (const [k, v] of Object.entries(parsed.archived)) {
            const ts = Number(v) || 0;
            if (k && ts > 0) archivedSessions.set(k, ts);
          }
        }
        if (typeof parsed.runningSendMode === "string" && parsed.runningSendMode.trim()) {
          runningSendModePref = normalizeRunningSendMode(parsed.runningSendMode);
          if (config?.state) config.state.runningSendMode = runningSendModePref;
        }
        if (parsed.agentIdleStopMinutes !== undefined && parsed.agentIdleStopMinutes !== null) {
          agentIdleStopMinutesPref = normalizeAgentIdleStopMinutesPref(parsed.agentIdleStopMinutes);
          if (config?.state) config.state.agentIdleStopMinutes = agentIdleStopMinutesPref;
        }
      }
    } catch {
      // ignore corrupted session prefs file
    }
  }

  function persistCustomTitles() {
    if (!customTitlesPath) return;
    try {
      mkdirSync(path.dirname(customTitlesPath), { recursive: true });
      const obj = Object.fromEntries(customTitles.entries());
      writeFileSync(customTitlesPath, JSON.stringify(obj, null, 2), "utf8");
    } catch {
      // non-fatal persistence error
    }
  }

  function persistSessionPrefs() {
    if (!sessionPrefsPath) return;
    try {
      mkdirSync(path.dirname(sessionPrefsPath), { recursive: true });
      const pinnedTimestamps = {};
      const pinnedScopesObj = {};
      for (const [k, entry] of pinnedSessions.entries()) {
        if (!k || !entry || !(entry.pinnedAt > 0)) continue;
        pinnedTimestamps[k] = entry.pinnedAt;
        pinnedScopesObj[k] = entry.scope === "project" ? "project" : "global";
      }
      const obj = {
        pinned: pinnedTimestamps,
        pinnedScopes: pinnedScopesObj,
        archived: Object.fromEntries(archivedSessions.entries()),
        runningSendMode: runningSendModePref,
        agentIdleStopMinutes: agentIdleStopMinutesPref,
      };
      writeFileSync(sessionPrefsPath, JSON.stringify(obj, null, 2), "utf8");
    } catch {
      // non-fatal persistence error
    }
  }

  function getRunningSendMode() {
    return normalizeRunningSendMode(runningSendModePref || config?.state?.runningSendMode || "steer");
  }

  function getAgentIdleStopMinutes() {
    return normalizeAgentIdleStopMinutesPref(agentIdleStopMinutesPref ?? config?.state?.agentIdleStopMinutes ?? 0);
  }

  function setRunningSendMode(mode) {
    const clean = String(mode || "").trim().toLowerCase();
    if (clean !== "steer" && clean !== "queue") {
      throw new Error("不支持的运行中发送模式");
    }
    runningSendModePref = clean;
    if (config?.state) {
      config.state.runningSendMode = clean;
    }
    persistSessionPrefs();
    events.emit("change", {
      type: "ui_preferences_updated",
      runningSendMode: clean,
      agentIdleStopMinutes: getAgentIdleStopMinutes(),
      time: new Date().toISOString(),
    });
    return { ok: true, runningSendMode: clean };
  }

  function setAgentIdleStopMinutes(minutes) {
    const clean = normalizeAgentIdleStopMinutesPref(minutes);
    agentIdleStopMinutesPref = clean;
    if (config?.state) {
      config.state.agentIdleStopMinutes = clean;
    }
    agentHub?.setIdleAutoStopMinutes?.(clean);
    persistSessionPrefs();
    events.emit("change", {
      type: "ui_preferences_updated",
      runningSendMode: getRunningSendMode(),
      agentIdleStopMinutes: clean,
      time: new Date().toISOString(),
    });
    return { ok: true, runningSendMode: getRunningSendMode(), agentIdleStopMinutes: clean };
  }

  function applyCustomTitle(session) {
    if (!session || !session.id) return session;
    const custom = customTitles.get(session.id);
    const pinnedEntry = pinnedSessions.get(session.id) || null;
    const pinnedAt = pinnedEntry?.pinnedAt || 0;
    const pinScope = pinnedAt > 0 ? (pinnedEntry.scope === "project" ? "project" : "global") : "";
    const archivedAt = archivedSessions.get(session.id) || 0;
    if (!custom && !pinnedAt && !archivedAt) return session;
    const next = { ...session };
    if (custom) {
      next.originalTitle = session.originalTitle || session.title || "";
      next.title = custom;
      next.hasCustomTitle = true;
    }
    if (pinnedAt > 0) {
      next.pinned = true;
      next.pinnedAt = pinnedAt;
      next.pinScope = pinScope;
    }
    if (archivedAt > 0) {
      next.archived = true;
      next.archivedAt = archivedAt;
    }
    return next;
  }

  function renameSession(id, rawTitle) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const cleanTitle = String(rawTitle ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
    if (cleanTitle) {
      customTitles.set(cleanId, cleanTitle);
    } else {
      customTitles.delete(cleanId);
    }
    persistCustomTitles();
    const snap = snapshotStore.getSnapshot();
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    const originalTitle = existing?.originalTitle || existing?.title || "";
    const effectiveTitle = cleanTitle || originalTitle;
    events.emit("change", { kind: "session-renamed", id: cleanId, title: effectiveTitle });
    return {
      ok: true,
      id: cleanId,
      title: effectiveTitle,
      originalTitle,
      hasCustomTitle: Boolean(cleanTitle),
      cleared: !cleanTitle,
    };
  }

  function setSessionPinned(id, rawPinned, rawScope = "") {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    let nextPinned = false;
    let nextScope = "";
    if (rawPinned && typeof rawPinned === "object") {
      const scopeHint = normalizePinScope(rawPinned.scope ?? rawPinned.pinScope ?? rawScope, { defaultScope: "" });
      const hasPinnedBool = Object.prototype.hasOwnProperty.call(rawPinned, "pinned");
      nextPinned = hasPinnedBool ? Boolean(rawPinned.pinned) : Boolean(scopeHint);
      if (nextPinned) nextScope = scopeHint || "global";
    } else if (typeof rawPinned === "string") {
      const normalized = normalizePinScope(rawPinned, { defaultScope: "" });
      if (normalized) {
        nextPinned = true;
        nextScope = normalized;
      } else {
        const lower = rawPinned.trim().toLowerCase();
        nextPinned = lower === "true" || lower === "1";
        if (nextPinned) nextScope = normalizePinScope(rawScope, { defaultScope: "global" }) || "global";
      }
    } else {
      nextPinned = Boolean(rawPinned);
      if (nextPinned) {
        const parsedScope = normalizePinScope(rawScope, { defaultScope: "" });
        if (rawScope && !parsedScope) {
          // Explicit "none"/"off" passed as scope overrides to unpin
          nextPinned = false;
          nextScope = "";
        } else {
          nextScope = parsedScope || "global";
        }
      }
    }

    if (nextPinned) {
      const nowTs = Date.now();
      pinnedSessions.set(cleanId, { pinnedAt: nowTs, scope: nextScope });
      archivedSessions.delete(cleanId);
    } else {
      pinnedSessions.delete(cleanId);
      nextScope = "";
    }
    const savedEntry = pinnedSessions.get(cleanId) || null;
    const pinnedAt = savedEntry?.pinnedAt || 0;
    const pinScope = savedEntry ? (savedEntry.scope === "project" ? "project" : "global") : "";
    persistSessionPrefs();
    events.emit("change", {
      kind: "session-pinned",
      id: cleanId,
      pinned: nextPinned,
      pinScope,
      pinnedAt,
    });
    return {
      ok: true,
      id: cleanId,
      pinned: nextPinned,
      pinScope,
      pinnedAt,
      archived: archivedSessions.has(cleanId),
    };
  }

  function setSessionArchived(id, rawArchived) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const nextArchived = Boolean(rawArchived);
    if (nextArchived) {
      archivedSessions.set(cleanId, Date.now());
      pinnedSessions.delete(cleanId);
    } else {
      archivedSessions.delete(cleanId);
    }
    const savedPin = pinnedSessions.get(cleanId) || null;
    persistSessionPrefs();
    events.emit("change", { kind: "session-archived", id: cleanId, archived: nextArchived });
    return {
      ok: true,
      id: cleanId,
      archived: nextArchived,
      archivedAt: archivedSessions.get(cleanId) || 0,
      pinned: Boolean(savedPin),
      pinScope: savedPin ? (savedPin.scope === "project" ? "project" : "global") : "",
    };
  }

  // Map<sessionFullId, Array<{ id, prompt, model, effort, mode, createdAt }>>
  const followUpQueues = new Map();
  // Map<engine, string> persisted in-memory permission mode overrides selected by the user
  const enginePermissionModes = new Map();
  // Map<sessionId, { fetchedAt, waiting, running, idle, trajectoryId, stepIndex, pendingPermission, pendingQuestion, sig }>
  const antigravityLiveCache = new Map();
  const antigravityLiveInflight = new Map();
  const ANTIGRAVITY_LIVE_TTL_MS = 1500;
  const ANTIGRAVITY_LIVE_OVERLAY_MAX_AGE_MS = 30_000;
  let antigravityAllLiveCache = null; // { fetchedAt, bySessionId: Map<sid, entry> }
  let antigravityAllLiveInflight = null;
  let antigravityLiveSeq = 0;
  const ANTIGRAVITY_ALL_LIVE_TTL_MS = 2000;
  const ANTIGRAVITY_ALL_LIVE_MAX_AGE_MS = 25_000;

  function extractAntigravitySid(idOrSid) {
    const clean = String(idOrSid || "").trim();
    if (!clean) return "";
    if (clean.startsWith("antigravity:")) return clean.slice("antigravity:".length).trim();
    return clean;
  }

  // Avoid two synchronous filesystem probes per historical row on every pulse.
  const cliStorage = new Map();
  function hasCliTranscript(sid) {
    const now = Date.now();
    const hit = cliStorage.get(sid);
    if (hit && now < hit.until) return hit.found;
    const found = Boolean(findAntigravityTranscriptLocation(sid, { brainDir: resolveAntigravityCliBrainDir(homeDir) }));
    if (cliStorage.size >= 4096) cliStorage.clear();
    cliStorage.set(sid, { found, until: now + 5000 });
    return found;
  }

  function isAcpBackedAntigravity(sessionOrSid) {
    if (!sessionOrSid) return false;
    if (typeof sessionOrSid === "object") {
      if (sessionOrSid.antigravityStorage === "cli") return true;
      if (sessionOrSid.transport === "acp") return true;
      if (sessionOrSid.activeTaskId && agentHub?.acpManager?.hasTask?.(sessionOrSid.activeTaskId)) return true;
      if (sessionOrSid.sessionId && agentHub?.acpManager?.hasSession?.(sessionOrSid.sessionId)) return true;
      const objSid = extractAntigravitySid(sessionOrSid.sessionId || sessionOrSid.id);
      if (objSid && hasCliTranscript(objSid)) {
        return true;
      }
      return false;
    }
    const sid = extractAntigravitySid(sessionOrSid);
    if (!sid) return false;
    if (agentHub?.acpManager?.hasSession?.(sid)) return true;
    return Boolean(findAntigravityTranscriptLocation(sid, { brainDir: resolveAntigravityCliBrainDir(homeDir) }));
  }

  function isDesktopOnlyAntigravityForAcp(session) {
    if (!session || session.engine !== "antigravity" || !session.sessionId) return false;
    const sid = String(session.sessionId).trim();
    if (!sid) return false;
    if (agentHub?.acpManager?.hasSession?.(sid)) return false;
    if (session.antigravityStorage === "cli") return false;
    if (findAntigravityTranscriptLocation(sid, { brainDir: resolveAntigravityCliBrainDir(homeDir) })) {
      return false;
    }
    if (session.antigravityStorage === "desktop") return true;
    if (session.sourcePath && detectAntigravityStorageFromPath(session.sourcePath) === "desktop") {
      return true;
    }
    return Boolean(findAntigravityTranscriptLocation(sid, { brainDir: resolveAntigravityBrainDir(homeDir) }));
  }

  function isAntigravityDesktopForkChain(chain, snap = null) {
    const firstLink = Array.isArray(chain?.links) ? chain.links[0] : null;
    if (!firstLink) return false;
    if (String(firstLink.prevEngine || "").toLowerCase() !== "antigravity") return false;
    if (String(firstLink.nextEngine || "").toLowerCase() !== "antigravity") return false;
    const prevKey = normalizeSessionLookupId(firstLink.prevSessionKey || "");
    if (!prevKey) return false;
    const prevSess =
      snap?.byKey?.get(prevKey) ||
      uiDb?.getSession?.(prevKey) || {
        engine: "antigravity",
        sessionId: firstLink.prevSessionId || prevKey.slice("antigravity:".length),
      };
    return isDesktopOnlyAntigravityForAcp(prevSess);
  }

  function buildAntigravityLiveEntry(res, fetchedAt = Date.now()) {
    const waiting = Boolean(res?.waiting);
    const running = !waiting && Boolean(res?.running);
    const idle = !waiting && !running && (Boolean(res?.idle) || /IDLE|COMPLETED|DONE/i.test(String(res?.runStatus || "")));
    const permId = res?.pendingPermission?.requestId || "";
    const qId = res?.pendingQuestion?.requestId || res?.pendingQuestion?.stepId || "";
    const sig = `${waiting ? 1 : 0}:${running ? 1 : 0}:${idle ? 1 : 0}:${permId}:${qId}`;
    return {
      fetchedAt,
      seq: ++antigravityLiveSeq,
      waiting,
      running,
      idle,
      runStatus: String(res?.runStatus || ""),
      trajectoryId: String(res?.trajectoryId || ""),
      stepIndex: Number.isInteger(res?.stepIndex) ? res.stepIndex : -1,
      pendingPermission: res?.pendingPermission || null,
      pendingQuestion: res?.pendingQuestion || null,
      sig,
    };
  }

  function clearAntigravityLiveCaches(idOrSid) {
    const cleanSid = extractAntigravitySid(idOrSid);
    if (!cleanSid) return;
    antigravityLiveCache.delete(cleanSid);
    antigravityAllLiveCache?.bySessionId?.delete?.(cleanSid);
  }

  function markAntigravityLiveIdle(idOrSid) {
    const cleanSid = extractAntigravitySid(idOrSid);
    if (!cleanSid) return;
    antigravityAllLiveCache?.bySessionId?.delete?.(cleanSid);
    antigravityLiveCache.set(
      cleanSid,
      buildAntigravityLiveEntry(
        {
          sessionId: cleanSid,
          runStatus: "CASCADE_RUN_STATUS_IDLE",
          running: false,
          waiting: false,
          idle: true,
          stepIndex: -1,
          pendingPermission: null,
          pendingQuestion: null,
        },
        Date.now()
      )
    );
    snapshotStore.applyLiveOverlayNow?.();
    const refreshTimer = setTimeout(() => {
      void refreshAntigravityInteraction(cleanSid, { force: true });
    }, 450);
    refreshTimer.unref?.();
  }

  function resolveAntigravityLiveRecord(sid) {
    const now = Date.now();
    const direct = antigravityLiveCache.get(sid);
    const directValid = direct && now - direct.fetchedAt <= ANTIGRAVITY_LIVE_OVERLAY_MAX_AGE_MS ? direct : null;
    const batchEntry =
      antigravityAllLiveCache && now - antigravityAllLiveCache.fetchedAt <= ANTIGRAVITY_ALL_LIVE_MAX_AGE_MS
        ? antigravityAllLiveCache.bySessionId.get(sid) || null
        : null;
    if (directValid && batchEntry) {
      if (directValid.fetchedAt !== batchEntry.fetchedAt) {
        return directValid.fetchedAt > batchEntry.fetchedAt ? directValid : batchEntry;
      }
      return (directValid.seq || 0) >= (batchEntry.seq || 0) ? directValid : batchEntry;
    }
    return directValid || batchEntry || null;
  }

  function applyAntigravityLiveOverlay(session) {
    if (!session || !session.sessionId) return session;
    if (session.engine === "codex") {
      const codexProvider = agentHub?.providers?.get?.("codex");
      const liveMap = typeof codexProvider?.getLiveStatuses === "function" ? codexProvider.getLiveStatuses() : null;
      const liveCodex = liveMap?.get?.(session.sessionId);
      if (!liveCodex) return session;
      if (liveCodex.waiting) {
        return {
          ...session,
          status: "waiting",
          canStop: true,
          _liveAuthoritative: true,
          pendingPermission: liveCodex.pendingPermission ?? (liveCodex.pendingQuestion ? null : session.pendingPermission ?? null),
          pendingQuestion: liveCodex.pendingQuestion ?? session.pendingQuestion ?? null,
        };
      }
      if (liveCodex.running) {
        return {
          ...session,
          status: "running",
          canStop: true,
          _liveAuthoritative: true,
          pendingPermission: null,
          pendingQuestion: null,
        };
      }
      return session;
    }
    if (session.engine !== "antigravity") return session;
    const live = resolveAntigravityLiveRecord(session.sessionId);
    if (!live || isAcpBackedAntigravity(session)) return session;
    const baseVersion = session.version ? `${session.version}|ag:${live.sig}` : undefined;
    if (live.waiting) {
      return {
        ...session,
        status: "waiting",
        canStop: true,
        _liveAuthoritative: true,
        pendingPermission: live.pendingPermission || (live.pendingQuestion ? null : session.pendingPermission || null),
        pendingQuestion: live.pendingQuestion || session.pendingQuestion || null,
        ...(baseVersion ? { version: baseVersion } : {}),
      };
    }
    const clearedPerm = session.pendingPermission?.engine === "antigravity" ? null : session.pendingPermission ?? null;
    const clearedQuestion = session.pendingQuestion?.engine === "antigravity" ? null : session.pendingQuestion ?? null;
    if (live.running) {
      return {
        ...session,
        status: "running",
        canStop: true,
        _liveAuthoritative: true,
        pendingPermission: null,
        pendingQuestion: null,
        ...(baseVersion ? { version: baseVersion } : {}),
      };
    }
    if (live.idle && (session.status === "running" || session.status === "waiting")) {
      const sessionFreshMs = Number(session.sourceMtimeMs || session.mtimeMs || 0);
      if (live.fetchedAt >= sessionFreshMs - 1500) {
        return {
          ...session,
          status: "ready",
          canStop: false,
          _liveAuthoritative: true,
          pendingPermission: null,
          pendingQuestion: null,
          ...(baseVersion ? { version: baseVersion } : {}),
        };
      }
    }
    return {
      ...session,
      pendingPermission: session.status === "waiting" ? clearedPerm : null,
      pendingQuestion: session.status === "waiting" ? clearedQuestion : null,
      ...(baseVersion ? { version: baseVersion } : {}),
    };
  }

  function applyLiveStatusesToMap(byKey) {
    if (!byKey || typeof byKey.entries !== "function") return [];
    const touched = [];
    for (const [id, session] of byKey.entries()) {
      if (!session || (session.engine !== "antigravity" && session.engine !== "codex")) continue;
      const next = applyAntigravityLiveOverlay(session);
      if (next === session) continue;
      const changed =
        next.status !== session.status ||
        Boolean(next.canStop) !== Boolean(session.canStop) ||
        Boolean(next.pendingQuestion) !== Boolean(session.pendingQuestion) ||
        Boolean(next.pendingPermission) !== Boolean(session.pendingPermission) ||
        String(next.pendingQuestion?.requestId || next.pendingQuestion?.stepId || "") !==
          String(session.pendingQuestion?.requestId || session.pendingQuestion?.stepId || "") ||
        String(next.pendingPermission?.requestId || "") !== String(session.pendingPermission?.requestId || "");
      if (changed) {
        byKey.set(id, next);
        touched.push(next);
      }
    }
    return touched;
  }

  async function refreshAntigravityAllLiveStatuses({ force = false } = {}) {
    if (closed) return null;
    const provider = agentHub?.providers?.get?.("antigravity");
    if (!provider || typeof provider.getAllLiveStatuses !== "function") return null;
    const now = Date.now();
    if (!force && antigravityAllLiveCache && now - antigravityAllLiveCache.fetchedAt < ANTIGRAVITY_ALL_LIVE_TTL_MS) {
      return antigravityAllLiveCache;
    }
    if (antigravityAllLiveInflight) {
      return antigravityAllLiveInflight;
    }
    const promise = Promise.resolve()
      .then(() => provider.getAllLiveStatuses({ maxDetailProbes: 12 }))
      .then((res) => {
        if (!res || !(res.bySessionId instanceof Map)) return antigravityAllLiveCache;
        const fetchedAt = Number(res.fetchedAt) || Date.now();
        const prevMap = antigravityAllLiveCache?.bySessionId || null;
        const nextMap = new Map();
        let anyChanged = false;
        for (const [sid, raw] of res.bySessionId.entries()) {
          const entry = buildAntigravityLiveEntry(raw, fetchedAt);
          nextMap.set(sid, entry);
          const prev = prevMap?.get(sid);
          if (!prev || prev.sig !== entry.sig) anyChanged = true;
        }
        if (prevMap && prevMap.size !== nextMap.size) anyChanged = true;
        antigravityAllLiveCache = { fetchedAt, bySessionId: nextMap };
        const patched = snapshotStore.applyLiveOverlayNow?.() || false;
        if (anyChanged || patched) {
          events.emit("change", { type: "session_live_interaction", source: "antigravity_batch", time: new Date().toISOString() });
        }
        return antigravityAllLiveCache;
      })
      .catch(() => antigravityAllLiveCache)
      .finally(() => {
        antigravityAllLiveInflight = null;
      });
    antigravityAllLiveInflight = promise;
    return promise;
  }

  async function ensureFreshLiveStatuses({ maxWaitMs = 150, force = false } = {}) {
    if (closed) return;
    const now = Date.now();
    const isFresh =
      !force && antigravityAllLiveCache && now - antigravityAllLiveCache.fetchedAt < ANTIGRAVITY_ALL_LIVE_TTL_MS;
    if (isFresh) return;
    const p = refreshAntigravityAllLiveStatuses({ force });
    if (!p || maxWaitMs <= 0) return;
    await Promise.race([
      p.catch(() => null),
      new Promise((resolve) => {
        const t = setTimeout(resolve, maxWaitMs);
        t.unref?.();
      }),
    ]);
  }

  async function refreshAntigravityInteraction(idOrSid, { force = false } = {}) {
    if (closed) return null;
    const raw = String(idOrSid || "").trim();
    if (!raw || (raw.includes(":") && !raw.startsWith("antigravity:"))) return null;
    const sid = extractAntigravitySid(raw);
    if (!sid || isAcpBackedAntigravity(sid)) return null;
    const provider = agentHub?.providers?.get?.("antigravity");
    if (!provider || typeof provider.getLiveInteraction !== "function") return null;

    const existing = antigravityLiveCache.get(sid);
    if (!force && existing && Date.now() - existing.fetchedAt < ANTIGRAVITY_LIVE_TTL_MS) {
      return existing;
    }
    if (antigravityLiveInflight.has(sid)) {
      return antigravityLiveInflight.get(sid);
    }

    const promise = Promise.resolve()
      .then(() => provider.getLiveInteraction(sid))
      .then((res) => {
        const next = buildAntigravityLiveEntry(res, Date.now());
        const prevSig = existing?.sig || "";
        antigravityLiveCache.set(sid, next);
        if (antigravityLiveCache.size > 64) {
          const oldestKey = antigravityLiveCache.keys().next().value;
          if (oldestKey) antigravityLiveCache.delete(oldestKey);
        }
        snapshotStore.applyLiveOverlayNow?.();
        if (prevSig !== next.sig) {
          emitChange({ type: "session_live_interaction", sessionId: `antigravity:${sid}` });
        }
        return next;
      })
      .catch(() => existing || null)
      .finally(() => {
        antigravityLiveInflight.delete(sid);
      });

    antigravityLiveInflight.set(sid, promise);
    return promise;
  }

  function shouldAwaitAntigravityInteraction(idOrSid) {
    const raw = String(idOrSid || "").trim();
    if (!raw || (raw.includes(":") && !raw.startsWith("antigravity:"))) return false;
    const sid = extractAntigravitySid(raw);
    if (!sid || isAcpBackedAntigravity(sid)) return false;
    const existingLive = antigravityLiveCache.get(sid);
    if (existingLive && Date.now() - existingLive.fetchedAt < ANTIGRAVITY_LIVE_TTL_MS) {
      return false;
    }
    const snap = snapshotStore.getCachedSnapshot?.();
    const meta = snap?.byKey?.get?.(`antigravity:${sid}`) || uiDb?.getSession?.(`antigravity:${sid}`) || null;
    if (!meta) return true;
    if (meta.status === "running" || meta.status === "waiting" || meta.pendingPermission || meta.pendingQuestion) {
      return true;
    }
    const mtimeMs = Number(meta.sourceMtimeMs || meta.mtimeMs || 0);
    return mtimeMs > 0 && Date.now() - mtimeMs < 120_000;
  }

  const discoveredCollabHints = new Map();
  let draining = false;
  let closed = false;
  let ownsQuotaService = false;
  const taskReconcileCooldown = new Map();
  const taskReconcileInflight = new Set();

  function scheduleTaskInspectReconcile(task, { reason = "", markDone = false, markCancelled = false, markFailed = false, markUnverified = false, summary = "" } = {}) {
    if (closed || !task?.taskId) return;
    if (markUnverified) {
      return markTaskResultUnverified(agentHub.store, task, reason);
    }
    if (markDone || markCancelled || markFailed) {
      const patch = markDone
        ? {
            status: "completed",
            pid: null,
            statusMessage: reason || "Completed from session log",
            result: { summary: summary || "Completed", sessionId: task.sessionId || "" },
          }
        : markFailed
        ? {
            status: "failed",
            pid: null,
            statusMessage: reason || "Background process exited",
            error: { code: -32000, message: reason || "Background process exited." },
          }
        : {
            status: "cancelled",
            pid: null,
            statusMessage: reason || "Superseded by newer session task",
          };
      try {
        agentHub.store.updateTask(task.taskId, patch);
      } catch {}
      return;
    }

    if (typeof agentHub._refreshTask !== "function") return;
    const now = Date.now();
    const lastAt = taskReconcileCooldown.get(task.taskId) || 0;
    if (taskReconcileInflight.has(task.taskId) || now - lastAt < 12_000 || taskReconcileInflight.size >= 3) {
      return;
    }
    taskReconcileCooldown.set(task.taskId, now);
    taskReconcileInflight.add(task.taskId);
    const tmr = setTimeout(() => {
      if (closed) {
        taskReconcileInflight.delete(task.taskId);
        return;
      }
      void Promise.resolve(agentHub._refreshTask(task.taskId))
        .catch(() => {})
        .finally(() => {
          taskReconcileInflight.delete(task.taskId);
        });
    }, 0);
    tmr.unref?.();
  }

  const snapshotStore = createSnapshotStore({
    config,
    agentHub,
    homeDir,
    uiDb,
    followUpQueues,
    discoveredCollabHints,
    events,
    scheduleTaskInspectReconcile,
    applyLiveStatusOverlay: applyLiveStatusesToMap,
    isClosed: () => closed,
  });

  const detailLoader = createDetailLoader({
    agentHub,
    homeDir,
    uiDb,
    stepDetailStore,
    followUpQueues,
    discoveredCollabHints,
    snapshotStore,
    scheduleTaskInspectReconcile,
    events,
  });

  const turnIndexer = createTurnIndexer({
    uiDb,
    homeDir,
    env,
    isClosed: () => closed,
    enabled: enableTurnIndexer,
  });

  const emitChange = (payload = { type: "sessions_updated" }) => {
    snapshotStore.invalidateSnapshot({
      includeProjects: payload?.type === "projects_updated" || payload?.type === "session_created",
      refreshProbes:
        payload?.type === "engine_launched" ||
        payload?.type === "engine_stopped" ||
        payload?.type === "engine_status_changed",
    });
    turnIndexer.schedule();
    events.emit("change", { ...payload, time: new Date().toISOString() });
  };

  const onHubChange = (ev) => {
    emitChange(ev || { type: "sessions_updated" });
  };
  agentHub?.events?.on?.("change", onHubChange);
  agentHub?.setIdleAutoStopMinutes?.(agentIdleStopMinutesPref);
  agentHub?.setEngineActivityResolver?.((eng) => {
    const clean = String(eng || "").trim().toLowerCase();
    if (!clean) return 0;
    try {
      const snap = snapshotStore.getSnapshot();
      let maxMs = 0;
      for (const s of snap.sortedList || []) {
        if (String(s?.engine || "").toLowerCase() === clean) {
          const ts = Number(s.mtimeMs || 0) || (s.updatedAt ? Date.parse(s.updatedAt) : 0);
          if (ts > maxMs) maxMs = ts;
        }
      }
      return maxMs;
    } catch {
      return 0;
    }
  });

  function collectAll({
    engineFilter = "",
    engineFilters = null,
    runningOnly = false,
    statusFilter = "",
    projectFilter = "",
    projectFilters = null,
    q = "",
    view = "legacy",
    offset = 0,
    limit = 0,
    perProject = 5,
    recentDays = 7,
    ungroupedLimit = 20,
    detailId = "",
    force = false,
    includeEngineCatalog = false,
  } = {}) {
    const snap = snapshotStore.getSnapshot({ force });
    snapshotStore.applyLiveOverlayNow?.();
    void refreshAntigravityAllLiveStatuses({ force: false });
    const projectsRaw = snapshotStore.getCachedProjects(snap.sortedList, { force });
    turnIndexer.schedule();

    let pinsMigrated = false;
    for (const [key, entry] of pinnedSessions) {
      const chain = sessionChains.getChainForSession(key);
      const isForkHead =
        isAntigravityDesktopForkChain(chain, snap) &&
        normalizeSessionLookupId(key) === normalizeSessionLookupId(chain.headSessionKey);
      const tail = chain?.tailSessionKey;
      if (tail && tail !== key && !isForkHead && snap.byKey.has(tail) && !["running", "waiting"].includes(snap.byKey.get(key)?.status)) {
        if (!pinnedSessions.has(tail)) pinnedSessions.set(tail, entry);
        pinnedSessions.delete(key);
        pinsMigrated = true;
      }
    }
    if (pinsMigrated) persistSessionPrefs();
    const activePinnedMap = pinnedSessions.size > 0 ? pinnedSessions : null;
    const useDbIndex = Boolean(uiDb && uiDb.countSessions() > 0);
    let visibleIndex = useDbIndex || q ? snap.sortedList : snap.sortedList.filter((session) => {
      const chain = sessionChains.getChainForSession(session.id);
      const isForkHead =
        isAntigravityDesktopForkChain(chain, snap) &&
        normalizeSessionLookupId(session.id) === normalizeSessionLookupId(chain.headSessionKey);
      return !chain || isForkHead || chain.tailSessionKey === session.id || !snap.byKey.has(chain.tailSessionKey) || session.status === "running" || session.status === "waiting";
    });
    const runPagedQuery = () =>
      useDbIndex
        ? uiDb.querySessions(projectsRaw, {
            engineFilter,
            engineFilters,
            runningOnly,
            statusFilter,
            projectFilter,
            projectFilters,
            q,
            view,
            offset,
            limit,
            perProject,
            recentDays,
            ungroupedLimit,
            pinnedSessions: activePinnedMap,
          })
        : paginateSessionsIndex(visibleIndex, projectsRaw, {
            engineFilter,
            engineFilters,
            runningOnly,
            statusFilter,
            projectFilter,
            projectFilters,
            q,
            view,
            offset,
            limit,
            perProject,
            recentDays,
            ungroupedLimit,
            pinnedSessions: activePinnedMap,
          });
    let paged = runPagedQuery();

    const staleRawRows = [];
    for (const s of paged.sessions || []) {
      if (!s?.id) continue;
      const live = snap.byKey.get(s.id);
      const overlaidRaw = applyAntigravityLiveOverlay(live || s);
      if (overlaidRaw && overlaidRaw.status && overlaidRaw.status !== s.status) {
        if (live && overlaidRaw !== live) {
          snap.byKey.set(s.id, overlaidRaw);
        }
        staleRawRows.push(overlaidRaw);
      }
    }
    if (staleRawRows.length > 0) {
      const patchedById = new Map(staleRawRows.map((r) => [r.id, r]));
      if (Array.isArray(snap.sortedList)) {
        snap.sortedList = snap.sortedList.map((row) => patchedById.get(row.id) || row);
      }
      if (useDbIndex) {
        try {
          uiDb.upsertSessions(annotateSessionsWithProjects(staleRawRows, projectsRaw), {
            pruneIds: false,
            bypassCache: true,
          });
          paged = runPagedQuery();
        } catch {}
      } else {
        visibleIndex = visibleIndex.map((row) => patchedById.get(row.id) || row);
        paged = runPagedQuery();
      }
    }

    const sessions = paged.sessions.map((s) => {
      const live = snap.byKey.get(s.id);
      const item = live
        ? {
            ...s,
            status: live.status || s.status,
            queuedCount: (followUpQueues.get(s.id) || []).length,
            canReply: live.canReply,
            canStop: live.canStop,
            ...(typeof live.steerSupported === "boolean" ? { steerSupported: live.steerSupported } : {}),
            ...(typeof live.foregroundPush === "boolean" ? { foregroundPush: live.foregroundPush } : {}),
            ...(typeof live.queueSupported === "boolean" ? { queueSupported: live.queueSupported } : {}),
            ...(live.transport ? { transport: live.transport } : {}),
            ...(live.stopMode ? { stopMode: live.stopMode } : {}),
            ...(typeof live.remoteStopSupported === "boolean"
              ? { remoteStopSupported: live.remoteStopSupported }
              : {}),
            activeTaskId: live.activeTaskId || s.activeTaskId,
            pendingPermission: (live.status || s.status) === "waiting" ? live.pendingPermission ?? s.pendingPermission ?? null : null,
            pendingQuestion: (live.status || s.status) === "waiting" ? live.pendingQuestion ?? s.pendingQuestion ?? null : null,
          }
        : {
            ...s,
            queuedCount: (followUpQueues.get(s.id) || []).length,
          };
      if (item.engine === "dsh" && item._dshMeta && !item._dshMeta.hydrated) {
        hydrateDshEntryIfNeeded(item);
      }
      if (detailId && item.id === detailId) {
        const loaded = detailLoader.loadSingleSessionDetail(detailId, snap);
        if (loaded.session) return applyCustomTitle(applyAntigravityLiveOverlay(loaded.session));
      }
      return applyCustomTitle(applyAntigravityLiveOverlay(stripInternalSession(item)));
    });

    const groupCountByKey = new Map();
    for (const g of paged.stats?.projectGroups || []) {
      if (g.key && !g.isUngrouped) groupCountByKey.set(g.key, g.totalCount);
    }
    const projects = projectsRaw.map((p) => {
      const k = normalizeProjectPathKey(p.path);
      const exact = groupCountByKey.get(k);
      return exact !== undefined ? { ...p, sessionCount: exact } : p;
    });

    const stats = snap.truncatedEngines?.length
      ? { ...(paged.stats || {}), truncatedEngines: snap.truncatedEngines }
      : paged.stats;
    return {
      projects,
      sessions,
      engines: formatEngineViews(snap.probes, { includeCatalog: Boolean(includeEngineCatalog) }),
      stats,
      ...(snap.truncatedEngines?.length ? { truncatedEngines: snap.truncatedEngines } : {}),
      totalMatching: paged.totalMatching,
      offset: paged.offset,
      hasMore: paged.hasMore,
      nextOffset: paged.nextOffset,
    };
  }

  // Only expose entries from the local session index. Task history can outlive
  // a deleted thread, so it must never be a fallback for room membership.
  function listWorkroomSessions() {
    return snapshotStore.getSnapshot().sortedList
      .filter((s) => ["codex", "opencode"].includes(s.engine) && s.sessionId && s.cwd &&
        s.id === s.engine + ":" + s.sessionId && !s.archived && !archivedSessions.has(s.id) &&
        !s.isSubagent && !s.parentSessionId && !s.botId && s.status !== "deleted" &&
        !config.state.disabledSessionEngines?.includes(s.engine))
      .map((s) => ({ id: s.id, engine: s.engine, sessionId: s.sessionId, cwd: s.cwd, title: applyCustomTitle(s).title }));
  }

  function resolveSessionTarget(id) {
    const cleanId = normalizeSessionLookupId(id);
    if (!cleanId) return { session: null, engines: [] };
    const snap = snapshotStore.getSnapshot();
    let session = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    if (!session && agentHub?.store?.listTasks) {
      const recentTasks = agentHub.store.listTasks({ limit: 80 });
      const matched = recentTasks.find((t) => {
        if (!t) return false;
        const tKey = String(t.targetAgent || (t.engine && t.sessionId ? `${t.engine}:${t.sessionId}` : "")).trim();
        return tKey === cleanId || (t.engine && t.sessionId && `${t.engine}:${t.sessionId}` === cleanId);
      });
      if (matched) {
        const probeForEngine = snap.probeMap?.get?.(matched.engine);
        session = {
          id: cleanId,
          sessionId: String(matched.sessionId || matched.taskId || "").trim(),
          engine: String(matched.engine || "").trim(),
          cwd: String(matched.cwd || ""),
          transport: String(matched.transport || probeForEngine?.transport || ""),
          status: "ready",
          activeTaskId: "",
          acpSupported: Boolean(probeForEngine?.acpSupported || matched.transport === "acp"),
        };
      }
    }
    if (session) {
      session = { ...session };
      if (session.status !== "running" && session.status !== "waiting" && agentHub?.store?.listTasks) {
        const recentTasks = agentHub.store.listTasks({ limit: 40 });
        const liveTask = recentTasks.find((t) => {
          if (!t || (t.status !== "working" && t.status !== "waiting_user")) return false;
          const tKey = String(t.targetAgent || (t.engine && t.sessionId ? `${t.engine}:${t.sessionId}` : "")).trim();
          const sameSession =
            (session.sessionId && t.engine === session.engine && String(t.sessionId || "").trim() === String(session.sessionId).trim()) ||
            tKey === cleanId ||
            tKey === session.id;
          if (!sameSession) return false;
          if (t.pid && !isPidAlive(t.pid) && !agentHub.acpManager?.hasTask?.(t.taskId)) return false;
          return true;
        });
        if (liveTask) {
          session.status = liveTask.status === "waiting_user" ? "waiting" : "running";
          session.activeTaskId = liveTask.taskId || session.activeTaskId || "";
        }
      }
      attachReplyCapabilities([session], snap.probeMap, snap.registered);
      session = applyCustomTitle(stripInternalSession(session));
    }
    return { session, engines: formatEngineViews(snap.probes) };
  }

  const sessionSendLocks = new Map();

  async function withSessionSendLock(lockKey, fn) {
    const key = String(lockKey || "").trim();
    if (!key) return fn();
    const prev = sessionSendLocks.get(key) || Promise.resolve();
    let releaseCurrent;
    const current = new Promise((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = prev.catch(() => {}).then(() => current);
    sessionSendLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (sessionSendLocks.get(key) === tail) {
        sessionSendLocks.delete(key);
      }
    }
  }

  async function dispatchFollowUpNow(session, prompt, { model = "", effort = "", mode = "", clientMsgId = "", strictNativePermission = false, botContext = null } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入内容");
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }

    const cwd = session.cwd
      ? await config.resolveAllowedPath(session.cwd, { mustExist: true }).catch(() => config.state.allowedRoots[0] || config.state.cwd)
      : config.state.allowedRoots[0] || config.state.cwd;

    const cleanModel = String(model || "").trim();
    const cleanEffort = normalizeEffortToken(effort);
    const cleanMode = String(mode || "").trim();
    const cleanClientMsgId = String(clientMsgId || "").trim().slice(0, 128);

    if (session.registeredAgentId) {
      if (strictNativePermission) throw new Error("Native session permissions cannot be verified for a registered agent.");
      const res = await agentHub.dispatchTask({
        target: session.registeredAgentId,
        prompt: cleanPrompt,
        cwd,
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(cleanMode ? { mode: cleanMode } : {}),
        ...(botContext ? { botContext } : {}),
        from_agent: "web-ui",
      });
      const t = res?.task || {};
      const stopCap = resolveSessionStopCapability({
        engine: t.engine || session.engine,
        status: "running",
        transport: res?.transport || t.transport || session.transport || "",
        activeTask: t,
        probe: agentHub.providers.get(t.engine || session.engine)?.probe?.() || null,
        hasAlivePid: Boolean(t.pid && isPidAlive(t.pid)),
        isLiveAcp: Boolean(t.taskId && agentHub.acpManager?.hasTask?.(t.taskId)),
      });
      emitChange({
        type: "session_dispatched",
        sessionId: session.id,
        taskId: t.taskId,
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
      });
      return {
        ...res,
        ...(t.taskId ? { taskId: t.taskId } : {}),
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
        stopMode: stopCap.stopMode,
        remoteStopSupported: stopCap.remoteStopSupported,
        canStop: stopCap.canStop,
      };
    }

    const provider = agentHub.providers.get(session.engine);
    const probe = provider?.probe();
    const isAcpSession = Boolean(
      session.transport === "acp" ||
        probe?.transport === "acp" ||
        agentHub.acpManager?.hasSession?.(session.sessionId) ||
        (session.engine === "antigravity" && !probe?.running && !probe?.foregroundPush && probe?.acpSupported)
    );
    if (isAcpSession) {
      if (strictNativePermission) throw new Error("Native Codex permission enforcement requires its app-server transport.");
      const res = await agentHub.dispatchTask({
        target: `${session.engine}:${session.sessionId}`,
        engine: session.engine,
        prompt: cleanPrompt,
        cwd,
        profile: "acp",
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(cleanMode ? { mode: cleanMode } : {}),
        ...(botContext ? { botContext } : {}),
        from_agent: "web-ui",
      });
      const reboundSid =
        res?.sessionRebound && res?.task?.sessionId && res.task.sessionId !== session.sessionId
          ? `${session.engine}:${res.task.sessionId}`
          : "";
      emitChange({
        type: "session_dispatched",
        sessionId: reboundSid || session.id,
        taskId: res?.task?.taskId,
        transport: "acp",
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
      });
      return {
        ...res,
        ...(res?.task?.taskId ? { taskId: res.task.taskId } : {}),
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
        ...(reboundSid ? { nextSessionKey: reboundSid, sessionKey: reboundSid, sessionRebound: true } : {}),
        transport: "acp",
        stopMode: "hard",
        remoteStopSupported: true,
        canStop: true,
      };
    }
    if (!provider || !probe?.available || typeof provider.pushMessage !== "function") {
      throw new Error(probe?.nextStep || "当前工具不支持直接继续对话");
    }
    await agentHub._checkQuotaBeforeDispatch?.(session.engine, cleanModel || session.model || "");

    const initialStopCap = resolveSessionStopCapability({
      engine: session.engine,
      status: "running",
      transport: session.transport || probe?.transport || "",
      probe,
    });
    const initialBaselineMtimeMs = Number(session.sourceMtimeMs || session.mtimeMs || 0);
    const task = agentHub.store.createTask({
      engine: session.engine,
      targetAgent: formatShortAgentId(session.engine, session.sessionId),
      fromAgent: "web-ui",
      sessionId: session.sessionId,
      title: summarizeTitle(cleanPrompt, session.title),
      prompt: cleanPrompt,
      cwd,
      remoteStopSupported: initialStopCap.remoteStopSupported,
      dispatchedAtMs: Date.now(),
      ...(initialBaselineMtimeMs > 0 ? { baselineMtimeMs: initialBaselineMtimeMs } : {}),
    });

    let pushRes;
    try {
      pushRes = await agentHub.pushTask(provider, task, {
        targetId: session.sessionId,
        title: "远程工作台追问",
        message: cleanPrompt,
        cwd,
        model: cleanModel,
        effort: cleanEffort,
        mode: cleanMode,
        strictNativePermission,
        asUser: true,
        ...(botContext ? { botContext } : {}),
        config,
        taskId: task.taskId,
        store: agentHub.store,
      });
    } catch (err) {
      if (err && typeof err === "object") {
        err._recordedTaskId = task.taskId;
      }
      throw err;
    }
    const latestTask = agentHub.store.getTask?.(task.taskId) || task;
    const effectiveTransport = pushRes?.transport || latestTask.transport || session.transport || probe?.transport || "";
    const finalStopCap = resolveSessionStopCapability({
      engine: session.engine,
      status: "running",
      transport: effectiveTransport,
      activeTask: {
        ...latestTask,
        transport: effectiveTransport,
        ...(typeof pushRes?.remoteStopSupported === "boolean"
          ? { remoteStopSupported: pushRes.remoteStopSupported }
          : {}),
      },
      probe,
      hasAlivePid: Boolean((pushRes?.pid || latestTask.pid) && isPidAlive(pushRes?.pid || latestTask.pid)),
      isLiveAcp: Boolean(agentHub.acpManager?.hasTask?.(task.taskId)),
    });
    if (pushRes?.pid || latestTask.remoteStopSupported !== finalStopCap.remoteStopSupported) {
      agentHub.store.updateTask(task.taskId, {
        ...(pushRes?.pid ? { pid: pushRes.pid } : {}),
        remoteStopSupported: finalStopCap.remoteStopSupported,
      });
    }
    emitChange({
      type: "session_dispatched",
      sessionId: session.id,
      taskId: task.taskId,
      transport: effectiveTransport || undefined,
      foregroundVisible: pushRes?.foregroundVisible,
    });
    return {
      ok: true,
      queued: Boolean(pushRes?.queued),
      taskId: task.taskId,
      stopMode: finalStopCap.stopMode,
      remoteStopSupported: finalStopCap.remoteStopSupported,
      canStop: finalStopCap.canStop,
      ...(effectiveTransport ? { transport: effectiveTransport } : {}),
      ...(typeof pushRes?.foregroundVisible === "boolean" ? { foregroundVisible: pushRes.foregroundVisible } : {}),
    };
  }

  async function drainQueues() {
    if (draining || followUpQueues.size === 0) return;
    draining = true;
    try {
      // Avoid blocking the event loop with a forced 16-engine full-disk scan every 2.5s;
      // refresh lightweight live overlays and inspect only the queued sessions.
      snapshotStore.applyLiveOverlayNow?.();
      const snap = snapshotStore.getSnapshot({ force: false });
      for (const [id, queue] of followUpQueues.entries()) {
        if (!queue.length) {
          followUpQueues.delete(id);
          continue;
        }
        const cur = snap.byKey.get(id) || uiDb?.getSession(id);
        if (!cur) {
          followUpQueues.delete(id);
          continue;
        }
        if (cur.status !== "running") {
          const nextItem = queue.shift();
          if (!queue.length) followUpQueues.delete(id);
          try {
            await dispatchFollowUpNow(cur, nextItem.prompt, {
              model: nextItem.model || "",
              effort: nextItem.effort || "",
              mode: nextItem.mode || "",
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err || "排队消息发送失败");
            const quota = err?.quota || null;
            if (agentHub?.store && !err?._recordedTaskId) {
              try {
                const failedTask = agentHub.store.createTask({
                  engine: cur.engine,
                  targetAgent: formatShortAgentId(cur.engine, cur.sessionId),
                  fromAgent: "web-ui",
                  sessionId: cur.sessionId,
                  model: nextItem.model || cur.model || "",
                  title: summarizeTitle(nextItem.prompt, cur.title),
                  prompt: nextItem.prompt,
                  cwd: cur.cwd || config.state.cwd,
                  statusMessage: msg,
                });
                agentHub.store.updateTask(failedTask.taskId, {
                  status: "failed",
                  statusMessage: msg,
                  pid: null,
                  error: { code: -32000, message: msg, ...(quota ? { quota } : {}) },
                });
                agentHub.store.appendTaskOutput(failedTask.taskId, `\n[system] ${msg}\n`);
              } catch {}
            }
            emitChange({
              type: "session_dispatch_failed",
              sessionId: id,
              error: msg,
              ...(err?.issue ? { issue: err.issue } : {}),
              ...(quota ? { quota } : {}),
            });
          }
        }
      }
    } finally {
      draining = false;
      if (followUpQueues.size === 0) {
        stopQueueTimer();
      }
    }
  }

  let queueTimer = null;
  function ensureQueueTimer() {
    if (closed || queueTimer || followUpQueues.size === 0) return;
    queueTimer = setInterval(() => {
      void drainQueues();
    }, 2500);
    queueTimer.unref?.();
  }

  function stopQueueTimer() {
    if (queueTimer) {
      clearInterval(queueTimer);
      queueTimer = null;
    }
  }

  async function createProject({
    project = "",
    name = "",
    path: explicitPath = "",
    parent_dir = "",
    git_init = true,
    engines,
  } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const result = await agentHub.manageProject(
      {
        action: "create",
        project,
        name,
        path: explicitPath,
        parent_dir,
        git_init: git_init !== false,
        ...(Array.isArray(engines) ? { engines } : {}),
      },
      { caller: { id: "web-ui" } }
    );
    emitChange({ type: "projects_updated", path: result.project?.path || "" });
    return result;
  }

  async function createNewSession({
    engine,
    project = "",
    cwd = "",
    createProject: shouldCreateProject = false,
    gitInit = true,
    prompt,
    newSession = true,
    model = "",
    effort = "",
    mode = "",
    profile = "",
    botContext = null,
  }) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入任务内容");
    const cleanProj = String(project || "").trim();
    const resolvedCwd =
      cleanProj || shouldCreateProject
        ? undefined
        : await config.resolveAllowedPath(cwd || config.state.allowedRoots[0] || ".", { mustExist: true });
    const rawEngine = String(engine || "auto").trim();
    const rawEngineLower = rawEngine.toLowerCase();
    const cleanProfile = String(profile || "").trim().toLowerCase();
    const isDoubaoEngine =
      rawEngineLower === "doubao" ||
      rawEngineLower === "doubao-cli" ||
      rawEngineLower === "doubao_cli" ||
      rawEngineLower === "doubao-acp";
    const explicitCliProfile = cleanProfile === "cli" || cleanProfile === "doubao_cli";
    const doubaoProvider = isDoubaoEngine ? agentHub.providers?.get?.("doubao") : null;
    let shouldDefaultDoubaoAcp = false;
    if (isDoubaoEngine && !explicitCliProfile && !doubaoProvider?.usesCustomSpawnCli) {
      if (cleanProfile === "acp" || rawEngineLower === "doubao-acp") {
        shouldDefaultDoubaoAcp = true;
      } else {
        const probeList = typeof agentHub.probeEngines === "function" ? agentHub.probeEngines() : [];
        const doubaoProbe =
          probeList.find((p) => String(p?.engine || "").toLowerCase() === "doubao") ||
          doubaoProvider?.probe?.() ||
          null;
        const acpDetected = detectAcpAgent("doubao", { home: homeDir, env });
        shouldDefaultDoubaoAcp = Boolean(
          doubaoProbe?.acpSupported ||
            agentHub.acpManager?.hasCustomClientFactory ||
            acpDetected?.acpSupported ||
            (!doubaoProbe && !doubaoProvider)
        );
      }
    }
    const cleanEngine = shouldDefaultDoubaoAcp ? "acp:doubao" : rawEngine;
    const effectiveProfile = shouldDefaultDoubaoAcp
      ? "acp"
      : cleanProfile && !explicitCliProfile
        ? cleanProfile
        : "";
    const cleanModel = String(model || "").trim();
    const cleanEffort = normalizeEffortToken(effort);
    const permEngineKey = isDoubaoEngine || rawEngineLower === "acp:doubao" ? "doubao" : rawEngine;
    const cleanMode =
      String(mode || "").trim() || (enginePermissionModes.get(permEngineKey) || enginePermissionModes.get(rawEngine) || "");
    const res = await agentHub.dispatchTask({
      engine: cleanEngine,
      ...(effectiveProfile ? { profile: effectiveProfile } : {}),
      prompt: cleanPrompt,
      ...(cleanProj ? { project: cleanProj } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : cwd ? { cwd } : {}),
      ...(shouldCreateProject ? { create_project: true, git_init: gitInit !== false } : {}),
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      ...(cleanMode ? { mode: cleanMode } : {}),
      ...(botContext ? { botContext } : {}),
      new_session: newSession !== false,
      title: summarizeTitle(cleanPrompt, "新建会话"),
      from_agent: "web-ui",
    });
    const task = res.task || {};
    const newId = task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`;
    emitChange({ type: "session_created", sessionId: newId });
    return { ok: true, sessionKey: newId, task };
  }

  async function sendToSession(params) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const rawId = String(params?.id || "").trim();
    let lockKey = normalizeSessionLookupId(rawId);
    if (!params?.rawSegment && lockKey && sessionChains) {
      const chain = sessionChains.getChainForSession(lockKey);
      const isForkHead =
        isAntigravityDesktopForkChain(chain) &&
        lockKey === normalizeSessionLookupId(chain.headSessionKey);
      if (chain?.tailSessionKey && !isForkHead) lockKey = normalizeSessionLookupId(chain.tailSessionKey);
    }
    return withSessionSendLock(lockKey, () => sendToSessionUnlocked(params));
  }

  async function sendToSessionUnlocked({
    id,
    prompt,
    model = "",
    effort = "",
    mode = "",
    deliveryMode = "",
    steer = false,
    interrupt = false,
    forceQueue = false,
    rawSegment = false,
    noQueueFallback = false,
    strictNativePermission = false,
    clientMsgId = "",
    botContext = null,
  }) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入内容");
    const cleanClientMsgId = String(clientMsgId || "").trim().slice(0, 128);
    let effectiveId = String(id || "").trim();
    let chainRoutedFrom = "";
    if (!rawSegment && effectiveId && sessionChains) {
      const chain = sessionChains.getChainForSession(effectiveId);
      const isForkHead =
        isAntigravityDesktopForkChain(chain) &&
        normalizeSessionLookupId(effectiveId) === normalizeSessionLookupId(chain.headSessionKey);
      if (chain?.tailSessionKey && chain.tailSessionKey !== effectiveId && !isForkHead) {
        chainRoutedFrom = effectiveId;
        effectiveId = chain.tailSessionKey;
      }
    }
    const { session, engines } = resolveSessionTarget(effectiveId);
    if (!session) throw new Error("未找到对应会话");
    let effectiveSession = applyAntigravityLiveOverlay(session);
    const isStaleWaitingCheck = effectiveSession.status === "waiting";
    if (
      effectiveSession.engine === "antigravity" &&
      !isAcpBackedAntigravity(effectiveSession) &&
      (effectiveSession.status === "running" || isStaleWaitingCheck) &&
      (isStaleWaitingCheck || shouldAwaitAntigravityInteraction(effectiveSession.sessionId))
    ) {
      await refreshAntigravityInteraction(effectiveSession.sessionId, { force: isStaleWaitingCheck }).catch(() => null);
      effectiveSession = applyAntigravityLiveOverlay(session);
    }

    const resolvedMode = String(mode || "").trim() || (enginePermissionModes.get(effectiveSession.engine) || "");
    const cleanDeliveryMode = String(deliveryMode || "").trim().toLowerCase();
    const wantInterrupt = Boolean(interrupt || cleanDeliveryMode === "interrupt");
    const isRunning = effectiveSession.status === "running";
    const isWaiting = effectiveSession.status === "waiting";
    const defaultRunningMode = getRunningSendMode();
    const wantQueue = Boolean(
      forceQueue ||
        cleanDeliveryMode === "queue" ||
        (!wantInterrupt && !steer && !cleanDeliveryMode && isRunning && defaultRunningMode === "queue")
    );
    const wantSteer = Boolean(
      !wantInterrupt &&
        !wantQueue &&
        (steer || cleanDeliveryMode === "steer" || (!cleanDeliveryMode && isRunning && defaultRunningMode === "steer"))
    );

    if (
      !wantInterrupt &&
      !wantQueue &&
      effectiveSession.engine === "antigravity" &&
      isWaiting &&
      effectiveSession.pendingQuestion?.trajectoryId
    ) {
      const pq = effectiveSession.pendingQuestion;
      const questions = Array.isArray(pq.questions) ? pq.questions : [];
      const responses = questions.map((q, idx) => ({
        question: q.question || "",
        options: Array.isArray(q.options) ? q.options : [],
        isMultiSelect: Boolean(q.multiSelect),
        selectedOptionIds: [],
        writeInResponse: idx === 0 ? cleanPrompt : "",
        skipped: idx > 0,
      }));
      const ansRes = await respondToPermission({
        id,
        interactionType: "ask_question",
        trajectoryId: pq.trajectoryId,
        stepIndex: pq.stepIndex,
        responses,
      });
      return { ok: true, answeredQuestion: true, ...ansRes };
    }

    const engineMeta = engines.find((e) => e.engine === effectiveSession.engine);
    const isAcpSession = Boolean(
      effectiveSession.transport === "acp" ||
        engineMeta?.transport === "acp" ||
        agentHub.acpManager?.hasSession?.(effectiveSession.sessionId) ||
        (effectiveSession.engine === "antigravity" && !engineMeta?.running && !engineMeta?.foregroundPush && engineMeta?.acpSupported)
    );
    if (!rawSegment && isAcpSession && isDesktopOnlyAntigravityForAcp(effectiveSession)) {
      // 官方 ACP 隔离模式接力新建 CLI 会话：写入 session_chains 以支持新 CLI 单向继承前文，但老桌面端会话在读写路径均保持独立不劫持
      const handoffRes = await handoffSessionUnlocked({
        fromSessionId: effectiveId,
        targetEngine: "antigravity",
        targetModel: model,
        requestId: cleanClientMsgId,
        targetEffort: effort,
        mode: resolvedMode,
        prompt: cleanPrompt,
      });
      return {
        ...handoffRes,
        ok: true,
        handedOff: true,
        autoAcpHandoff: true,
        taskId: handoffRes?.task?.taskId || "",
        engine: handoffRes?.nextEngine || "antigravity",
        sessionKey: handoffRes?.nextSessionKey || effectiveId,
        nextSessionKey: handoffRes?.nextSessionKey || effectiveId,
        ...(chainRoutedFrom ? { chainRoutedFrom } : { chainRoutedFrom: effectiveId }),
        transport: "acp",
        stopMode: "hard",
        remoteStopSupported: true,
        canStop: true,
      };
    }
    const sessionCaps = resolveSessionControlCapabilities({
      engine: effectiveSession.engine,
      probe: engineMeta,
      transport: effectiveSession.transport || engineMeta?.transport || "",
      useAcp: isAcpSession,
      isArmedInbox: Boolean(effectiveSession.inboxArmed),
    });
    const sessionSteerSupported = Boolean(
      !isAcpSession &&
        (typeof effectiveSession.steerSupported === "boolean"
          ? effectiveSession.steerSupported
          : typeof engineMeta?.steerSupported === "boolean"
          ? engineMeta.steerSupported
          : sessionCaps.steerSupported)
    );

    const supportsLiveConcurrentPush = Boolean(
      isAcpSession || (effectiveSession.engine !== "antigravity" && (engineMeta?.foregroundPush || engineMeta?.queueSupported))
    );

    const enqueueToUiFollowUp = (fallbackReason = "") => {
      const list = followUpQueues.get(id) || [];
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        prompt: cleanPrompt,
        model: String(model || "").trim(),
        effort: normalizeEffortToken(effort),
        mode: resolvedMode,
        createdAt: new Date().toISOString(),
      };
      list.push(entry);
      followUpQueues.set(id, list);
      ensureQueueTimer();
      const queuedStopCap = resolveSessionStopCapability({
        engine: effectiveSession.engine,
        status: effectiveSession.status,
        transport: effectiveSession.transport || engineMeta?.transport || "",
        activeTask: effectiveSession.activeTaskId ? agentHub.store.getTask?.(effectiveSession.activeTaskId) || null : null,
        probe: engineMeta,
        hasAlivePid: Boolean(effectiveSession.pid && isPidAlive(effectiveSession.pid)),
        isLiveAcp: isAcpSession,
        queuedCount: list.length,
      });
      emitChange({
        type: "session_queued",
        sessionId: id,
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
      });
      return {
        ok: true,
        queued: true,
        entryId: entry.id,
        queuedCount: list.length,
        queuedItems: [...list],
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
        ...(fallbackReason ? { fallbackReason } : {}),
        stopMode: queuedStopCap.stopMode,
        remoteStopSupported: queuedStopCap.remoteStopSupported,
        canStop: queuedStopCap.canStop,
        engine: effectiveSession.engine,
        sessionKey: effectiveId,
        ...(chainRoutedFrom ? { chainRoutedFrom } : {}),
      };
    };

    if (!wantInterrupt && !wantQueue && isWaiting && !isAcpSession) {
      if (noQueueFallback) {
        return {
          ok: false,
          queued: false,
          fallbackReason: "waiting_interaction",
          error: "当前会话正在等待审批或提问确认，请先完成确认后再引导",
        };
      }
      return enqueueToUiFollowUp("waiting_interaction");
    }

    if (wantInterrupt || (wantSteer && isRunning)) {
      if (!config.state.allowAgents) {
        throw new Error("电脑端已关闭「智能体调度」权限");
      }
      if (!wantInterrupt && !isAcpSession && !sessionSteerSupported) {
        if (!noQueueFallback && !cleanDeliveryMode && !steer && supportsLiveConcurrentPush) {
          const dispatchedRes = await dispatchFollowUpNow(effectiveSession, cleanPrompt, { model, effort, mode: resolvedMode, botContext });
          return {
            ...dispatchedRes,
            engine: effectiveSession.engine,
            sessionKey: effectiveId,
            ...(chainRoutedFrom ? { chainRoutedFrom } : {}),
          };
        }
        if (noQueueFallback) {
          return {
            ok: false,
            queued: false,
            fallbackReason: "priority_queue",
            error: "当前会话传输通道不支持运行中实时引导",
          };
        }
        return enqueueToUiFollowUp("priority_queue");
      }
      if (wantInterrupt) {
        followUpQueues.delete(id);
      }
      const cwd = effectiveSession.cwd
        ? await config.resolveAllowedPath(effectiveSession.cwd, { mustExist: true }).catch(() => config.state.allowedRoots[0] || config.state.cwd)
        : config.state.allowedRoots[0] || config.state.cwd;
      const targetStr = effectiveSession.registeredAgentId
        ? effectiveSession.registeredAgentId
        : `${effectiveSession.engine}:${effectiveSession.sessionId}`;
      const res = await agentHub.dispatchTask({
        target: targetStr,
        engine: effectiveSession.engine,
        prompt: cleanPrompt,
        cwd,
        ...(isAcpSession ? { profile: "acp" } : {}),
        delivery_mode: wantInterrupt ? "interrupt" : "steer",
        interrupt: wantInterrupt,
        ...(String(model || "").trim() ? { model: String(model).trim() } : {}),
        ...(normalizeEffortToken(effort) ? { effort: normalizeEffortToken(effort) } : {}),
        ...(resolvedMode ? { mode: resolvedMode } : {}),
        ...(botContext ? { botContext } : {}),
        from_agent: "web-ui",
      });
      const t = res?.task || {};
      const isHubQueueFallback = Boolean(res?.queued && (res?.delivery === "queue" || res?.steerFallback));
      if (!wantInterrupt && !isAcpSession && isHubQueueFallback) {
        if (t.taskId) {
          try {
            agentHub.store.updateTask(t.taskId, {
              status: "cancelled",
              statusMessage: "Moved to UI follow-up queue",
              pid: null,
            });
          } catch {}
        }
        if (noQueueFallback) {
          return {
            ok: false,
            queued: false,
            fallbackReason: res.steerFallback || "priority_queue",
            error: res.hint || res.steerHint || "当前无法实时引导，消息已保留在队列中",
          };
        }
        return enqueueToUiFollowUp(res.steerFallback || "priority_queue");
      }
      const stopCap = resolveSessionStopCapability({
        engine: t.engine || effectiveSession.engine,
        status: res?.queued ? effectiveSession.status : "running",
        transport: res?.transport || t.transport || effectiveSession.transport || "",
        activeTask: t,
        probe: agentHub.providers.get(t.engine || effectiveSession.engine)?.probe?.() || null,
        hasAlivePid: Boolean(t.pid && isPidAlive(t.pid)),
        isLiveAcp: Boolean(t.taskId && agentHub.acpManager?.hasTask?.(t.taskId)),
      });
      const reboundKey =
        res?.sessionRebound && t?.sessionId && t.sessionId !== effectiveSession.sessionId
          ? `${effectiveSession.engine}:${t.sessionId}`
          : "";
      emitChange({
        type: res?.queued ? "session_queued" : "session_dispatched",
        sessionId: reboundKey || effectiveSession.id,
        taskId: t.taskId,
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
        ...(res?.steered ? { steered: true } : {}),
        ...(res?.interrupted ? { interrupted: true } : {}),
      });
      return {
        ...res,
        ...(t.taskId ? { taskId: t.taskId } : {}),
        ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
        stopMode: stopCap.stopMode,
        remoteStopSupported: stopCap.remoteStopSupported,
        canStop: stopCap.canStop,
        engine: effectiveSession.engine,
        sessionKey: reboundKey || effectiveId,
        ...(reboundKey ? { nextSessionKey: reboundKey, sessionRebound: true } : {}),
        ...(chainRoutedFrom ? { chainRoutedFrom } : {}),
      };
    }

    if (wantQueue || ((isRunning || isWaiting) && !supportsLiveConcurrentPush)) {
      if (noQueueFallback) {
        return { ok: false, queued: false, fallbackReason: "session_busy", error: "Session is busy." };
      }
      return enqueueToUiFollowUp();
    }

    const dispatchedRes = await dispatchFollowUpNow(effectiveSession, cleanPrompt, {
      model,
      effort,
      mode: resolvedMode,
      strictNativePermission,
      clientMsgId: cleanClientMsgId,
      botContext,
    });
    return {
      ...dispatchedRes,
      ...(cleanClientMsgId ? { clientMsgId: cleanClientMsgId } : {}),
      engine: effectiveSession.engine,
      sessionKey: dispatchedRes?.nextSessionKey || effectiveId,
      ...(chainRoutedFrom ? { chainRoutedFrom } : {}),
    };
  }

  async function steerQueuedItem({ id, entryId = "" } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const queue = followUpQueues.get(cleanId) || [];
    if (!queue.length) {
      throw new Error("当前没有待发送的排队消息");
    }
    const { session } = resolveSessionTarget(cleanId);
    if (!session) throw new Error("未找到对应会话");
    let effectiveSession = applyAntigravityLiveOverlay(session);
    const forceSteerWaitingRefresh = effectiveSession.status === "waiting";
    if (
      effectiveSession.engine === "antigravity" &&
      !isAcpBackedAntigravity(effectiveSession) &&
      (forceSteerWaitingRefresh || shouldAwaitAntigravityInteraction(effectiveSession.sessionId))
    ) {
      await refreshAntigravityInteraction(effectiveSession.sessionId, { force: forceSteerWaitingRefresh }).catch(() => null);
      effectiveSession = applyAntigravityLiveOverlay(session);
    }
    if (effectiveSession.status === "waiting") {
      throw new Error("当前会话正在等待审批或提问确认，请先完成确认后再引导");
    }

    const cleanEntryId = String(entryId || "").trim();
    const targetIdx = cleanEntryId ? queue.findIndex((it) => it && it.id === cleanEntryId) : 0;
    const popIdx = targetIdx >= 0 ? targetIdx : 0;
    const [item] = queue.splice(popIdx, 1);
    if (!queue.length) {
      followUpQueues.delete(cleanId);
    }

    const restoreItem = (errMsg = "") => {
      const curQ = followUpQueues.get(cleanId) || [];
      const restoreIdx = Math.min(popIdx, curQ.length);
      curQ.splice(restoreIdx, 0, item);
      followUpQueues.set(cleanId, curQ);
      ensureQueueTimer();
      emitChange({ type: "session_queued", sessionId: cleanId });
      return {
        ok: false,
        steered: false,
        restored: true,
        entryId: item.id,
        queuedCount: curQ.length,
        queuedItems: [...curQ],
        error: errMsg || "当前无法实时引导，消息已保留在队列中",
      };
    };

    try {
      const res = await sendToSession({
        id: cleanId,
        prompt: item.prompt,
        model: item.model || "",
        effort: item.effort || "",
        mode: item.mode || "",
        deliveryMode: "steer",
        steer: true,
        noQueueFallback: true,
      });
      const isQueueFallback = Boolean(res?.queued && (res?.delivery === "queue" || res?.steerFallback));
      if (!res || res.ok === false || isQueueFallback) {
        return restoreItem(res?.error || "");
      }
      const remaining = followUpQueues.get(cleanId) || [];
      return {
        ...res,
        ok: true,
        steered: true,
        fromQueue: true,
        entryId: item.id,
        prompt: item.prompt,
        queuedCount: remaining.length,
        queuedItems: [...remaining],
      };
    } catch (err) {
      return restoreItem(err instanceof Error ? err.message : String(err || ""));
    }
  }

  function removeQueuedItem({ id, entryId = "" } = {}) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const queue = followUpQueues.get(cleanId) || [];
    if (!queue.length) {
      return { ok: false, error: "当前没有待发送的排队消息", queuedCount: 0, queuedItems: [] };
    }
    const cleanEntryId = String(entryId || "").trim();
    const targetIdx = cleanEntryId ? queue.findIndex((it) => it && it.id === cleanEntryId) : 0;
    if (cleanEntryId && targetIdx < 0) {
      return { ok: false, error: "该排队消息已发送或被移除", queuedCount: queue.length, queuedItems: [...queue] };
    }
    const popIdx = targetIdx >= 0 ? targetIdx : 0;
    const [removed] = queue.splice(popIdx, 1);
    if (!queue.length) {
      followUpQueues.delete(cleanId);
    }
    emitChange({ type: "session_queued", sessionId: cleanId });
    return {
      ok: true,
      entryId: removed?.id || "",
      item: removed || null,
      prompt: String(removed?.prompt || ""),
      queuedCount: queue.length,
      queuedItems: [...queue],
    };
  }

  function clearQueue(id) {
    followUpQueues.delete(id);
    emitChange({ type: "queue_cleared", sessionId: id });
    return { ok: true };
  }

  async function reportVerifiedTaskResult({ id, taskId, requestId, resultText }) {
    if (!config.state.allowAgents) throw new Error("电脑端已关闭「智能体调度」权限");
    const { session } = resolveSessionTarget(id);
    const task = agentHub.store.getTask(String(taskId || ""));
    const text = String(resultText || "").trim();
    if (!session || !task || task.engine !== session.engine || task.sessionId !== session.sessionId ||
        task.status !== "input_required" || !requestId || task.inputRequests?.result_verification?.requestId !== requestId) {
      throw new Error("待核查任务不存在或不属于此会话");
    }
    if (!text) throw new Error("请输入已核查的任务结果");
    const result = await agentHub.getOrUpdateResult(
      { task_id: task.taskId, action: "complete", result_text: text },
      { requireResultVerification: { engine: session.engine, sessionId: session.sessionId, requestId } }
    );
    emitChange({ type: "task_result_reported", sessionId: id, taskId: task.taskId });
    return result;
  }

  async function stopSession({ id }) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const clearedQueueCount = (followUpQueues.get(id) || []).length;
    followUpQueues.delete(id);
    const { session } = resolveSessionTarget(id);
    if (!session) throw new Error("未找到对应会话");

    if (session.activeTaskId) {
      const res = await agentHub.getOrUpdateResult({
        task_id: session.activeTaskId,
        action: "cancel",
        message: "Stopped from Web UI",
      });
      const remoteStopSupported = Boolean(res?.remoteStopSupported || res?.processKilled);
      const stopped = Boolean(res?.processKilled || (remoteStopSupported && res?.task?.status === "cancelled"));
      const stopMode = stopped || remoteStopSupported ? "hard" : clearedQueueCount > 0 ? "queue_only" : "unsupported";
      if (stopped && session.engine === "antigravity" && session.sessionId) {
        markAntigravityLiveIdle(session.sessionId);
      }
      if (stopped || clearedQueueCount > 0) {
        emitChange({ type: stopped ? "session_stopped" : "queue_cleared", sessionId: id });
      }
      return {
        ok: true,
        stopped,
        stopMode,
        remoteStopSupported,
        clearedQueueCount,
        detail: res.task?.statusMessage || "",
      };
    }

    if (session.pid && isPidAlive(session.pid)) {
      const killed = await killProcessTree(session.pid);
      if (killed && session.engine === "antigravity" && session.sessionId) {
        markAntigravityLiveIdle(session.sessionId);
      }
      emitChange({ type: "session_stopped", sessionId: id });
      return {
        ok: true,
        stopped: killed,
        stopMode: "hard",
        remoteStopSupported: true,
        clearedQueueCount,
      };
    }

    const provider = agentHub?.providers?.get?.(session.engine);
    if (provider && typeof provider.cancel === "function" && session.sessionId) {
      const cancelTask = {
        sessionId: session.sessionId,
        engine: session.engine,
        ...(session.transport
          ? { transport: session.transport }
          : session.engine === "dsh"
          ? { transport: "dsh_http" }
          : {}),
      };
      const cancelRes = await provider.cancel(cancelTask, "Stopped from Web UI");
      const stopped = Boolean(cancelRes?.processKilled || cancelRes?.cancelled || cancelRes?.stopped);
      const remoteStopSupported =
        cancelRes?.remoteStopSupported !== undefined ? Boolean(cancelRes.remoteStopSupported) : stopped;
      const stopMode =
        stopped || remoteStopSupported ? "hard" : clearedQueueCount > 0 ? "queue_only" : "unsupported";
      if (stopped && session.engine === "antigravity") {
        markAntigravityLiveIdle(session.sessionId);
      }
      if (stopped || clearedQueueCount > 0) {
        emitChange({ type: stopped ? "session_stopped" : "queue_cleared", sessionId: id });
      }
      return {
        ok: true,
        stopped,
        stopMode,
        remoteStopSupported,
        clearedQueueCount,
        ...(cancelRes?.transport ? { transport: cancelRes.transport } : {}),
      };
    }

    if (clearedQueueCount > 0) {
      emitChange({ type: "queue_cleared", sessionId: id });
    }
    return {
      ok: true,
      stopped: false,
      stopMode: clearedQueueCount > 0 ? "queue_only" : "unsupported",
      remoteStopSupported: false,
      clearedQueueCount,
    };
  }

  async function respondToPermission({
    id = "",
    taskId = "",
    requestId = "",
    optionId = "",
    allow,
    cancelled = false,
    interactionType = "",
    trajectoryId = "",
    stepIndex,
    scope = "",
    userDenyInstruction = "",
    absolutePathUri = "",
    proposedCommandLine = "",
    responses = null,
  } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    let resolvedTaskId = String(taskId || "").trim();
    let resolvedSessionId = "";
    let resolvedEngine = "";
    let foundSession = null;
    if (id) {
      const { session: found } = resolveSessionTarget(id);
      if (found) {
        foundSession = found;
        if (!resolvedTaskId && found.activeTaskId) resolvedTaskId = found.activeTaskId;
        if (found.sessionId) resolvedSessionId = found.sessionId;
        if (found.engine) resolvedEngine = found.engine;
      } else if (String(id).startsWith("antigravity:")) {
        resolvedEngine = "antigravity";
        resolvedSessionId = extractAntigravitySid(id);
      }
    }

    const isAcpTarget = Boolean(
      !interactionType &&
        !trajectoryId &&
        ((resolvedTaskId && agentHub.acpManager?.hasTask?.(resolvedTaskId)) ||
          (resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId)) ||
          foundSession?.transport === "acp")
    );

    if (resolvedEngine === "antigravity" && !isAcpTarget) {
      const provider = agentHub?.providers?.get?.("antigravity");
      if (!provider || typeof provider.respondToInteraction !== "function") {
        throw new Error("当前 Antigravity 适配器不支持远程交互审批");
      }
      let res = null;
      try {
        res = await provider.respondToInteraction({
          sessionId: resolvedSessionId,
          trajectoryId,
          stepIndex,
          interactionType,
          optionId,
          allow,
          scope,
          cancelled: Boolean(cancelled),
          userDenyInstruction,
          absolutePathUri,
          proposedCommandLine,
          responses,
        });
      } catch (err) {
        clearAntigravityLiveCaches(resolvedSessionId);
        void refreshAntigravityInteraction(resolvedSessionId, { force: true });
        throw err;
      }
      clearAntigravityLiveCaches(resolvedSessionId);
      if (!res?.ok) {
        if (res?.stale) {
          await refreshAntigravityInteraction(resolvedSessionId, { force: true }).catch(() => null);
        } else {
          void refreshAntigravityInteraction(resolvedSessionId, { force: true });
        }
        emitChange({
          type: "session_live_interaction",
          sessionId: id || `antigravity:${resolvedSessionId}`,
          taskId: resolvedTaskId,
        });
        throw new Error(res?.error || "未找到待审批的 Antigravity 交互请求");
      }
      emitChange({
        type: "session_permission_resolved",
        sessionId: id || `antigravity:${resolvedSessionId}`,
        taskId: resolvedTaskId,
      });
      const refreshTimer = setTimeout(() => {
        void refreshAntigravityInteraction(resolvedSessionId, { force: true });
      }, 450);
      refreshTimer.unref?.();
      return res;
    }

    if (resolvedEngine === "claude" && String(interactionType || "").trim() === "plan_approval") {
      const approved = !cancelled && (typeof allow === "boolean" ? allow : optionId !== "deny");
      const denyText = String(userDenyInstruction || "").trim();
      const followText = approved
        ? "Approve the plan and proceed with implementation."
        : denyText || "Please revise the plan before implementing.";
      const sent = await dispatchFollowUpNow(foundSession || { id, engine: "claude", sessionId: resolvedSessionId }, followText, {
        mode: approved ? "acceptEdits" : "plan",
      });
      emitChange({ type: "session_permission_resolved", sessionId: id || resolvedSessionId, taskId: sent?.taskId || resolvedTaskId });
      return { ok: true, engine: "claude", approved, ...sent };
    }

    if (resolvedEngine === "dsh" && !isAcpTarget) {
      const provider = agentHub?.providers?.get?.("dsh");
      if (!provider || typeof provider.respondToPermission !== "function") {
        throw new Error("当前 DSH 暂不支持远程权限审批，请在 DeepSeek Harness 桌面端完成审批");
      }
      const res = await provider.respondToPermission({
        taskId: resolvedTaskId,
        sessionId: resolvedSessionId,
        requestId,
        optionId,
        allow,
        cancelled: Boolean(cancelled),
        userDenyInstruction,
        responses,
      });
      if (!res?.ok) {
        throw new Error(res?.error || "DSH 权限审批响应失败");
      }
      emitChange({
        type: "session_permission_resolved",
        sessionId: id || resolvedSessionId,
        taskId: res.taskId || resolvedTaskId,
      });
      return { ok: true, engine: "dsh", ...res };
    }

    const res = await agentHub.respondToAcpPermission({
      taskId: resolvedTaskId,
      sessionId: resolvedSessionId,
      requestId,
      optionId,
      allow,
      cancelled: Boolean(cancelled),
      responses,
    });
    if (!res.ok) {
      throw new Error(res.error || "未找到待审批的 ACP 权限请求");
    }
    emitChange({ type: "session_permission_resolved", sessionId: id || resolvedSessionId, taskId: res.taskId });
    return res;
  }

  function resolvePermissionTarget({ id = "", engine = "" } = {}) {
    const cleanId = String(id || "").trim();
    const isDraft = !cleanId || cleanId === "__draft_new__";
    let resolvedEngine = String(engine || "").trim().toLowerCase();
    let resolvedSessionId = "";
    let isAcp = false;
    if (!isDraft) {
      const { session: found } = resolveSessionTarget(cleanId);
      if (found) {
        resolvedEngine = resolvedEngine || String(found.engine || "").trim().toLowerCase();
        resolvedSessionId = String(found.sessionId || "").trim();
        isAcp = Boolean(found.transport === "acp" || (resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId)));
      } else if (cleanId.includes(":")) {
        const idx = cleanId.indexOf(":");
        resolvedEngine = resolvedEngine || cleanId.slice(0, idx).trim().toLowerCase();
        resolvedSessionId = cleanId.slice(idx + 1).trim();
        isAcp = Boolean(resolvedSessionId && agentHub.acpManager?.hasSession?.(resolvedSessionId));
      }
    }
    const provider = resolvedEngine ? agentHub?.providers?.get?.(resolvedEngine) : null;
    const probe = typeof provider?.probe === "function" ? provider.probe() : null;
    const acpDef = resolvedEngine ? resolveAcpAgentDefinition(resolvedEngine) : null;
    const acpCapable = Boolean(isAcp || probe?.transport === "acp" || probe?.acpSupported || acpDef);
    if (!isAcp && probe?.transport === "acp") {
      isAcp = true;
    }
    return { resolvedEngine, resolvedSessionId, isAcp, acpCapable, probe };
  }

  async function getPermissionMode({ id = "", engine = "" } = {}) {
    const { resolvedEngine, resolvedSessionId, isAcp, acpCapable, probe } = resolvePermissionTarget({ id, engine });

    if (isAcp && resolvedSessionId && typeof agentHub.acpManager?.getSessionModes === "function") {
      const acpModes = agentHub.acpManager.getSessionModes(resolvedSessionId);
      if (acpModes && Array.isArray(acpModes.availableModes) && acpModes.availableModes.length > 0) {
        return {
          available: true,
          engine: resolvedEngine || "acp",
          transport: "acp",
          live: true,
          mode: acpModes.currentModeId || "",
          options: acpModes.availableModes.map((m) => ({
            id: String(m.id || m.modeId || ""),
            label: String(m.name || m.label || m.id || ""),
          })).filter((o) => o.id),
        };
      }
    }

    if (resolvedEngine === "antigravity" && !isAcp) {
      const ag = await getAntigravityPermissionSettings();
      const spec = getEnginePermissionSpec("antigravity");
      return {
        available: Boolean(ag.available),
        engine: "antigravity",
        live: true,
        mode: ag.preset || "",
        options: spec.options.map((o) => ({ ...o })),
      };
    }

    const spec = getEnginePermissionSpec(resolvedEngine, { acpCapable });
    if (!spec) {
      return {
        available: false,
        engine: resolvedEngine,
        live: false,
        mode: "",
        options: [],
      };
    }

    if (
      resolvedEngine === "cursor" &&
      probe &&
      probe.transport === "cua_ui" &&
      !probe.cliInstalled &&
      !probe.acpSupported
    ) {
      return {
        available: false,
        engine: "cursor",
        live: false,
        mode: "",
        options: [],
      };
    }

    if (spec.kind === "acp_policy") {
      const livePolicy =
        resolvedSessionId && typeof agentHub.acpManager?.getSessionPolicyMode === "function"
          ? agentHub.acpManager.getSessionPolicyMode(resolvedSessionId)
          : "";
      return {
        available: true,
        engine: resolvedEngine,
        transport: "acp",
        live: Boolean(livePolicy),
        mode: livePolicy || enginePermissionModes.get(resolvedEngine) || spec.defaultMode,
        options: spec.options.map((o) => ({ ...o })),
      };
    }

    return {
      available: true,
      engine: resolvedEngine,
      live: false,
      mode: enginePermissionModes.get(resolvedEngine) || spec.defaultMode,
      options: spec.options.map((o) => ({ ...o })),
    };
  }

  async function setPermissionMode({ id = "", engine = "", mode = "" } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanMode = String(mode || "").trim();
    if (!cleanMode) throw new Error("Missing permission mode.");

    const { resolvedEngine, resolvedSessionId, isAcp, acpCapable } = resolvePermissionTarget({ id, engine });

    if (isAcp && resolvedSessionId) {
      if (isAcpPolicyMode(cleanMode)) {
        const policyRes =
          typeof agentHub.acpManager?.setSessionPolicyMode === "function"
            ? agentHub.acpManager.setSessionPolicyMode(resolvedSessionId, cleanMode)
            : { ok: false, updated: false };
        if (resolvedEngine) enginePermissionModes.set(resolvedEngine, cleanMode);
        emitChange({ type: "session_permission_mode_updated", sessionId: id, engine: resolvedEngine, mode: cleanMode });
        return { ok: true, engine: resolvedEngine || "acp", live: Boolean(policyRes?.updated), mode: cleanMode };
      }
      if (typeof agentHub.acpManager?.setSessionMode === "function") {
        const acpSet = await agentHub.acpManager.setSessionMode(resolvedSessionId, cleanMode);
        if (acpSet?.ok) {
          emitChange({ type: "session_permission_mode_updated", sessionId: id, engine: resolvedEngine, mode: cleanMode });
          return { ok: true, engine: resolvedEngine || "acp", live: true, mode: cleanMode };
        }
      }
    }

    if (resolvedEngine === "antigravity" && !isAcp) {
      const res = await updateAntigravityPermissionSettings({ preset: cleanMode });
      return { ok: true, engine: "antigravity", live: true, mode: res.preset };
    }

    const spec = getEnginePermissionSpec(resolvedEngine, { acpCapable });
    if (!spec || !spec.allowed.includes(cleanMode)) {
      throw new Error(`Unsupported permission mode '${cleanMode}' for engine '${resolvedEngine || "unknown"}'.`);
    }
    enginePermissionModes.set(resolvedEngine, cleanMode);
    let updatedLive = false;
    if (isAcpPolicyMode(cleanMode) && resolvedSessionId && typeof agentHub.acpManager?.setSessionPolicyMode === "function") {
      const policyRes = agentHub.acpManager.setSessionPolicyMode(resolvedSessionId, cleanMode);
      updatedLive = Boolean(policyRes?.updated);
    }
    emitChange({ type: "session_permission_mode_updated", sessionId: id, engine: resolvedEngine, mode: cleanMode });
    return { ok: true, engine: resolvedEngine, live: updatedLive, mode: cleanMode };
  }

  async function getAntigravityPermissionSettings() {
    const provider = agentHub?.providers?.get?.("antigravity");
    if (!provider || typeof provider.getPermissionSettings !== "function") {
      return { available: false, preset: "", presetEnum: "", artifactReviewMode: "", presets: [] };
    }
    return await provider.getPermissionSettings();
  }

  async function updateAntigravityPermissionSettings({ preset = "" } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const provider = agentHub?.providers?.get?.("antigravity");
    if (!provider || typeof provider.updatePermissionSettings !== "function") {
      throw new Error("当前 Antigravity 适配器不支持修改权限档位");
    }
    const res = await provider.updatePermissionSettings({ preset });
    emitChange({ type: "antigravity_permissions_updated", preset: res.preset });
    return res;
  }

  let quotaService = null;
  const usageObserverSpecs = [
    {
      engine: "antigravity",
      allowPartialZero: true,
      hasRoot: () =>
        existsSync(path.join(homeDir, ".gemini")) ||
        existsSync(path.join(homeDir, ".cc-switch", "agy")) ||
        existsSync(path.join(homeDir, ".t3")) ||
        Boolean(env?.T3CODE_HOME),
      create: (onUpdate) => createAntigravityUsageObserver({ homeDir, env, onUpdate }),
      syncDb: (usage) => (usage?.complete ? uiDb.replaceAntigravityUsage(usage.bySession) : 0),
    },
    {
      engine: "dsh",
      hasRoot: () => Boolean(env?.DSH_HOME) || existsSync(path.join(homeDir, ".dsh", "sessions")),
      create: (onUpdate) => createDshUsageObserver({ homeDir, env, onUpdate }),
      syncDb: (usage) => uiDb.replaceObservedUsage("dsh", usage?.complete ? usage.bySession : {}),
    },
    {
      engine: "claude",
      hasRoot: () => Boolean(env?.CLAUDE_CONFIG_DIR) || existsSync(path.join(homeDir, ".claude", "projects")),
      create: (onUpdate) => createClaudeUsageObserver({ homeDir, env, onUpdate }),
      syncDb: (usage) => uiDb.replaceObservedUsage("claude", usage?.complete ? usage.bySession : {}),
    },
    {
      engine: "codex",
      hasRoot: () =>
        Boolean(env?.CODEX_HOME) ||
        existsSync(path.join(homeDir, ".codex", "sessions")) ||
        existsSync(path.join(homeDir, ".codex", "archived_sessions")),
      create: (onUpdate) => createCodexUsageObserver({ homeDir, env, onUpdate }),
      syncDb: (usage) => uiDb.replaceObservedUsage("codex", usage?.complete ? usage.bySession : {}),
    },
    {
      engine: "opencode",
      hasRoot: () =>
        Boolean(env?.OPENCODE_DB || env?.XDG_DATA_HOME) ||
        discoverOpenCodeLocations({ home: homeDir, env }).some((loc) => loc.hasDb),
      create: (onUpdate) => createOpenCodeUsageObserver({ homeDir, env, onUpdate }),
      syncDb: (usage) => uiDb.replaceObservedUsage("opencode", usage?.complete ? usage.bySession : {}),
    },
    {
      engine: "workbuddy",
      hasRoot: () =>
        Boolean(env?.WORKBUDDY_CONFIG_DIR) ||
        existsSync(path.join(homeDir, ".workbuddy", "projects")) ||
        existsSync(path.join(homeDir, ".codebuddy", "projects")),
      create: (onUpdate) => createWorkBuddyUsageObserver({ homeDir, env, onUpdate }),
      syncDb: (usage) => uiDb.replaceObservedUsage("workbuddy", usage?.complete ? usage.bySession : {}),
    },
    {
      engine: "gemini",
      hasRoot: () => Boolean(env?.GEMINI_HOME) || existsSync(path.join(homeDir, ".gemini", "tmp")),
      create: (onUpdate) => createGeminiUsageObserver({ homeDir, env, onUpdate }),
      syncDb: (usage) => uiDb.replaceObservedUsage("gemini", usage?.complete ? usage.bySession : {}),
    },
  ].map((spec) => {
    let lastSignature = "";
    const observer = spec.create((usage) => {
      let changedRows = 0;
      if (uiDb) {
        try { changedRows = spec.syncDb(usage); } catch {}
      }
      const signature = usage?.complete
        ? [usage.totalTokens, usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreationTokens, usage.requestCount].join(":")
        : "unavailable";
      if (signature !== lastSignature || changedRows) {
        lastSignature = signature;
        quotaService?.invalidateCache?.();
        events.emit("change", { type: "quota_usage_updated", engine: spec.engine, time: new Date().toISOString() });
      }
    });
    return { ...spec, observer };
  });

  function buildQuotaUsageSummaryMap() {
    const hasPersisted = Boolean(uiDb && uiDb.countSessions() > 0);
    const snap = hasPersisted ? snapshotStore.getCachedSnapshot() : snapshotStore.getSnapshot();
    const usageSummaryMap = uiDb ? uiDb.getEngineUsageSummary() : new Map();
    if (!uiDb && snap?.sortedList) {
      for (const s of snap.sortedList) {
        let acc = usageSummaryMap.get(s.engine);
        if (!acc) {
          acc = {
            engine: s.engine,
            sessionCount: 0,
            sessionsWithUsage: 0,
            latestModel: "",
            latestContextTokens: 0,
            contextWindow: 0,
            totalTokensObserved: 0,
            latestUpdatedAt: s.updatedAt || "",
          };
          usageSummaryMap.set(s.engine, acc);
        }
        acc.sessionCount += 1;
        if (s.usage) {
          acc.sessionsWithUsage += 1;
          if (!acc.latestModel && s.usage.model && !isPlaceholderModelName(s.usage.model)) {
            acc.latestModel = s.usage.model;
          }
          if (!acc.latestContextTokens && s.usage.contextTokens) acc.latestContextTokens = s.usage.contextTokens;
          if (!acc.contextWindow && s.usage.contextWindow) acc.contextWindow = s.usage.contextWindow;
          const versionedUsage = new Set(["antigravity", "zcode", "dsh", "claude", "codex", "opencode", "workbuddy", "gemini"]).has(s.engine);
          acc.totalTokensObserved += versionedUsage
            ? (s.usage.usageVersion === 2 ? Number(s.usage.totalTokens || 0) : 0)
            : Number(s.usage.totalTokens || s.usage.contextTokens || 0);
        }
      }
    }
    const disabledSet = new Set(Array.isArray(config.state.disabledSessionEngines) ? config.state.disabledSessionEngines : []);
    for (const spec of usageObserverSpecs) {
      const base = usageSummaryMap.get(spec.engine);
      if (disabledSet.has(spec.engine)) continue;
      const usage = base || spec.hasRoot() ? spec.observer.getSnapshot() : null;
      if (base || usage?.requestCount) {
        usageSummaryMap.set(spec.engine, mergeObservedUsageSummary(spec.engine, base, usage, { allowPartialZero: Boolean(spec.allowPartialZero) }));
      }
    }
    return { snap, usageSummaryMap };
  }

  function resolveSharedQuotaService() {
    const readDisabledEngines = () => config?.state?.disabledSessionEngines || [];
    const readAgentsAllowed = () => config?.state?.allowAgents !== false;
    const shouldRefreshQuota = () => {
      if (!readAgentsAllowed()) return false;
      if (typeof hasActiveConsumers === "function") {
        return Boolean(hasActiveConsumers() || snapshotStore.hasActiveSessions());
      }
      return true;
    };
    const readCachedCodexUsage = () => {
      const matched = snapshotStore
        .getCachedSnapshot()
        ?.sortedList?.find((s) => s.engine === "codex" && s.usage?.rateLimits);
      return matched?.usage ? { ...matched.usage, updatedAt: matched.updatedAt || "" } : null;
    };
    const shared = agentHub?.quotaService;
    if (shared && !fetchFn) {
      shared.setProviders({
        getProbes: () => (typeof agentHub.probeEngines === "function" ? agentHub.probeEngines() : snapshotStore.getSnapshot().probes),
        getUsageSummaryMap: () => buildQuotaUsageSummaryMap().usageSummaryMap,
        getCodexSnapshotUsage: readCachedCodexUsage,
        getDisabledEngines: readDisabledEngines,
        isAgentsAllowed: readAgentsAllowed,
        shouldBackgroundRefresh: shouldRefreshQuota,
      });
      shared.startBackgroundRefresh?.();
      return shared;
    }
    ownsQuotaService = true;
    return createQuotaService({
      homeDir,
      env,
      fetchFn,
      getProbes: () => (agentHub && typeof agentHub.probeEngines === "function" ? agentHub.probeEngines() : snapshotStore.getSnapshot().probes),
      getUsageSummaryMap: () => buildQuotaUsageSummaryMap().usageSummaryMap,
      getCodexSnapshotUsage: readCachedCodexUsage,
      getDisabledEngines: readDisabledEngines,
      isAgentsAllowed: readAgentsAllowed,
      shouldBackgroundRefresh: shouldRefreshQuota,
      autoStart: true,
    });
  }

  quotaService = resolveSharedQuotaService();

  async function getQuotaOverview({ refresh = false, forceRefresh = false } = {}) {
    return await quotaService.getOverview({ refresh: Boolean(refresh || forceRefresh) });
  }

  function getQuotaCached() {
    return quotaService.getCachedOverview();
  }

  function getEffectiveCatalogEnv() {
    const base = { ...(env || {}) };
    const cfgEnv = config?.state?.defaultModelEnv;
    if (cfgEnv && typeof cfgEnv === "object") {
      Object.assign(base, cfgEnv);
    }
    if (typeof config?.state?.antigravityOfficialAcpOnly === "boolean") {
      base.LOCALMCP_AGY_OFFICIAL_ACP_ONLY = config.state.antigravityOfficialAcpOnly ? "1" : "0";
    }
    return base;
  }

  function getModelsCatalogSync() {
    const snap = snapshotStore.getSnapshot();
    return getEngineModelCatalogSync({
      homeDir,
      env: getEffectiveCatalogEnv(),
      probes: snap.probes,
      acpManager: agentHub.acpManager,
    });
  }

  async function getModelsCatalog({ refresh = false } = {}) {
    const snap = snapshotStore.getSnapshot();
    return await getEngineModelCatalog({
      homeDir,
      env: getEffectiveCatalogEnv(),
      probes: snap.probes,
      acpManager: agentHub.acpManager,
      force: refresh,
    });
  }

  const STATS_ACTIVE_INTERVAL_MS = 15_000;
  const STATS_IDLE_MAX_INTERVAL_MS = 60_000;
  let idleStatsNextDelayMs = STATS_ACTIVE_INTERVAL_MS;
  let lastStatsSyncAttemptAt = 0;
  const statsTimer = enableBackgroundSync
    ? setInterval(() => {
        try {
          if (!snapshotStore.hasSnapshotCache()) return;
          const active = snapshotStore.hasActiveSessions();
          const consumers = typeof hasActiveConsumers === "function" ? hasActiveConsumers() : true;
          if (!active && !consumers) {
            idleStatsNextDelayMs = STATS_ACTIVE_INTERVAL_MS;
            return;
          }
          const curNow = Date.now();
          const cached = snapshotStore.getCachedSnapshot?.() || null;
          if (active || cached?.changedDuringSync) {
            idleStatsNextDelayMs = STATS_ACTIVE_INTERVAL_MS;
          } else {
            if (lastStatsSyncAttemptAt > 0 && curNow - lastStatsSyncAttemptAt < idleStatsNextDelayMs - 500) {
              return;
            }
            idleStatsNextDelayMs = Math.min(STATS_IDLE_MAX_INTERVAL_MS, idleStatsNextDelayMs * 2);
          }
          lastStatsSyncAttemptAt = curNow;
          snapshotStore.scheduleBackgroundSync();
        } catch {}
      }, STATS_ACTIVE_INTERVAL_MS)
    : null;
  statsTimer?.unref?.();

  function close() {
    closed = true;
    for (const spec of usageObserverSpecs) spec.observer.close();
    stopQueueTimer();
    if (statsTimer) clearInterval(statsTimer);
    if (ownsQuotaService) {
      quotaService.close();
    }
    turnIndexer.stop();
    snapshotStore.stopBackgroundSync();
    stepDetailStore.close();
    agentHub?.events?.off?.("change", onHubChange);
    uiDb?.close?.();
  }

  function searchSessions({ q = "", engine = "", project = "", limit = 20, warmIndex = true } = {}) {
    const cleanQ = String(q || "").trim();
    snapshotStore.getSnapshot();
    if (warmIndex && cleanQ && uiDb) {
      const st = uiDb.getTurnIndexStats();
      if (st.totalSessions > 0 && st.indexedSessions === 0) {
        turnIndexer.indexPendingBatch({ maxSessions: 12, maxMs: 250 });
      }
      turnIndexer.schedule();
    }
    const res = collectAll({
      q: cleanQ,
      engineFilter: engine,
      projectFilter: project,
      view: "recent",
      limit: Math.max(1, Math.min(100, Number(limit) || 20)),
    });
    return {
      ...res,
      indexStats: turnIndexer.getStats(),
    };
  }

  function getKnownWorkspaces() {
    const out = new Set();
    for (const r of Array.isArray(config.state?.allowedRoots) ? config.state.allowedRoots : []) {
      const clean = String(r || "").trim();
      if (clean) out.add(path.resolve(clean));
    }
    try {
      const snap = snapshotStore.getSnapshot();
      for (const s of snap.sortedList || []) {
        const c = String(s?.cwd || "").trim();
        if (c) out.add(path.resolve(c));
      }
    } catch {}
    try {
      for (const s of uiDb?.getAllSessions?.() || []) {
        const c = String(s?.cwd || "").trim();
        if (c) out.add(path.resolve(c));
      }
    } catch {}
    return Array.from(out);
  }

  function getSessionSourceInfo(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return null;
    const snap = snapshotStore.getSnapshot();
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    if (!existing) return null;
    const colonIdx = cleanId.indexOf(":");
    const engine = existing.engine || (colonIdx > 0 ? cleanId.slice(0, colonIdx) : "");
    const sid = existing.sessionId || (colonIdx > 0 ? cleanId.slice(colonIdx + 1) : cleanId);
    const fp = resolveSourceFingerprint(homeDir, engine, sid, existing);
    return {
      id: cleanId,
      engine,
      sessionId: sid,
      status: existing.status || "ready",
      activeTaskId: existing.activeTaskId || "",
      cwd: existing.cwd || "",
      sourcePath: fp.sourcePath || "",
      mtimeMs: fp.mtimeMs || 0,
      size: fp.size || 0,
    };
  }

  // The synchronous session snapshot can predate discovery of the desktop
  // server. Opening a read-only conversation should not require agent_list.
  let openCodeProbePending = false;
  let nextOpenCodeProbeAt = 0;
  async function refreshOpenCodeReplyCapability(snap, targetId) {
    const session = snap.byKey.get(targetId);
    const probe = snap.probeMap.get("opencode");
    if (closed || !config.state.allowAgents || !session || session.canReply || session.isSubagent ||
        !probe?.desktopInstalled || openCodeProbePending || Date.now() < nextOpenCodeProbeAt) return;
    const provider = agentHub.providers?.get("opencode");
    if (!provider?.refreshProbe) return;
    openCodeProbePending = true;
    nextOpenCodeProbeAt = Date.now() + 30_000;
    try {
      await provider.refreshProbe({ discoveredOnly: true });
      if (closed || provider.probe().transport !== "opencode_http") return;
      agentHub.probeEngines({ force: true });
      emitChange({ type: "engine_status_changed", engine: "opencode" });
    } catch {
      // Keep the existing read-only view when the desktop is unavailable.
    } finally {
      openCodeProbePending = false;
    }
  }

  function loadSingleSessionDetailWithOverlay(targetId, snap, engines, opts = {}) {
    if (String(targetId).startsWith("opencode:")) void refreshOpenCodeReplyCapability(snap, targetId);
    const isAg = String(targetId || "").startsWith("antigravity:");
    if (isAg) {
      void refreshAntigravityInteraction(targetId);
    }
    const liveAg = isAg ? antigravityLiveCache.get(extractAntigravitySid(targetId)) : null;
    const incomingVer = String(opts?.version || "");
    const hasLiveSigMismatch = Boolean(
      liveAg &&
        Date.now() - liveAg.fetchedAt <= ANTIGRAVITY_LIVE_OVERLAY_MAX_AGE_MS &&
        incomingVer &&
        !incomingVer.endsWith(`|ag:${liveAg.sig}`)
    );
    const effectiveOpts = hasLiveSigMismatch ? { ...opts, version: "" } : opts;
    const res = detailLoader.loadSingleSessionDetail(targetId, snap, effectiveOpts);
    if (res.unchanged) {
      return { unchanged: true, version: res.version, id: res.id, engines };
    }
    return {
      unchanged: false,
      session: applyCustomTitle(applyAntigravityLiveOverlay(res.session)),
      engines,
    };
  }

  function loadMergedSessionDetail(id, opts = {}) {
    const snap = snapshotStore.getSnapshot();
    const engines = formatEngineViews(snap.probes);
    if (opts.rawSegment || !sessionChains) {
      return loadSingleSessionDetailWithOverlay(id, snap, engines, opts);
    }
    const chain = sessionChains.getChainForSession(id);
    if (!chain || !Array.isArray(chain.allSessionKeys) || chain.allSessionKeys.length <= 1) {
      return loadSingleSessionDetailWithOverlay(id, snap, engines, opts);
    }
    const isDesktopFork = isAntigravityDesktopForkChain(chain, snap);
    if (isDesktopFork && normalizeSessionLookupId(id) === normalizeSessionLookupId(chain.headSessionKey)) {
      // 桌面端→CLI 单向分叉：打开老的桌面端原会话时保持 100% 独立，持续实时显示桌面端最新回复
      return loadSingleSessionDetailWithOverlay(id, snap, engines, opts);
    }

    const segmentDetails = [];
    const reqLimit = Math.max(Number(opts.limit) || 15, 15);
    for (let sIdx = 0; sIdx < chain.allSessionKeys.length; sIdx += 1) {
      const segKey = chain.allSessionKeys[sIdx];
      try {
        const segOpts =
          isDesktopFork && sIdx === 0
            ? { ...opts, limit: Math.max(reqLimit, 120), version: "" }
            : { ...opts, version: "" };
        const segRes = loadSingleSessionDetailWithOverlay(segKey, snap, engines, segOpts);
        if (segRes?.session) {
          segmentDetails.push({ key: segKey, session: segRes.session });
        }
      } catch {
        // Segment may still be warming up on disk
      }
    }
    if (segmentDetails.length === 0) {
      return loadSingleSessionDetailWithOverlay(id, snap, engines, opts);
    }

    const mergedTimeline = [];
    const mergedTurns = [];
    const linkByNextKey = new Map(chain.links.map((lk) => [lk.nextSessionKey, lk]));
    for (let i = 0; i < segmentDetails.length; i += 1) {
      const seg = segmentDetails[i];
      const link = linkByNextKey.get(seg.key) || null;
      if (i > 0 && link) {
        mergedTimeline.push({
          kind: "handoff_divider",
          id: `hdiv:${link.handoffId}`,
          seq: `hdiv:${link.seq}`,
          handoffId: link.handoffId,
          shortId: link.shortId,
          fromEngine: link.prevEngine,
          fromSessionKey: link.prevSessionKey,
          toEngine: link.nextEngine,
          toSessionKey: link.nextSessionKey,
          toModel: link.nextModel,
          deliveryMode: link.deliveryMode,
          time: link.createdAt,
        });
      }
      let segItems = Array.isArray(seg.session.timeline) ? seg.session.timeline : [];
      if (isDesktopFork && i === 0 && chain.links[0]) {
        const forkLink = chain.links[0];
        const cutoffMs = Date.parse(forkLink.createdAt || "") || 0;
        if (cutoffMs > 0) {
          segItems = segItems.filter((item) => {
            const itemMs = item?.time ? Date.parse(item.time) : 0;
            return !itemMs || itemMs <= cutoffMs + 2000;
          });
        }
        if (segItems.length === 0) {
          const fallbackSnap = readHandoffSnapshot(forkLink.handoffId, { handoffDir });
          if (Array.isArray(fallbackSnap?.messages) && fallbackSnap.messages.length > 0) {
            segItems = fallbackSnap.messages.map((m, mIdx) => {
              const txt = Array.isArray(m?.content)
                ? m.content.filter((b) => b?.type === "text" && b?.text).map((b) => b.text).join("\n")
                : String(m?.content || "");
              return {
                kind: m?.role === "assistant" ? "assistant" : "user",
                text: txt,
                time: m?.time || "",
                seq: `hof_pre:${mIdx + 1}`,
              };
            });
          }
        }
        if (!opts.before && segItems.length > reqLimit) {
          segItems = segItems.slice(segItems.length - reqLimit);
        }
      }
      let strippedFirst = false;
      for (const item of segItems) {
        if (i > 0 && !strippedFirst && item && item.kind === "user" && typeof item.text === "string") {
          const st = stripLeadingHandoffShortcut(item.text);
          if (st.matched) {
            strippedFirst = true;
            mergedTimeline.push({
              ...item,
              text: st.text,
              handoffShortId: st.shortId,
              segmentKey: seg.key,
            });
            continue;
          }
        }
        mergedTimeline.push({ ...item, segmentKey: seg.key });
      }
      for (const t of Array.isArray(seg.session.turns) ? seg.session.turns : []) {
        mergedTurns.push(t);
      }
    }

    const headSeg = segmentDetails[0].session;
    const tailSeg = segmentDetails[segmentDetails.length - 1].session;
    const compositeVersion = segmentDetails.map((s) => `${s.key}@${s.session.version || ""}`).join("|") + `|links:${chain.links.length}`;
    if (opts.version && opts.version === compositeVersion) {
      return { unchanged: true, version: compositeVersion, id: tailSeg.id || id, engines };
    }
    const mergedSession = applyCustomTitle({
      ...tailSeg,
      id: tailSeg.id || chain.tailSessionKey,
      title: isDesktopFork ? tailSeg.title || headSeg.title : headSeg.title || tailSeg.title,
      timeline: mergedTimeline,
      turns: mergedTurns,
      version: compositeVersion,
      chain: {
        chainId: chain.chainId,
        headSessionKey: chain.headSessionKey,
        tailSessionKey: chain.tailSessionKey,
        activeEngine: tailSeg.engine,
        links: chain.links,
        segments: segmentDetails.map((s) => ({
          id: s.key,
          engine: s.session.engine,
          sessionId: s.session.sessionId,
          title: s.session.title,
          status: s.session.status,
        })),
      },
    });
    return { unchanged: false, session: mergedSession, engines };
  }

  const handoffsInFlight = new Set();

  async function handoffSession(params = {}) {
    const source = normalizeSessionLookupId(params.fromSessionId);
    if (!source) throw new Error("fromSessionId is required.");
    if (handoffsInFlight.has(source)) throw createHandoffError("HANDOFF_IN_PROGRESS", "交接正在进行，请稍候");
    handoffsInFlight.add(source);
    try {
      return await withSessionSendLock(source, () => handoffSessionUnlocked(params));
    } finally {
      handoffsInFlight.delete(source);
    }
  }

  async function handoffSessionUnlocked({
    fromSessionId,
    targetEngine,
    targetModel = "",
    targetEffort = "",
    prompt,
    mode = "",
    requestId = "",
    linkChain = true,
    botContext = null,
  } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanFromId = String(fromSessionId || "").trim();
    const cleanTargetEngine = String(targetEngine || "").trim().toLowerCase();
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanFromId) throw new Error("fromSessionId is required.");
    if (!cleanTargetEngine) throw new Error("targetEngine is required.");
    if (!cleanPrompt) throw new Error("请输入任务内容");

    if (!sessionChains.durableHandoffs) throw createHandoffError("HANDOFF_STORAGE_UNAVAILABLE", "无法保存交接状态，已阻止启动新会话");
    const sourceKey = normalizeSessionLookupId(cleanFromId);
    const cleanRequestId = String(requestId || "").trim().slice(0, 128) || randomUUID();
    const fingerprint = createHash("sha256").update(JSON.stringify([cleanTargetEngine, String(targetModel || ""), String(targetEffort || ""), String(mode || ""), cleanPrompt])).digest("hex");
    function existingResult(record) {
      if (!record) return null;
      if (record.requestId !== cleanRequestId || record.fingerprint !== fingerprint) {
        throw createHandoffError("HANDOFF_CONFLICT", "此会话已有交接记录，请检查交接结果并从最新会话继续");
      }
      if (record.state === "completed" && record.result) return { ...record.result, deduplicated: true };
      throw createHandoffError("HANDOFF_RESULT_UNKNOWN", "交接结果尚未确认，请先检查目标会话，系统不会重复启动");
    }
    const prior = existingResult(sessionChains.getHandoffRequest(sourceKey));
    if (prior) return prior;

    const mergedRes = loadMergedSessionDetail(cleanFromId, { limit: 120 });
    const prevDetail = mergedRes?.session || null;
    const resolvedTarget = resolveSessionTarget(prevDetail?.chain?.tailSessionKey || cleanFromId);
    const prevSession = resolvedTarget.session || prevDetail;
    if (!prevSession) throw new Error("未找到源会话");

    if (normalizeSessionLookupId(prevSession.id || cleanFromId) !== sourceKey) {
      throw createHandoffError("HANDOFF_CONFLICT", "此会话已交接，请从最新会话继续");
    }
    const sourceEngine = String(prevSession.engine || "").toLowerCase();
    const sourceSid = String(prevSession.sessionId || "").trim();
    if (sourceEngine !== "antigravity" || !sourceSid || isAcpBackedAntigravity(prevSession)) {
      throw createHandoffError("HANDOFF_SOURCE_UNVERIFIED", "无法确认当前引擎会话已空闲，已阻止交接");
    }
    async function assertSourceIdle() {
      let sourceLive;
      let sourceDetail;
      try {
        const provider = agentHub?.providers?.get?.("antigravity");
        if (typeof provider?.getAllLiveStatuses !== "function" || typeof provider?.getLiveInteraction !== "function") throw new Error("unavailable");
        const status = await provider.getAllLiveStatuses({ maxDetailProbes: 12 });
        sourceLive = status?.bySessionId instanceof Map ? status.bySessionId.get(sourceSid) : null;
        sourceDetail = await provider.getLiveInteraction(sourceSid);
      } catch {
        throw createHandoffError("HANDOFF_SOURCE_UNVERIFIED", "无法确认源会话状态，已阻止交接");
      }
      const activeTasks = agentHub?.store?.listTasks?.({ limit: 500 }) || [];
      const taskActive = activeTasks.some((task) => {
        const sameSource = (String(task.engine || "").toLowerCase() === sourceEngine && String(task.sessionId || "") === sourceSid) ||
          String(task.targetAgent || "").toLowerCase() === `${sourceEngine}:${sourceSid}`.toLowerCase();
        return sameSource && ["working", "input_required", "waiting_user", "queued", "running"].includes(String(task.status || "").toLowerCase());
      });
      if (!sourceLive || sourceLive.idle !== true || sourceLive.running || sourceLive.waiting ||
          !sourceDetail || String(sourceDetail.sessionId || "") !== sourceSid ||
          !/^(?:CASCADE_RUN_STATUS_)?(?:IDLE|COMPLETED|DONE)$/i.test(String(sourceDetail.runStatus || "")) ||
          sourceDetail.idle !== true || sourceDetail.running || sourceDetail.waiting ||
          !Array.isArray(sourceDetail.activeBackgroundTasks) || sourceDetail.activeBackgroundTasks.length > 0 ||
          !Array.isArray(sourceDetail.pendingSubagentIds) || sourceDetail.pendingSubagentIds.length > 0 || taskActive) {
        throw createHandoffError("HANDOFF_SOURCE_BUSY", "源会话仍在执行、等待处理或状态未知，已阻止交接");
      }
    }
    await assertSourceIdle();

    const prevKey = prevSession.id || cleanFromId;
    const prevEngine = prevSession.engine || (prevKey.includes(":") ? prevKey.split(":", 1)[0] : "");
    const prevSid = prevSession.sessionId || (prevKey.includes(":") ? prevKey.slice(prevKey.indexOf(":") + 1) : prevKey);
    const engines = resolvedTarget.engines || [];
    const targetProbe = engines.find((e) => String(e.engine || "").toLowerCase() === cleanTargetEngine) || null;
    const useHook = supportsProtocolContextHook(cleanTargetEngine, targetProbe);
    const deliveryMode = useHook ? "hook" : "shortcut";
    const existingChain = sessionChains.getChainForSession(prevKey);
    const resolvedCwd = prevSession.cwd || config.state.allowedRoots?.[0] || process.cwd();

    const { snapshot, handoffId, shortId, jsonPath, mdPath } = await createHandoffSnapshotAsync({
      handoffDir,
      fromSession: { ...prevSession, cwd: resolvedCwd },
      detail: prevDetail ? { ...prevDetail, cwd: prevDetail.cwd || resolvedCwd } : { ...prevSession, cwd: resolvedCwd },
      targetEngine: cleanTargetEngine,
      targetModel: String(targetModel || "").trim(),
      deliveryMode,
      chainId: existingChain?.chainId || "",
    });

    const cleanModel = String(targetModel || "").trim();
    const cleanEffort = normalizeEffortToken(targetEffort);
    const cleanMode = String(mode || "").trim();
    const dispatchedPrompt = useHook ? cleanPrompt : formatNativeShortcutPrompt(shortId, cleanPrompt);

    events.emit("change", {
      type: "session_handoff_progress",
      fromSessionKey: prevKey,
      targetEngine: cleanTargetEngine,
      targetModel: cleanModel,
      handoffId,
      shortId,
      deliveryMode,
      stage: "starting_engine",
      pairCount: snapshot.pairCount,
      time: new Date().toISOString(),
    });

    const dispatchArgs = {
      engine: cleanTargetEngine,
      prompt: dispatchedPrompt,
      cwd: resolvedCwd,
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      ...(cleanMode ? { mode: cleanMode } : {}),
      ...(botContext ? { botContext } : {}),
      ...(useHook
        ? {
            contextBlocks: buildAcpHandoffPromptBlocks(snapshot, cleanPrompt),
            handoffMeta: { handoffId, shortId, jsonPath, mdPath },
          }
        : {}),
      new_session: true,
      title: prevSession.title || summarizeTitle(cleanPrompt, "续聊会话"),
      from_agent: "web-ui-handoff",
    };

    await assertSourceIdle();
    const claim = sessionChains.claimHandoff(sourceKey, cleanRequestId, fingerprint);
    if (!claim.claimed) return existingResult(claim.request);
    const res = await agentHub.dispatchTask(dispatchArgs);
    const task = res?.task || {};
    const nextSid = String(task.sessionId || task.taskId || `${Date.now()}`);
    const nextEngine = String(task.engine || cleanTargetEngine);
    const nextSessionKey = task.sessionId ? `${nextEngine}:${nextSid}` : `task:${task.taskId}`;

    let chain = null;
    let link = null;
    let mergedSession = null;
    if (linkChain) {
      const appended = sessionChains.appendLink({
        chainId: existingChain?.chainId || "",
        prevEngine,
        prevSessionId: prevSid,
        prevSessionKey: prevKey,
        nextEngine,
        nextSessionId: nextSid,
        nextSessionKey,
        nextModel: cleanModel,
        handoffId,
        shortId,
        deliveryMode,
        cwd: resolvedCwd,
      });
      chain = appended.chain;
      link = appended.link;

      emitChange({
        type: "session_chain_updated",
        chainId: chain?.chainId || "",
        prevSessionKey: prevKey,
        nextSessionKey,
        handoffId,
        shortId,
      });

      try {
        mergedSession = loadMergedSessionDetail(nextSessionKey, { limit: 120 })?.session || null;
      } catch {
        mergedSession = null;
      }
    }

    const result = {
      ok: true,
      safetyBoundary: {
        sessionIdleVerified: true,
        detachedProcessesVerified: false,
        exclusiveOwnershipVerified: false,
      },
      chain,
      link,
      handoff: {
        handoffId,
        shortId,
        shortcut: `@handoff/${shortId}`,
        deliveryMode,
        jsonPath,
        mdPath,
        pairCount: snapshot.pairCount,
      },
      dispatchedPrompt,
      nextSessionKey,
      nextEngine,
      nextModel: cleanModel,
      task,
      ...(mergedSession ? { session: mergedSession } : {}),
    };
    sessionChains.completeHandoff(sourceKey, cleanRequestId, result);
    return result;
  }

  async function prewarmEngine({ engine = "", cwd = "" } = {}) {
    if (!config.state.allowAgents) return { ok: false, warmed: false };
    const cleanEngine = String(engine || "").trim().toLowerCase();
    if (!cleanEngine || typeof agentHub?.prewarmEngine !== "function") {
      return { ok: true, warmed: false };
    }
    return await agentHub.prewarmEngine(cleanEngine, { cwd: String(cwd || "").trim() });
  }

  async function launchEngine({ engine = "", cwd = "", waitReadyMs = 7000 } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanEngine = String(engine || "").trim().toLowerCase();
    if (!cleanEngine || typeof agentHub?.launchEngine !== "function") {
      throw new Error("不支持启动该智能体引擎");
    }
    let resolvedCwd = "";
    if (cwd) {
      try {
        resolvedCwd = await config.resolveAllowedPath(String(cwd).trim(), { mustExist: true });
      } catch {
        resolvedCwd = "";
      }
    }
    const res = await agentHub.launchEngine(cleanEngine, {
      cwd: resolvedCwd,
      waitReadyMs,
    });
    snapshotStore.invalidateSnapshot({ refreshProbes: true });
    const snap = snapshotStore.getSnapshot();
    const engines = formatEngineViews(snap.probes || []);
    const matchedEngine = engines.find((e) => e.engine === (res.engine || cleanEngine)) || null;
    return {
      ...res,
      engineMeta: matchedEngine,
      engines,
    };
  }

  async function stopEngine({ engine = "", waitStopMs = 4000 } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanEngine = String(engine || "").trim().toLowerCase();
    if (!cleanEngine || typeof agentHub?.stopEngine !== "function") {
      throw new Error("不支持关闭该智能体引擎");
    }
    const res = await agentHub.stopEngine(cleanEngine, {
      reason: "manual",
      waitStopMs,
    });
    snapshotStore.invalidateSnapshot({ refreshProbes: true });
    const snap = snapshotStore.getSnapshot();
    const engines = formatEngineViews(snap.probes || []);
    const matchedEngine = engines.find((e) => e.engine === (res.engine || cleanEngine)) || null;
    return {
      ...res,
      engineMeta: matchedEngine,
      engines,
    };
  }

  return {
    events,
    uiDb,
    sessionChains,
    handoffDir,
    readHandoffSnapshot: (ref) => readHandoffSnapshot(ref, { handoffDir }),
    turnIndexer,
    getTurnIndexStats: turnIndexer.getStats,
    hasActiveSessions: () => {
      // The desktop supervisor subscribes even before a session view exists.
      if (snapshotStore.hasSnapshotCache()) void refreshAntigravityAllLiveStatuses({ force: false });
      return snapshotStore.hasActiveSessions();
    },
    ensureFreshLiveStatuses,
    refreshAntigravityAllLiveStatuses,
    listSessions: (opts) => collectAll(opts),
    searchSessions,
    getSessionDetail: loadMergedSessionDetail,
    refreshAntigravityInteraction,
    shouldAwaitAntigravityInteraction,
    getAntigravityPermissionSettings,
    updateAntigravityPermissionSettings,
    getPermissionMode,
    setPermissionMode,
    getSessionStepDetail: (id, stepId) => {
      const direct = detailLoader.getSessionStepDetail(id, stepId);
      if (direct) return direct;
      const chain = sessionChains?.getChainForSession?.(id);
      if (chain && Array.isArray(chain.allSessionKeys) && chain.allSessionKeys.length > 1) {
        for (const segKey of chain.allSessionKeys) {
          if (!segKey || segKey === id) continue;
          const hit = detailLoader.getSessionStepDetail(segKey, stepId);
          if (hit) return { ...hit, sessionId: id };
        }
      }
      return null;
    },
    resolveSessionTarget,
    listWorkroomSessions,
    getKnownWorkspaces,
    getSessionSourceInfo,
    getQuotaOverview,
    getQuotaCached,
    getModelsCatalog,
    getModelsCatalogSync,
    createProject,
    createNewSession,
    handoffSession,
    prewarmEngine,
    launchEngine,
    stopEngine,
    sendToSession,
    steerQueuedItem,
    getRunningSendMode,
    setRunningSendMode,
    getAgentIdleStopMinutes,
    setAgentIdleStopMinutes,
    renameSession,
    setSessionPinned,
    setSessionArchived,
    removeQueuedItem,
    clearQueue,
    reportVerifiedTaskResult,
    stopSession,
    respondToPermission,
    close,
  };
}
