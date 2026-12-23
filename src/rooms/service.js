import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { TERMINAL_TASK_STATUSES } from "../agents/store.js";
import {
  WORKFLOW_PRESETS,
  buildWorkflowPresetInstruction,
  normalizeWorkflowPresetId,
  parseSlashPresetCommand,
} from "../agents/workflow-presets.js";
import { openUiDb } from "../ui/ui-db.js";
import {
  DEFAULT_CHAIN_HARD_LIMIT,
  DEFAULT_CHAIN_SOFT_LIMIT,
  buildArbitrationPrompt,
  computeDispatchHash,
  evaluateChainBudget,
  parseArbitrationVerdict,
  selectBypassArbiter,
} from "./arbitration.js";
import { HUMAN_MEMBER_ROLES, buildRoomAnchorUri, isHumanMember, normalizeRoomAlias, parseRoomAnchorUri } from "./db.js";
import {
  BUILTIN_TRIGGER_KEYS,
  TRIGGER_TYPES,
  buildDefaultRoomTriggers,
  deliverOutboundWebhook,
  evaluateScheduleProbe,
  matchKeywordRegexSlash,
  matchMentionOrMasterTrigger,
  matchTaskLifecycleTrigger,
  parseMessageMentions,
  verifyInboundWebhook,
} from "./triggers.js";

function summarizeLine(raw, maxLen = 160) {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}...` : clean;
}

function escapeRegExp(raw) {
  return String(raw || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function stripInternalPolicyTokens(rawText, knownAckToken = "") {
  let text = String(rawText || "");
  if (!text) return "";
  text = text.replace(/\[POLICY_ACK(?:ED)?(?:\s*[^\]]*)?\]/gi, "");
  const exactToken = String(knownAckToken || "").trim();
  if (exactToken) {
    const escaped = escapeRegExp(exactToken);
    text = text.replace(new RegExp("`?" + escaped + "`?", "gi"), "");
  }
  text = text.replace(/`?\bpolicy-ack-[a-z0-9_-]{4,64}\b`?/gi, "");
  text = text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;!?。，；！？:：])/g, "$1")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

const SHORT_ROOM_POST_ACK_RE =
  /^(?:ok|okay|done|sent|posted|replied|confirmed|completed|finished|alldone|完成|已完成|搞定|已搞定|已发送|已发|已发群|已回复|已通知|已推送|已同步|收到|好的)$/i;

const ROOM_POST_META_ACK_PATTERNS = [
  /(?:已(?:经)?(?:在|向|往|给)?(?:群聊|群里|该群|本群|房间)|已通过\s*`?room_post`?|已调用\s*`?room_post`?|已使用\s*`?agent_notify`?).{0,40}(?:发送|发了|发出|推送|同步|回复|贴出|发过)/i,
  /(?:发送|推送|回复|发到|发至|贴到).{0,24}(?:群聊|群里|该群|本群|房间|room[_\s-]?post|seq[:\uff1a\s]*\d+)/i,
  /\b(?:posted|sent|replied|pushed|delivered)\b.{0,40}\b(?:to\s+(?:the\s+)?room|via\s+`?room_post`?|via\s+`?agent_notify`?|seq[:\s]*\d+)\b/i,
  /\broom_post\b.{0,40}\b(?:succeeded|completed|done|sent|posted|ok)\b/i,
];

function normalizeRoomDedupeText(raw) {
  return String(raw || "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .toLowerCase();
}

function computeBigramDice(a, b) {
  if (!a || !b || a.length < 2 || b.length < 2) return 0;
  const counts = new Map();
  let totalA = 0;
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) || 0) + 1);
    totalA += 1;
  }
  let overlap = 0;
  let totalB = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    totalB += 1;
    const rem = counts.get(bg) || 0;
    if (rem > 0) {
      counts.set(bg, rem - 1);
      overlap += 1;
    }
  }
  return totalA + totalB > 0 ? (2 * overlap) / (totalA + totalB) : 0;
}

export function shouldSuppressTerminalPostAfterRoomPost(resultText, toolPosts = []) {
  if (!Array.isArray(toolPosts) || toolPosts.length === 0) return false;
  const cleanResult = String(resultText || "").trim();
  if (!cleanResult) return true;
  const normResult = normalizeRoomDedupeText(cleanResult);
  if (!normResult) return true;
  if (normResult.length <= 24 && SHORT_ROOM_POST_ACK_RE.test(normResult)) {
    return true;
  }
  if (cleanResult.length <= 220 && ROOM_POST_META_ACK_PATTERNS.some((re) => re.test(cleanResult))) {
    return true;
  }
  if (
    cleanResult.length <= 160 &&
    /\bseq[:\uff1a\s]*\d+\b/i.test(cleanResult) &&
    /(?:发送|回复|消息|群|room|post|sent|posted)/i.test(cleanResult)
  ) {
    return true;
  }
  for (const post of toolPosts) {
    const normPost = normalizeRoomDedupeText(post?.content || "");
    if (!normPost) continue;
    if (normResult === normPost) return true;
    if (normPost.length >= 8 && normPost.includes(normResult)) return true;
    if (normPost.length >= 12 && normResult.includes(normPost) && normResult.length <= normPost.length * 1.25 + 24) {
      return true;
    }
    if (normResult.length >= 16 && normPost.length >= 16 && computeBigramDice(normResult, normPost) >= 0.78) {
      return true;
    }
  }
  return false;
}

function normalizeRoomStringList(rawList, { maxItems = 8, lowerCase = false } = {}) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const val = String(item || "").trim();
    if (!val) continue;
    const normalized = lowerCase ? val.toLowerCase() : val;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeStoredRoomAttachment(rec) {
  if (!rec || typeof rec !== "object") return null;
  const id = String(rec.id || "").trim();
  const pathVal = String(rec.path || "").trim();
  const url = String(
    rec.previewUrl || rec.url || (id ? `/api/ui/attachments/file?id=${encodeURIComponent(id)}` : "")
  ).trim();
  if (!pathVal && !url) return null;
  const name = String(rec.name || "attachment").trim() || "attachment";
  const mimeType = String(rec.mimeType || "application/octet-stream").trim();
  const kind = String(rec.kind || (mimeType.startsWith("image/") ? "image" : "file")).trim() || "file";
  const size = Number(rec.size || 0);
  return {
    ...(id ? { id } : {}),
    name,
    kind,
    mimeType,
    ...(pathVal ? { path: pathVal } : {}),
    ...(url ? { url } : {}),
    ...(Number.isFinite(size) && size > 0 ? { size: Math.round(size) } : {}),
  };
}

const FALLBACK_ROOM_CAPABILITY_PROMPTS = {
  web_search: "Web Search: Use built-in web search / online lookup to verify up-to-date information before answering.",
  image_gen: "Image Generation: Use your built-in image generation / visual creation capability to produce the requested image.",
  code_review: "Code Review: Perform a thorough review focusing on correctness, edge cases, regressions, and security.",
  plan_mode: "Deep Plan: Analyze requirements and outline a clear, step-by-step execution plan before making changes.",
  browser_task: "Browser Automation: Use the browser capability to inspect or interact with the live web page directly.",
};

function buildFallbackEnhancedRoomPrompt({
  prompt = "",
  skills = [],
  capabilities = [],
  presets = [],
  profileArg = "",
  forwardedSkills = [],
  goalMode = false,
  attachments = [],
  snippets = [],
} = {}) {
  const basePrompt = String(prompt || "").trim();
  const cleanAttachments = Array.isArray(attachments) ? attachments.filter((a) => a && a.path) : [];
  const cleanSnippets = Array.isArray(snippets)
    ? snippets
        .map((s, idx) => ({
          title: String(s?.title || `Snippet ${idx + 1}`).trim(),
          content: String(s?.content || "").trim(),
        }))
        .filter((s) => s.content)
        .slice(0, 8)
    : [];
  const parts = [];
  const presetBlock = buildWorkflowPresetInstruction({
    presets: Array.isArray(presets) ? presets : [],
    profileArg,
    forwardedSkills,
  });
  if (presetBlock) parts.push(presetBlock);
  if (goalMode) {
    parts.push(
      "[GOAL MODE]\nWork continuously toward the user's goal: plan, implement, verify with real checks, fix blockers on your own, and summarize concrete verified results before stopping."
    );
  }
  if (Array.isArray(capabilities) && capabilities.length > 0) {
    const capLines = capabilities
      .map((k) => FALLBACK_ROOM_CAPABILITY_PROMPTS[String(k || "").trim().toLowerCase()])
      .filter(Boolean)
      .map((line) => `- ${line}`);
    if (capLines.length > 0) {
      parts.push(`[QUICK CAPABILITIES]\nPrioritize the following requested platform capabilities:\n${capLines.join("\n")}`);
    }
  }
  if (Array.isArray(skills) && skills.length > 0) {
    const refs = skills.slice(0, 8).map((s) => `- ${s}`);
    if (refs.length > 0) {
      parts.push(`[SKILL REFERENCES]\nRead and follow the referenced SKILL.md instructions before acting:\n${refs.join("\n")}`);
    }
  }
  if (cleanAttachments.length > 0) {
    const attLines = cleanAttachments.map((a) => {
      const cleanPath = String(a.path || "").trim().replace(/^["'`]+|["'`]+$/g, "");
      const kb = a.size ? `${Math.max(0.1, a.size / 1024).toFixed(1)} KB` : "";
      const meta = [a.mimeType || a.kind, kb].filter(Boolean).join(", ");
      const rel = a.relativePath ? ` [${a.relativePath}]` : "";
      return `- ${a.name}${meta ? ` (${meta})` : ""}${rel}\n  ${cleanPath}`;
    });
    parts.push(
      `[ATTACHED FILES]\nInspect or read the following attached files/images using read_file at their exact paths:\n${attLines.join("\n")}`
    );
  }
  for (const sn of cleanSnippets) {
    parts.push(`[PASTED SNIPPET: ${sn.title}]\n${sn.content}`);
  }
  if (basePrompt) parts.push(basePrompt);
  return parts.join("\n\n");
}

export function createRoomService({
  uiDb = null,
  localWorkrooms = false,
  config = null,
  agentHub = null,
  peerGateway = null,
  peerStore = null,
  sessionCtl = null,
  attachmentStore = null,
  buildEnhancedPrompt = null,
  resolveInlineSkills = null,
  audit = null,
  onEvent = null,
  fetchFn = globalThis.fetch,
  execProbeFn = undefined,
  enableScheduleTimer = true,
  scheduleTickMs = 15_000,
  remoteTaskPollMs = 2000,
  remoteTaskMaxPollFailures = 60,
  getBotStore = null,
  getExternalBotAdapter = null,
  getExternalAuthority = null,
} = {}) {
  let activeDb = uiDb?.rooms ? uiDb : null;
  let ownsDb = false;
  if (!activeDb) {
    activeDb = openUiDb(":memory:");
    ownsDb = true;
  }
  const repo = activeDb.rooms;

  const taskBindings = new Map();
  const handledTerminalTasks = new Set();
  const scheduleLastRunMs = new Map();
  let closed = false;
  let scheduleTimer = null;
  let remoteTaskPollTimer = null;
  let remoteTaskPollInFlight = false;
  let loadedExternalAdapter = null;
  async function resolveExternalBotAdapter() {
    if (loadedExternalAdapter) return loadedExternalAdapter;
    if (typeof getExternalBotAdapter !== "function") return null;
    loadedExternalAdapter = await getExternalBotAdapter();
    return loadedExternalAdapter;
  }
  function disableExternalBotMembersInAuthority(roomId, members = []) {
    const ext = members.filter((m) => m && m.botId && m.engine === "external");
    if (!ext.length) return;
    const apply = (adapter) => {
      for (const m of ext) {
        try { adapter?.setMember?.({ roomId, botId: m.botId, memberId: m.id, alias: m.alias, enabled: false }); } catch {}
      }
    };
    if (loadedExternalAdapter) apply(loadedExternalAdapter);
    else if (typeof getExternalBotAdapter === "function") void resolveExternalBotAdapter().then(apply).catch(() => {});
  }

  function emit(ev) {
    if (closed || typeof onEvent !== "function") return;
    try {
      onEvent({ ...ev, time: new Date().toISOString() });
    } catch {}
  }

  function getSelfDeviceInfo() {
    const selfInfo = peerStore?.getSelfInfo?.() || peerGateway?.getSelfDeviceInfo?.() || null;
    return {
      deviceId: String(selfInfo?.deviceId || config?.state?.deviceId || "local"),
      deviceLabel: String(selfInfo?.displayName || config?.state?.serverName || "Local"),
    };
  }

  function requireAgentDispatchEnabled() {
    if (config?.state?.allowAgents === false) {
      throw new Error("ALLOW_AGENTS is disabled in LocalMCP settings.");
    }
  }

  function resolveDeviceLabel(deviceId, fallback = "") {
    const self = getSelfDeviceInfo();
    const clean = String(deviceId || "").trim();
    if (!clean || clean === self.deviceId) return self.deviceLabel;
    const peer = peerStore?.getPeer?.(clean) || peerGateway?.listPeers?.()?.find((p) => p.deviceId === clean) || null;
    return String(peer?.alias || peer?.hostname || fallback || clean);
  }

  const MAX_ANNOUNCEMENT_ENVELOPE_CHARS = 1200;

  function getOwnerProfile() {
    return repo.getOwnerProfile();
  }

  function saveOwnerProfile(patch = {}) {
    const profile = repo.saveOwnerProfile(patch);
    // Propagate displayName update to existing human owner members that belong to this ownerId
    if (patch.displayName !== undefined) {
      for (const room of repo.listRooms()) {
        const members = repo.listMembers(room.id);
        const ownMember = members.find((m) => isHumanMember(m) && (m.ownerId === profile.ownerId || m.role === "owner"));
        if (ownMember) {
          repo.updateMember(ownMember.id, { displayName: profile.displayName });
        }
      }
    }
    emit({ type: "room_profile_updated", profile });
    return profile;
  }

  function ensureRoomOwnerMember(roomId, preloadedMembers = null) {
    const room = repo.getRoom(roomId);
    if (!room) return preloadedMembers || [];
    const members = Array.isArray(preloadedMembers) ? preloadedMembers : repo.listMembers(room.id);
    const profile = repo.getOwnerProfile();
    const existingOwner = members.find(
      (m) => isHumanMember(m) && (m.role === "owner" || (profile.ownerId && m.ownerId === profile.ownerId))
    );
    if (existingOwner) {
      if (!room.ownerId && profile.ownerId) {
        repo.updateRoom(room.id, { ownerId: profile.ownerId });
      }
      return members;
    }
    const createdOwner = repo.addMember({
      roomId: room.id,
      alias: profile.alias || "me",
      displayName: profile.displayName || "",
      nickname: "",
      ownerId: profile.ownerId,
      kind: "human",
      role: "owner",
      deviceId: "",
      deviceLabel: "",
      engine: "",
      status: "ready",
      policyAcked: true,
    });
    if (!room.ownerId && profile.ownerId) {
      repo.updateRoom(room.id, { ownerId: profile.ownerId });
    }
    return [createdOwner, ...members];
  }

  function resolveActorMember(roomId, actorMemberId = "") {
    const members = ensureRoomOwnerMember(roomId);
    const cleanActor = String(actorMemberId || "").trim();
    if (cleanActor) {
      const explicit = members.find((m) => m.id === cleanActor);
      if (explicit) return explicit;
    }
    const profile = repo.getOwnerProfile();
    return (
      members.find((m) => isHumanMember(m) && m.ownerId === profile.ownerId) ||
      members.find((m) => isHumanMember(m) && m.role === "owner") ||
      null
    );
  }

  function assertRoomManagePermission(room, actorMemberId = "", { ownerOnly = false } = {}) {
    const actor = resolveActorMember(room.id, actorMemberId);
    if (!actor || !isHumanMember(actor)) {
      throw new Error("Only human group managers can perform this action.");
    }
    if (ownerOnly && actor.role !== "owner") {
      throw new Error("Only the group owner can perform this action.");
    }
    if (!ownerOnly && actor.role !== "owner" && actor.role !== "admin") {
      throw new Error("Only group owner or admins can manage this room.");
    }
    return actor;
  }

  function enrichRoomSummary(room, preloaded = null) {
    if (!room) return null;
    const self = getSelfDeviceInfo();
    const ownerProfile = repo.getOwnerProfile();
    const rawMembers = preloaded?.members ?? repo.listMembers(room.id);
    const members = ensureRoomOwnerMember(room.id, rawMembers);
    const triggers = preloaded?.triggers ?? repo.listTriggers(room.id);
    let lastMessage = null;
    if (preloaded && Object.prototype.hasOwnProperty.call(preloaded, "lastMessage")) {
      lastMessage = preloaded.lastMessage || null;
    } else {
      const recentMsgs = repo.listMessages(room.id, { limit: 1 });
      lastMessage = recentMsgs[recentMsgs.length - 1] || null;
    }
    const aiMembers = members.filter((m) => !isHumanMember(m));
    const humanMembers = members.filter((m) => isHumanMember(m));
    const masterMember =
      aiMembers.find((m) => m.id === room.masterMemberId) ||
      aiMembers.find((m) => m.role === "master") ||
      aiMembers[0] ||
      null;
    const ownerMember =
      humanMembers.find((m) => m.role === "owner") ||
      humanMembers.find((m) => m.ownerId === ownerProfile.ownerId) ||
      humanMembers[0] ||
      null;
    const selfMember =
      humanMembers.find((m) => m.ownerId === ownerProfile.ownerId) ||
      ownerMember ||
      null;
    const deviceIds = new Set(aiMembers.map((m) => m.deviceId || self.deviceId));
    const deviceCount = Math.max(deviceIds.size, aiMembers.length > 0 ? 1 : 0);
    const runningCount = aiMembers.filter((m) => m.status === "running" || m.status === "waiting").length;
    const activeChain =
      preloaded && Object.prototype.hasOwnProperty.call(preloaded, "activeChain")
        ? preloaded.activeChain || null
        : room.activeChainId
        ? repo.getChain(room.activeChainId)
        : null;
    const selfRole = selfMember?.role || "owner";

    return {
      ...room,
      memberCount: members.length,
      botCount: aiMembers.length,
      humanCount: humanMembers.length,
      deviceCount,
      runningCount,
      telemetryBadge: `[${deviceCount} DEV · ${aiMembers.length} BOT]`,
      masterMemberId: masterMember?.id || "",
      masterAlias: masterMember?.alias || "",
      masterDisplayName: masterMember?.displayName || "",
      masterEngine: masterMember?.engine || "",
      masterDeviceLabel: masterMember?.deviceLabel || "",
      ownerMemberId: ownerMember?.id || "",
      selfMemberId: selfMember?.id || "",
      selfRole,
      selfNickname: selfMember?.nickname || selfMember?.displayName || ownerProfile.displayName || "",
      canManageRoom: selfRole === "owner" || selfRole === "admin",
      isRoomOwner: selfRole === "owner",
      adminCount: humanMembers.filter((m) => m.role === "admin").length,
      triggerCount: triggers.length,
      enabledTriggerCount: triggers.filter((t) => t.enabled).length,
      activeChain: activeChain
        ? {
            chainId: activeChain.chainId,
            stepCount: activeChain.stepCount,
            softLimit: activeChain.softLimit,
            hardLimit: activeChain.hardLimit,
            status: activeChain.status,
            lastVerdict: activeChain.lastVerdict,
          }
        : null,
      lastMessage: lastMessage
        ? {
            seq: lastMessage.seq,
            anchorUri: lastMessage.anchorUri,
            senderAlias: lastMessage.senderAlias,
            senderKind: lastMessage.senderKind,
            kind: lastMessage.kind,
            summary: lastMessage.summary,
            createdAt: lastMessage.createdAt,
          }
        : null,
    };
  }

  function listRooms() {
    const rooms = repo.listRooms();
    if (rooms.length === 0) return [];
    if (typeof repo.listRoomSummariesBatch === "function") {
      const batch = repo.listRoomSummariesBatch(rooms);
      return rooms.map((room) =>
        enrichRoomSummary(room, {
          members: batch.membersByRoom.get(room.id) || [],
          triggers: batch.triggersByRoom.get(room.id) || [],
          lastMessage: batch.lastMessageByRoom.get(room.id) || null,
          activeChain: room.activeChainId ? batch.chainsById.get(room.activeChainId) || null : null,
        })
      );
    }
    return rooms.map((room) => enrichRoomSummary(room));
  }

  function getRoomDetail(roomId, { limit = 100 } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const members = ensureRoomOwnerMember(room.id);
    const messages = repo.listMessages(room.id, { limit });
    const triggers = repo.listTriggers(room.id);
    const activeChains = repo.listActiveChains(room.id);
    const activeChain = room.activeChainId
      ? activeChains.find((c) => c.chainId === room.activeChainId) || repo.getChain(room.activeChainId)
      : null;
    return {
      room: enrichRoomSummary(repo.getRoom(room.id) || room, {
        members,
        triggers,
        lastMessage: messages[messages.length - 1] || null,
        activeChain,
      }),
      members,
      messages,
      triggers,
      activeChains,
      ownerProfile: repo.getOwnerProfile(),
    };
  }

  function originalMember(input) {
    const key = String(input.sessionKey || "").trim();
    const { deviceId } = getSelfDeviceInfo();
    if (!/^(codex|opencode):[^:\s]+$/.test(key) || (input.deviceId && input.deviceId !== deviceId) ||
        input.botId || input.templateId || input.kind === "human" || input.memberOrigin === "external_contact") {
      throw new Error("Choose a local Codex or OpenCode conversation.");
    }
    const s = sessionCtl?.listWorkroomSessions?.().find((item) => item.id === key);
    if (!s || s.id !== key || s.engine + ":" + s.sessionId !== key || !s.cwd ||
        s.archived || s.isSubagent || s.parentSessionId || s.status === "deleted" ||
        config?.state?.disabledSessionEngines?.includes(s.engine) ||
        (input.cwd && path.resolve(input.cwd) !== path.resolve(s.cwd)) ||
        (input.sessionId && input.sessionId !== s.sessionId) || (input.engine && input.engine !== s.engine)) {
      throw new Error("The original conversation or its project has changed. Select it again.");
    }
    return {
      sessionKey: key, sessionId: s.sessionId, engine: s.engine, cwd: s.cwd, deviceId,
      alias: input.alias || s.engine, displayName: input.displayName || s.title || s.engine,
      role: input.role === "master" ? "master" : "worker",
    };
  }

  function createRoom({
    title,
    mode = "locked_master",
    orchestratorOnly = false,
    chainSoftLimit = DEFAULT_CHAIN_SOFT_LIMIT,
    chainHardLimit = DEFAULT_CHAIN_HARD_LIMIT,
    cwd = "",
    announcement = "",
    managePolicy = {},
    hostDeviceId = "",
    roomOrigin = "local",
    members = [],
  } = {}) {
    if (localWorkrooms) {
      requireAgentDispatchEnabled();
      if (!Array.isArray(members) || !members.length) throw new Error("Choose at least one original conversation.");
      members = members.map(originalMember);
      if (new Set(members.map((m) => m.sessionKey)).size !== members.length) {
        throw new Error("Each original conversation can only join once.");
      }
      mode = "open_mention";
      roomOrigin = "local";
      hostDeviceId = getSelfDeviceInfo().deviceId;
      cwd = "";
    }
    const ownerProfile = repo.getOwnerProfile();
    const self = getSelfDeviceInfo();
    const cleanHostId = String(hostDeviceId || "").trim() || self.deviceId;
    const safeRoomOrigin =
      String(roomOrigin || "").trim() === "external" || (hostDeviceId && hostDeviceId !== self.deviceId)
        ? "external"
        : "local";
    const room = repo.createRoom({
      title,
      mode,
      orchestratorOnly,
      chainSoftLimit,
      chainHardLimit,
      cwd,
      announcement,
      managePolicy,
      ownerId: ownerProfile.ownerId,
      hostDeviceId: cleanHostId,
      roomOrigin: safeRoomOrigin,
    });
    ensureRoomOwnerMember(room.id, []);
    const defaults = buildDefaultRoomTriggers(room.id, {
      softLimit: room.chainSoftLimit,
      hardLimit: room.chainHardLimit,
    });
    for (const trg of defaults) {
      repo.createTrigger(trg);
    }
    for (const m of Array.isArray(members) ? members : []) {
      if (m && m.kind === "human") {
        addHumanMember(room.id, m);
      } else {
        bindExistingSessionMember(room.id, m);
      }
    }
    const detail = getRoomDetail(room.id);
    emit({ type: "room_updated", roomId: room.id, action: "created" });
    return detail;
  }

  function updateRoom(roomId, patch = {}, { actorMemberId = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const isMetaChange =
      patch.title !== undefined ||
      patch.announcement !== undefined ||
      patch.cwd !== undefined;
    const isAdminOnlyChange =
      patch.masterMemberId !== undefined ||
      patch.orchestratorOnly !== undefined ||
      patch.managePolicy !== undefined ||
      patch.mode !== undefined ||
      patch.chainSoftLimit !== undefined ||
      patch.chainHardLimit !== undefined;
    if (isAdminOnlyChange) {
      assertRoomManagePermission(room, actorMemberId || patch.actorMemberId || "", { ownerOnly: false });
    } else if (isMetaChange && room.managePolicy?.onlyManagersEditMeta) {
      assertRoomManagePermission(room, actorMemberId || patch.actorMemberId || "", { ownerOnly: false });
    }

    const nextPatch = { ...patch };
    delete nextPatch.actorMemberId;
    if (patch.masterMemberId !== undefined) {
      const targetId = String(patch.masterMemberId || "").trim();
      const members = repo.listMembers(room.id).filter((m) => !isHumanMember(m));
      const target = members.find((m) => m.id === targetId || m.alias.toLowerCase() === targetId.toLowerCase());
      if (!target && targetId) {
        throw new Error("Only an AI member can be assigned as room master.");
      }
      if (target && target.memberOrigin === "external_contact") {
        throw new Error("External contact cannot be assigned as room master or owner.");
      }
      if (target) {
        nextPatch.masterMemberId = target.id;
        for (const m of members) {
          if (m.id === target.id && m.role !== "master") {
            repo.updateMember(m.id, { role: "master" });
          } else if (m.id !== target.id && m.role === "master") {
            repo.updateMember(m.id, { role: "worker" });
          }
        }
      }
    }
    const updated = repo.updateRoom(room.id, nextPatch);
    if (patch.chainSoftLimit !== undefined || patch.chainHardLimit !== undefined) {
      const arbiterTrg = repo.listTriggers(room.id).find((t) => t.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER);
      if (arbiterTrg) {
        repo.updateTrigger(arbiterTrg.id, {
          name: `${updated.chainSoftLimit} 步主控阶段仲裁`,
          config: {
            ...arbiterTrg.config,
            softLimit: updated.chainSoftLimit,
            hardLimit: updated.chainHardLimit,
          },
        });
      }
    }
    emit({ type: "room_updated", roomId: room.id, action: "updated" });
    return getRoomDetail(room.id);
  }

  async function deleteRoom(roomId) {
    const id = String(roomId || "").trim();
    if (!id) return false;
    const room = repo.getRoom(id);
    if (!room) return false;
    const activeChains = repo.listActiveChains(room.id);
    for (const ch of activeChains) {
      repo.updateChain(ch.chainId, { status: "killed", lastVerdict: "DELETED" });
    }
    const members = repo.listMembers(room.id);
    const self = getSelfDeviceInfo();
    for (const m of members) {
      const tid = m.currentTaskId;
      if (tid) {
        taskBindings.delete(tid);
        const isRemote = Boolean(m.deviceId && m.deviceId !== self.deviceId && peerGateway);
        try {
          if (isRemote) {
            await peerGateway.callTool(
              "agent_result",
              { device: m.deviceId, task_id: tid, action: "cancel", message: "Room deleted" },
              { kind: "secret-key" }
            );
          } else if (agentHub?.getOrUpdateResult) {
            await agentHub.getOrUpdateResult({ task_id: tid, action: "cancel", message: "Room deleted" });
          }
        } catch {}
      }
    }
    for (const [tid, binding] of taskBindings.entries()) {
      if (binding?.roomId === room.id) taskBindings.delete(tid);
    }
    maybeStopRemoteTaskPoller();
    const ok = repo.deleteRoom(room.id);
    if (ok) {
      disableExternalBotMembersInAuthority(room.id, members);
      emit({ type: "room_deleted", roomId: room.id });
      emit({ type: "room_updated", roomId: room.id, action: "deleted" });
    }
    return ok;
  }

  function bindExistingSessionMember(roomId, input = {}, { validatedBot = null } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    if (localWorkrooms) {
      input = originalMember(input);
      if (repo.listMembers(roomId).some((m) => m.sessionKey === input.sessionKey)) {
        throw new Error("This conversation is already a member.");
      }
    }
    if (input.botId && !validatedBot) throw new Error("Bot membership requires validated Bot identity.");
    const self = getSelfDeviceInfo();
    let engine = String(input.engine || "").trim();
    let sessionId = String(input.sessionId || "").trim();
    let sessionKey = String(input.sessionKey || "").trim();
    if (sessionKey && (!engine || !sessionId)) {
      const idx = sessionKey.indexOf(":");
      if (idx > 0) {
        engine = engine || sessionKey.slice(0, idx);
        sessionId = sessionId || sessionKey.slice(idx + 1);
      }
    }
    if (!sessionKey && engine && sessionId) {
      sessionKey = `${engine}:${sessionId}`;
    }
    const deviceId = String(input.deviceId || self.deviceId).trim() || self.deviceId;
    const isRemoteMember = Boolean(deviceId && deviceId !== self.deviceId);
    const peerRecord = isRemoteMember ? peerStore?.getPeer?.(deviceId) || null : null;
    const memberOrigin =
      input.memberOrigin && ["local", "own_device", "external_contact"].includes(String(input.memberOrigin).trim())
        ? String(input.memberOrigin).trim()
        : peerRecord?.contactType === "contact"
        ? "external_contact"
        : isRemoteMember
        ? "own_device"
        : "local";
    if (memberOrigin === "external_contact" && (input.setAsMaster || input.role === "master" || input.role === "owner")) {
      throw new Error("External contact cannot be assigned as room master or owner.");
    }
    const deviceLabel = resolveDeviceLabel(deviceId, input.deviceLabel || "");
    const existingMembers = repo.listMembers(room.id);
    const existingAiMembers = existingMembers.filter((m) => !isHumanMember(m));
    const shouldBeMaster =
      memberOrigin !== "external_contact" &&
      validatedBot?.runtimeKind !== "external" &&
      Boolean(input.setAsMaster || input.role === "master" || (!room.masterMemberId && existingAiMembers.length === 0));
    const role = shouldBeMaster ? "master" : input.role === "arbiter" ? "arbiter" : "worker";
    const defaultAlias = input.alias || input.displayName || (engine ? `${engine}-${(sessionId || "node").slice(0, 6)}` : "bot");

    const member = repo.addMember({
      roomId: room.id,
      botId: validatedBot?.botId || "",
      alias: defaultAlias,
      displayName: String(input.displayName || defaultAlias).trim(),
      kind: "bound_session",
      role,
      memberOrigin,
      deviceId,
      deviceLabel,
      engine: engine || "auto",
      sessionId,
      sessionKey,
      model: String(input.model || "").trim(),
      cwd: memberOrigin === "external_contact" ? "" : String(input.cwd || (isRemoteMember ? "" : room.cwd) || "").trim(),
      status: String(input.status || "ready"),
      policyAcked: memberOrigin === "external_contact" ? false : true,
      restrictedSandbox: memberOrigin === "external_contact" ? true : Boolean(input.restrictedSandbox),
    });

    if (shouldBeMaster) {
      for (const prev of existingAiMembers) {
        if (prev.role === "master") repo.updateMember(prev.id, { role: "worker" });
      }
      repo.updateRoom(room.id, { masterMemberId: member.id });
    }
    emit({ type: "room_updated", roomId: room.id, action: "member_added", memberId: member.id });
    return member;
  }

  async function bindBotMember(roomId, input = {}) {
    if (typeof getBotStore !== "function") throw new Error("Bot service is unavailable.");
    const botId = String(input.botId || "").trim();
    const store = await getBotStore();
    const bot = botId && store.get(botId);
    const runtime = bot && store.runtime(botId);
    if (bot?.runtimeKind === "external") {
      if (!bot.enabled || bot.homeDeviceId !== getSelfDeviceInfo().deviceId || typeof getExternalBotAdapter !== "function") throw new Error("External Bot is unavailable.");
      if (input.setAsMaster || (input.role && input.role !== "worker")) throw new Error("External Bot currently supports the worker role only.");
      if (repo.listMembers(roomId).some((member) => member.botId === botId)) throw new Error("Bot is already a member of this room.");
      const adapter = await resolveExternalBotAdapter();
      const status = await adapter.getBot(botId);
      if (!status?.enabled || status.status !== "active") throw new Error("External Bot must be paired first.");
      const member = bindExistingSessionMember(roomId, { botId, alias: input.alias || bot.name, displayName: input.displayName || bot.name,
        deviceId: bot.homeDeviceId, engine: "external", role: "worker" }, { validatedBot: bot });
      try { adapter.setMember({ roomId, botId, memberId: member.id, alias: member.alias, enabled: true }); }
      catch (error) { repo.removeMember(member.id); throw error; }
      return member;
    }
    if (!bot?.enabled || !runtime?.deviceId || !runtime.engine || !runtime.sessionId) throw new Error("An enabled Bot with an active session is required.");
    if (bot.homeDeviceId !== getSelfDeviceInfo().deviceId || runtime.deviceId !== bot.homeDeviceId) throw new Error("Remote Bot membership is not available yet.");
    if (repo.listMembers(roomId).some((member) => member.botId === botId)) throw new Error("Bot is already a member of this room.");
    return bindExistingSessionMember(roomId, {
      botId, alias: input.alias || bot.name, displayName: input.displayName || bot.name,
      deviceId: runtime.deviceId, engine: runtime.engine, sessionId: runtime.sessionId,
      model: bot.defaultModel || "", role: input.role, setAsMaster: input.setAsMaster,
    }, { validatedBot: bot });
  }

  function addHumanMember(roomId, input = {}, { actorMemberId = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    assertRoomManagePermission(room, actorMemberId || input.actorMemberId || "", { ownerOnly: false });
    const displayName = String(input.displayName || input.nickname || input.alias || "").trim();
    if (!displayName) throw new Error("Human member name is required.");
    const desiredRole = String(input.role || "member").trim().toLowerCase();
    if (desiredRole === "admin") {
      assertRoomManagePermission(room, actorMemberId || input.actorMemberId || "", { ownerOnly: true });
    }
    const role = desiredRole === "admin" ? "admin" : "member";
    const ownerId = String(input.ownerId || "").trim() || `usr_${randomBytes(6).toString("hex")}`;
    const existingMembers = ensureRoomOwnerMember(room.id);
    const dup = existingMembers.find((m) => isHumanMember(m) && m.ownerId && m.ownerId === ownerId);
    if (dup) return dup;
    const member = repo.addMember({
      roomId: room.id,
      alias: input.alias || displayName,
      displayName,
      nickname: String(input.nickname || "").trim(),
      ownerId,
      kind: "human",
      role,
      deviceId: "",
      deviceLabel: "",
      engine: "",
      status: "ready",
      policyAcked: true,
    });
    emit({ type: "room_updated", roomId: room.id, action: "member_added", memberId: member.id });
    return member;
  }

  async function addMemberFromTemplate(roomId, input = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const tpl = repo.getTemplate(input.templateId || input.templateSlug || "");
    if (!tpl) throw new Error(`Bot template not found: ${input.templateId || input.templateSlug || ""}`);

    const self = getSelfDeviceInfo();
    const deviceId = String(input.deviceId || self.deviceId).trim() || self.deviceId;
    const isRemoteMember = Boolean(deviceId && deviceId !== self.deviceId);
    const deviceLabel = resolveDeviceLabel(deviceId, input.deviceLabel || "");
    const existingMembers = repo.listMembers(room.id);
    const existingAiMembers = existingMembers.filter((m) => !isHumanMember(m));
    const shouldBeMaster = Boolean(
      input.setAsMaster || input.role === "master" || (!room.masterMemberId && existingAiMembers.length === 0)
    );
    const role = shouldBeMaster ? "master" : input.role === "arbiter" ? "arbiter" : "worker";
    const effectiveCwd = isRemoteMember
      ? String(input.cwd || tpl.sandboxRoot || "").trim()
      : String(input.cwd || tpl.sandboxRoot || room.cwd || config?.state?.allowedRoots?.[0] || "").trim();
    const sandboxRoots = [
      ...(tpl.sandboxRoot ? [tpl.sandboxRoot] : []),
      ...(Array.isArray(tpl.mountBoundaries) ? tpl.mountBoundaries : []),
    ];

    let member = repo.addMember({
      roomId: room.id,
      alias: input.alias || tpl.slug || tpl.name,
      displayName: String(input.displayName || tpl.name).trim(),
      kind: "template_session",
      role,
      deviceId,
      deviceLabel,
      engine: tpl.engine || "auto",
      templateId: tpl.id,
      model: String(input.model || tpl.defaultModel || "").trim(),
      cwd: effectiveCwd,
      sandboxRoots,
      policyAckToken: tpl.policyAckToken || "",
      policyAcked: !tpl.policyAckToken,
      restrictedSandbox:
        input.restrictedSandbox !== undefined ? Boolean(input.restrictedSandbox) : Boolean(tpl.restrictedSandbox),
      status: "ready",
    });

    if (shouldBeMaster) {
      for (const prev of existingAiMembers) {
        if (prev.role === "master") repo.updateMember(prev.id, { role: "worker" });
      }
      repo.updateRoom(room.id, { masterMemberId: member.id });
    }

    const instantiateNow = input.instantiateNow === true || Boolean(String(input.initialPrompt || "").trim());
    if (instantiateNow) {
      const bootLines = [
        `[BOT TEMPLATE BOOTSTRAP: ${tpl.name} (${tpl.slug})]`,
        `Room: ${room.title} (${room.id}) | Alias: @${member.alias} | Role: ${member.role}`,
        ...(tpl.sandboxRoot ? [`Sandbox Root: ${tpl.sandboxRoot}`] : []),
        ...(sandboxRoots.length > 0 ? [`Mount Boundaries: ${sandboxRoots.join(", ")}`] : []),
        ...(tpl.rolePrompt ? [`Role Directive:\n${tpl.rolePrompt}`] : []),
        ...(tpl.policyMd ? [`POLICY.md:\n${tpl.policyMd}`] : []),
        ...(tpl.policyAckToken ? [`POLICY_ACK Sentinel: confirm compliance by echoing \`${tpl.policyAckToken}\`.`] : []),
        String(input.initialPrompt || "Confirm workspace readiness and stand by for room assignments.").trim(),
      ];
      try {
        const res = await dispatchRawToMember({
          room,
          member,
          prompt: bootLines.join("\n\n"),
          forceNewSession: true,
          senderAlias: "system",
          title: `[${room.title}] @${member.alias}`,
          effort: tpl.defaultEffort || "",
        });
        if (res?.sessionId) {
          member = repo.updateMember(member.id, {
            sessionId: res.sessionId,
            sessionKey: `${res.engine || member.engine}:${res.sessionId}`,
            engine: res.engine || member.engine,
            currentTaskId: res.taskId || "",
            status: res.terminal ? "ready" : "running",
          });
        }
      } catch (err) {
        member = repo.updateMember(member.id, {
          status: "error",
          telemetry: { lastError: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    emit({ type: "room_updated", roomId: room.id, action: "member_added", memberId: member.id });
    return member;
  }

  function updateMember(roomId, memberId, patch = {}, { actorMemberId = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const member = repo.getMember(memberId);
    if (!member || member.roomId !== room.id) return null;
    const actor = resolveActorMember(room.id, actorMemberId || patch.actorMemberId || "");
    const cleanPatch = { ...patch };
    delete cleanPatch.actorMemberId;
    if (Object.hasOwn(cleanPatch, "botId") && cleanPatch.botId !== member.botId) throw new Error("Bot identity cannot be changed through member settings.");

    if (isHumanMember(member)) {
      if (cleanPatch.setAsMaster || cleanPatch.setMaster || cleanPatch.role === "master") {
        throw new Error("Human members cannot be assigned as AI master.");
      }
      if (cleanPatch.role !== undefined && cleanPatch.role !== member.role) {
        if (member.role === "owner") {
          throw new Error("Group owner role cannot be demoted.");
        }
        if (!HUMAN_MEMBER_ROLES.includes(cleanPatch.role) || cleanPatch.role === "owner") {
          throw new Error("Human member role can only be set to admin or member.");
        }
        assertRoomManagePermission(room, actor?.id || "", { ownerOnly: true });
      }
      const isOnlySelfNickname =
        actor &&
        actor.id === member.id &&
        Object.keys(cleanPatch).every((k) => k === "nickname" || k === "displayName");
      if (!isOnlySelfNickname && cleanPatch.role === undefined) {
        assertRoomManagePermission(room, actor?.id || "", { ownerOnly: false });
      }
      const updated = repo.updateMember(member.id, cleanPatch);
      emit({ type: "room_updated", roomId: room.id, action: "member_updated", memberId: member.id });
      return repo.getMember(member.id) || updated;
    }

    assertRoomManagePermission(room, actor?.id || "", { ownerOnly: false });
    const updated = repo.updateMember(member.id, cleanPatch);
    if (cleanPatch.role === "master" || cleanPatch.setAsMaster || cleanPatch.setMaster) {
      updateRoom(room.id, { masterMemberId: member.id }, { actorMemberId: actor?.id || "" });
    } else {
      emit({ type: "room_updated", roomId: room.id, action: "member_updated", memberId: member.id });
    }
    return repo.getMember(member.id) || updated;
  }

  function removeMember(roomId, memberId, { actorMemberId = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) return false;
    const member = repo.getMember(memberId);
    if (!member || member.roomId !== roomId) return false;
    if (isHumanMember(member)) {
      if (member.role === "owner") {
        throw new Error("Group owner cannot be removed; dissolve the group instead.");
      }
      const actor = resolveActorMember(room.id, actorMemberId);
      const isSelfLeaving = Boolean(actor && actor.id === member.id);
      if (!isSelfLeaving) {
        assertRoomManagePermission(room, actor?.id || "", { ownerOnly: member.role === "admin" });
      }
    } else {
      assertRoomManagePermission(room, actorMemberId, { ownerOnly: false });
    }
    for (const [tid, binding] of taskBindings.entries()) {
      if (binding?.memberId === memberId) taskBindings.delete(tid);
    }
    maybeStopRemoteTaskPoller();
    const ok = repo.removeMember(memberId);
    if (ok) {
      disableExternalBotMembersInAuthority(roomId, [member]);
      emit({ type: "room_updated", roomId, action: "member_removed", memberId });
    }
    return ok;
  }

  function leaveRoom(roomId, { actorMemberId = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const actor = resolveActorMember(room.id, actorMemberId);
    if (!actor || !isHumanMember(actor)) {
      throw new Error("No human membership found for this room.");
    }
    if (actor.role === "owner") {
      throw new Error("Group owner cannot leave the group; dissolve the group instead.");
    }
    const ok = removeMember(room.id, actor.id, { actorMemberId: actor.id });
    return { ok, leftMemberId: actor.id };
  }

  async function clearRoomMessages(roomId, { actorMemberId = "" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    assertRoomManagePermission(room, actorMemberId, { ownerOnly: false });
    const clearedCount = repo.clearRoomMessages(room.id);
    emit({ type: "room_updated", roomId: room.id, action: "messages_cleared", clearedCount });
    return { ok: true, clearedCount };
  }

  function getMasterMember(roomId) {
    const room = repo.getRoom(roomId);
    if (!room) return null;
    const aiMembers = repo.listMembers(room.id).filter((m) => !isHumanMember(m));
    if (room.masterMemberId) {
      const explicit = aiMembers.find((m) => m.id === room.masterMemberId);
      if (explicit) return explicit;
    }
    return aiMembers.find((m) => m.role === "master") || aiMembers[0] || null;
  }

  function buildTaskEnvelope({ room, member, prompt, anchorUri, senderAlias, masterAlias, isMasterTarget, tpl = null }) {
    const self = getSelfDeviceInfo();
    const isExternalContact = member.memberOrigin === "external_contact";
    const isRemoteMember = Boolean(member.deviceId && member.deviceId !== self.deviceId);
    const hostDeviceArg = isRemoteMember && self.deviceId && self.deviceId !== "local"
      ? `device="${self.deviceId}", `
      : "";
    const lines = [
      isExternalContact
        ? `[Room ${room.id} (${room.title}) | Anchor ${anchorUri} | From @${senderAlias || "human"} | You @${member.alias}]`
        : `[Room ${room.id} (${room.title}) | Anchor ${anchorUri} | Master @${masterAlias || "none"} | From @${senderAlias || "human"} | You @${member.alias}]`,
    ];
    const cleanAnnouncement = String(room.announcement || "").trim();
    if (cleanAnnouncement) {
      const clippedAnnouncement =
        cleanAnnouncement.length > MAX_ANNOUNCEMENT_ENVELOPE_CHARS
          ? `${cleanAnnouncement.slice(0, MAX_ANNOUNCEMENT_ENVELOPE_CHARS - 3)}...`
          : cleanAnnouncement;
      lines.push(`[ROOM ANNOUNCEMENT]\n${clippedAnnouncement}`);
    }
    if (isExternalContact) {
      lines.push(
        `[EXTERNAL CONTACT SCOPE] Reply concisely with your result for this room task; private workspace paths and host internal guides are intentionally omitted.`
      );
      lines.push("", String(prompt || "").trim());
      return lines.join("\n");
    }
    if (isMasterTarget && room.orchestratorOnly) {
      lines.push(
        `[ORCHESTRATOR_ONLY=true] Act strictly as room orchestrator: decompose tasks, delegate hands-on work via @<alias> or agent_dispatch(${hostDeviceArg}room_id="${room.id}"), verify worker outputs, and synthesize final results.`
      );
    }
    if (localWorkrooms) {
      lines.push("Reply in this conversation. Your final answer is returned to the local workroom. " +
        "Room membership grants no extra permissions. Do not forward to other conversations.", "", String(prompt || "").trim());
      return lines.join("\n");
    }
    if (tpl?.policyMd) {
      lines.push(`[POLICY.md]\n${tpl.policyMd}`);
    }
    const capEval = evaluateMemberCapabilityPolicy(member);
    if (member.policyAckToken && !member.policyAcked) {
      lines.push(
        `[POLICY_ACK REQUIRED] Include token \`${member.policyAckToken}\` in your reply to unlock ${
          member.restrictedSandbox ? "restricted sandbox read-only mode" : "full enabled local capabilities (read/write/shell/agents)"
        }.`
      );
    } else if (capEval.capabilityTier === "full") {
      lines.push(`[POLICY_ACKED // FULL CAPABILITY] Policy verified; full enabled local capabilities are unlocked unless restrictedSandbox is enabled.`);
    } else {
      lines.push(`[RESTRICTED SANDBOX] Member is explicitly scoped to read-only sandbox mode.`);
    }
    lines.push(
      `[Room Reply & Tools] Keep room replies concise and human-readable (avoid raw task IDs, policy tokens, or verbose paths). Your final response is automatically posted to this room; reply directly without calling room_post for quick answers. For long tasks, call agent_notify(${hostDeviceArg}action="room_post", room_id="${room.id}", message="...") mid-task for brief progress updates (distinct final replies still auto-post; only duplicates/acks are skipped). History: agent_notify(${hostDeviceArg}action="room_read", anchor="${anchorUri}"). Confirmations: agent_notify(${hostDeviceArg}action="ask_user", room_id="${room.id}", title="...", options=[...]).`
    );
    lines.push("", String(prompt || "").trim());
    return lines.join("\n");
  }

  async function dispatchRawToMember({
    room,
    member,
    prompt,
    preset = "",
    forceNewSession = false,
    senderAlias = "human",
    title = "",
    effort = "",
  }) {
    if (member.botId) throw new Error("Bot group delivery is unavailable until its permissions and delivery recovery are connected.");
    requireAgentDispatchEnabled();
    const self = getSelfDeviceInfo();
    const isRemote = Boolean(member.deviceId && member.deviceId !== self.deviceId && peerGateway);
    const effectiveCwd = isRemote
      ? String(member.cwd || "").trim()
      : member.cwd || room.cwd || config?.state?.allowedRoots?.[0] || process.cwd();
    const hasSession = Boolean(member.sessionId && !forceNewSession);
    if (localWorkrooms) {
      if (!hasSession || isRemote) throw new Error("An existing local conversation is required.");
      originalMember(member);
    }
    const targetArg = hasSession
      ? member.sessionKey || `${member.engine}:${member.sessionId}`
      : member.engine || "auto";

    if (isRemote) {
      const remoteRes = await peerGateway.callTool(
        "agent_dispatch",
        {
          device: member.deviceId,
          target: targetArg,
          engine: member.engine || undefined,
          prompt,
          cwd: effectiveCwd || undefined,
          new_session: !hasSession,
          model: member.model || undefined,
          effort: effort || undefined,
          preset: preset || undefined,
          title: title || `[${room.title}] @${member.alias}`,
          from_agent: `room:${room.id}:${senderAlias}`,
        },
        { kind: "secret-key" }
      );
      if (remoteRes?.isError) {
        const errText = remoteRes?.content?.[0]?.text || "Remote peer dispatch failed.";
        throw new Error(errText);
      }
      const sc = remoteRes?.structuredContent || {};
      const taskObj = sc.task || {};
      return {
        ok: true,
        remote: true,
        taskId: String(taskObj.taskId || `remote_${randomBytes(5).toString("hex")}`),
        hasRemoteTaskId: Boolean(taskObj.taskId),
        engine: String(taskObj.engine || member.engine || ""),
        sessionId: String(taskObj.sessionId || member.sessionId || ""),
        status: String(taskObj.status || "working"),
        summary: String(taskObj.result?.summary || taskObj.statusMessage || ""),
        terminal: TERMINAL_TASK_STATUSES.has(taskObj.status),
        rawTask: taskObj,
        outputText: String(sc.output?.text || ""),
      };
    }

    if (!agentHub?.dispatchTask) {
      throw new Error("AgentHub is unavailable for local room dispatch.");
    }
    const res = await agentHub.dispatchTask(
      {
        target: targetArg,
        engine: member.engine || "auto",
        prompt,
        cwd: effectiveCwd,
        new_session: !hasSession,
        model: member.model || "",
        effort: effort || "",
        preset: preset || "",
        title: title || `[${room.title}] @${member.alias}`,
        from_agent: `room:${room.id}:${senderAlias}`,
      },
      { caller: { id: `room:${room.id}:${senderAlias}` }, ...(localWorkrooms ? { originalSessionKey: targetArg } : {}) }
    );
    const taskObj = res?.task || {};
    if (localWorkrooms && (taskObj.engine !== member.engine || taskObj.sessionId !== member.sessionId || !taskObj.taskId)) {
      throw new Error("Delivery could not be confirmed for the original conversation.");
    }
    return {
      ok: true,
      remote: false,
      taskId: String(taskObj.taskId || ""),
      engine: String(taskObj.engine || member.engine || ""),
      sessionId: String(taskObj.sessionId || member.sessionId || ""),
      status: String(taskObj.status || "working"),
      summary: String(taskObj.result?.summary || taskObj.statusMessage || ""),
      terminal: TERMINAL_TASK_STATUSES.has(taskObj.status),
      rawTask: taskObj,
    };
  }

  async function dispatchMemberTask({
    room,
    member,
    prompt,
    anchorUri,
    parentSeq = 0,
    chainId = "",
    chainStep = 0,
    senderAlias = "human",
    dispatchSource = "",
    preset = "",
    isArbitration = false,
    isBypassArbiter = false,
    rawPromptAlreadyFormatted = false,
  }) {
    requireAgentDispatchEnabled();
    if (isHumanMember(member)) {
      return { ok: false, error: "Cannot dispatch agent task to human member.", member };
    }
    if (localWorkrooms && member.botId) return { ok: false, error: "Select an original session instead of a Bot.", member };
    if (member.botId && member.engine === "external") {
      try {
        if (typeof getExternalBotAdapter !== "function" || !isExternalBotMember({ botId: member.botId, roomId: room.id, memberId: member.id })) throw new Error("External Bot is unavailable.");
        const adapter = await resolveExternalBotAdapter();
        const store = await getBotStore();
        const extBot = store.get(member.botId);
        const contextParts = [["SOUL.md", "SOUL"], ["MEMORY.md", "MEMORY"], ["AGENTS.md", "AGENTS"]].map(([file, label]) => {
          const content = store.readDocument(member.botId, file);
          return content ? `[Bot ${label}]\n${content}` : "";
        }).filter(Boolean);
        if (extBot?.defaultCwd) contextParts.push(`[Bot CWD]\n${extBot.defaultCwd}`);
        const context = contextParts.join("\n\n");
        const deliveryId = parentSeq ? `d_${createHash("sha256").update(JSON.stringify([room.id, member.id, parentSeq, chainId, chainStep])).digest("hex").slice(0, 48)}` : `d_${randomBytes(24).toString("base64url")}`;
        const content = context ? `${context}\n\n${String(prompt || "")}` : String(prompt || "");
        const result = await adapter.wakeInbox({ botId: member.botId, roomId: room.id, memberId: member.id, deliveryId, content });
        if (!result.ok) return { ok: false, error: "External Bot could not be woken.", member, deliveryId };
        return { ok: true, member, deliveryId, status: result.status, engine: "external" };
      } catch (error) {
        return { ok: false, error: String(error?.message || "External Bot dispatch failed."), member };
      }
    }
    if (member.botId) {
      return { ok: false, error: "Bot group delivery is unavailable until its permissions and delivery recovery are connected.", member };
    }
    const master = getMasterMember(room.id);
    const tpl = member.templateId ? repo.getTemplate(member.templateId) : null;
    const isMasterTarget = Boolean(master && master.id === member.id);
    const envelope = rawPromptAlreadyFormatted
      ? prompt
      : buildTaskEnvelope({
          room,
          member,
          prompt,
          anchorUri,
          senderAlias,
          masterAlias: master?.alias || "",
          isMasterTarget,
          tpl,
        });

    const startedAt = Date.now();
    repo.updateMember(member.id, {
      status: "running",
      telemetry: {
        phase: isArbitration ? "arbitrating" : "running",
        startedAt,
        lastAnchor: anchorUri,
      },
    });
    repo.updateRoom(room.id, {
      status: isArbitration ? "arbitrating" : "running",
      ...(chainId ? { activeChainId: chainId } : {}),
    });

    try {
      const dispatchRes = await dispatchRawToMember({
        room,
        member,
        prompt: envelope,
        preset,
        senderAlias,
        title: isArbitration
          ? `[${room.title}] Arbiter @${member.alias}`
          : `[${room.title}] @${member.alias}`,
        effort: tpl?.defaultEffort || "",
      });

      const updatedMember = repo.updateMember(member.id, {
        ...(!localWorkrooms && dispatchRes.sessionId
          ? {
              sessionId: dispatchRes.sessionId,
              sessionKey: `${dispatchRes.engine || member.engine}:${dispatchRes.sessionId}`,
            }
          : {}),
        ...(dispatchRes.engine ? { engine: dispatchRes.engine } : {}),
        currentTaskId: dispatchRes.taskId || "",
        status: dispatchRes.terminal ? "ready" : "running",
      });

      const isRemoteBinding = Boolean(dispatchRes.remote && dispatchRes.hasRemoteTaskId && member.deviceId && peerGateway);
      if (dispatchRes.taskId) {
        taskBindings.set(dispatchRes.taskId, {
          taskId: dispatchRes.taskId,
          roomId: room.id,
          memberId: member.id,
          deviceId: isRemoteBinding ? member.deviceId : "",
          isRemote: isRemoteBinding,
          pollFailures: 0,
          chainId,
          chainStep,
          parentSeq,
          anchorUri,
          senderAlias: String(senderAlias || ""),
          dispatchSource: String(dispatchSource || ""),
          preset: String(preset || ""),
          isArbitration,
          isBypassArbiter,
          startedAt,
          toolPostedMessages: [],
        });
        if (isRemoteBinding && !dispatchRes.terminal) {
          ensureRemoteTaskPoller();
        }
      }

      emit({
        type: "room_updated",
        roomId: room.id,
        action: "member_dispatched",
        memberId: member.id,
        taskId: dispatchRes.taskId,
      });

      if (dispatchRes.terminal && dispatchRes.taskId) {
        const localTask = dispatchRes.remote ? null : agentHub?.store?.getTask?.(dispatchRes.taskId);
        const fullTask = localTask || {
          ...(dispatchRes.rawTask && typeof dispatchRes.rawTask === "object" ? dispatchRes.rawTask : {}),
          taskId: dispatchRes.taskId,
          status: dispatchRes.status,
          engine: dispatchRes.engine,
          sessionId: dispatchRes.sessionId,
          statusMessage: dispatchRes.summary,
          result: {
            ...(dispatchRes.rawTask?.result && typeof dispatchRes.rawTask.result === "object"
              ? dispatchRes.rawTask.result
              : {}),
            summary: dispatchRes.summary,
          },
          ...(dispatchRes.outputText ? { _remoteOutputText: dispatchRes.outputText } : {}),
        };
        queueMicrotask(() => {
          void handleTaskTerminal(fullTask).catch(() => {});
        });
      }

      return { ok: true, member: updatedMember, ...dispatchRes };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      repo.updateMember(member.id, {
        status: "error",
        currentTaskId: "",
        telemetry: { phase: "error", lastError: errMsg },
      });
      const errRecord = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: member.id,
        senderAlias: member.alias,
        senderEngine: member.engine,
        senderSessionKey: member.sessionKey,
        role: "system",
        kind: "result",
        content: `Dispatch to @${member.alias} failed: ${errMsg}`,
        summary: `Dispatch failed: ${summarizeLine(errMsg, 100)}`,
        chainId,
        chainStep,
        status: "error",
        ...(err?.issue || err?.quota ? { meta: { ...(err?.issue ? { issue: err.issue } : {}), ...(err?.quota ? { quota: err.quota } : {}) } } : {}),
      });
      emit({ type: "room_message", roomId: room.id, message: errRecord });
      emit({ type: "room_updated", roomId: room.id, action: "dispatch_error", memberId: member.id });
      return { ok: false, error: errMsg, member };
    }
  }

  async function fireOutboundWebhooks(roomId, eventName, payload) {
    if (localWorkrooms) return;
    const triggers = repo
      .listTriggers(roomId)
      .filter((t) => t.enabled && t.triggerType === "webhook");
    for (const trg of triggers) {
      const dir = String(trg.config?.direction || "outbound").toLowerCase();
      if (dir !== "outbound" && dir !== "both") continue;
      const events = Array.isArray(trg.config?.events) ? trg.config.events : [];
      if (events.length > 0 && !events.includes(eventName) && !events.includes("*")) continue;
      const res = await deliverOutboundWebhook(trg, { event: eventName, roomId, ...payload }, { fetchFn });
      repo.recordTriggerFire(trg.id, {
        status: res.ok ? "fired" : "error",
        error: res.error || (res.ok ? "" : `HTTP ${res.status}`),
        increment: res.ok,
      });
      emit({ type: "room_trigger_fired", roomId, triggerId: trg.id, ok: res.ok });
    }
  }

  async function runChainArbiterOrBreaker({
    room,
    chain,
    budgetEval,
    parentSeq,
    excludeMemberIds = [],
  }) {
    const members = repo.listMembers(room.id).filter((m) => !isHumanMember(m));
    const master = getMasterMember(room.id);
    const recentMsgs = repo.listMessagesByChain(room.id, chain.chainId);

    if (budgetEval.decision === "hard_cap_trip") {
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
        status: "tripped",
        lastVerdict: "TRIP_BREAKER",
      });
      repo.updateRoom(room.id, { status: "tripped" });
      const breakerMsg = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: "breaker",
        senderAlias: "CIRCUIT-BREAKER",
        role: "system",
        kind: "breaker",
        content: `[HARD CAP TRIPPED] ${budgetEval.reason} Automatic relay halted for human review.`,
        summary: budgetEval.reason,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        status: "tripped",
        meta: { decision: "hard_cap_trip", hardLimit: budgetEval.hardLimit },
      });
      emit({ type: "room_message", roomId: room.id, message: breakerMsg });
      emit({ type: "room_updated", roomId: room.id, action: "breaker_tripped" });
      return { halted: true, mode: "hard_cap_trip", message: breakerMsg };
    }

    if (budgetEval.decision === "oscillation_bypass") {
      const bypassArbiter = selectBypassArbiter(members, {
        excludeMemberIds,
        masterMemberId: master?.id || "",
      });
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
        arbiterCount: chain.arbiterCount + 1,
        status: bypassArbiter ? "arbitrating" : "tripped",
        ...(bypassArbiter ? {} : { lastVerdict: "TRIP_BREAKER" }),
      });

      if (!bypassArbiter) {
        repo.updateRoom(room.id, { status: "tripped" });
        const alertMsg = repo.appendMessage({
          roomId: room.id,
          parentSeq,
          senderKind: "system",
          senderId: "breaker",
          senderAlias: "OSCILLATION-BREAKER",
          role: "system",
          kind: "breaker",
          content: `[OSCILLATION CIRCUIT BREAKER] ${budgetEval.reason} No independent bypass arbiter available; halted for human intervention.`,
          summary: budgetEval.reason,
          chainId: chain.chainId,
          chainStep: budgetEval.nextStep,
          status: "tripped",
          meta: { decision: "oscillation_trip", oscillation: budgetEval.oscillation },
        });
        emit({ type: "room_message", roomId: room.id, message: alertMsg });
        emit({ type: "room_updated", roomId: room.id, action: "oscillation_tripped" });
        return { halted: true, mode: "oscillation_trip", message: alertMsg };
      }

      const noticeMsg = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: "arbiter-router",
        senderAlias: "ARBITER",
        role: "system",
        kind: "arbitration",
        content: `[OSCILLATION DETECTED] Escalating chain ${chain.chainId} to independent bypass arbiter @${bypassArbiter.alias}.`,
        summary: `Escalated oscillation to @${bypassArbiter.alias}`,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        status: "ok",
        meta: { bypassArbiterId: bypassArbiter.id, oscillation: budgetEval.oscillation },
      });
      emit({ type: "room_message", roomId: room.id, message: noticeMsg });

      const arbPrompt = buildArbitrationPrompt({
        room,
        chain: repo.getChain(chain.chainId),
        recentMessages: recentMsgs,
        isBypassArbiter: true,
        oscillation: budgetEval.oscillation,
      });
      await dispatchMemberTask({
        room,
        member: bypassArbiter,
        prompt: arbPrompt,
        anchorUri: noticeMsg.anchorUri,
        parentSeq: noticeMsg.seq,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        senderAlias: "arbiter",
        dispatchSource: "arbitration",
        isArbitration: true,
        isBypassArbiter: true,
        rawPromptAlreadyFormatted: true,
      });
      return { halted: true, mode: "oscillation_bypass", arbiter: bypassArbiter, message: noticeMsg };
    }

    if (budgetEval.decision === "soft_arbitrate") {
      const arbiterTriggers = repo
        .listTriggers(room.id)
        .filter((t) =>
          matchTaskLifecycleTrigger(t, {
            eventName: "on_chain_budget",
            stepCount: budgetEval.nextStep,
            softLimit: budgetEval.softLimit,
          }).matched
        );

      if (arbiterTriggers.length === 0) {
        // Soft arbitration trigger disabled by user; continue until physical hard cap (50)
        repo.updateChain(chain.chainId, {
          stepCount: budgetEval.nextStep,
          dispatchHashes: budgetEval.history,
        });
        return { halted: false, mode: "soft_skipped" };
      }

      for (const trg of arbiterTriggers) {
        repo.recordTriggerFire(trg.id, { status: "fired" });
      }
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
        arbiterCount: chain.arbiterCount + 1,
        status: "arbitrating",
      });
      const arbiterTarget = master || members[0] || null;
      if (!arbiterTarget) {
        return { halted: true, mode: "no_arbiter" };
      }

      const noticeMsg = repo.appendMessage({
        roomId: room.id,
        parentSeq,
        senderKind: "system",
        senderId: "arbiter-router",
        senderAlias: "ARBITER",
        role: "system",
        kind: "arbitration",
        content: `[SOFT THRESHOLD ${budgetEval.nextStep}/${budgetEval.softLimit}] Requesting semantic arbitration from @${arbiterTarget.alias}.`,
        summary: `Soft threshold ${budgetEval.nextStep}/${budgetEval.softLimit} arbitration`,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        status: "ok",
        meta: { softLimit: budgetEval.softLimit, hardLimit: budgetEval.hardLimit },
      });
      emit({ type: "room_message", roomId: room.id, message: noticeMsg });

      const arbPrompt = buildArbitrationPrompt({
        room,
        chain: repo.getChain(chain.chainId),
        recentMessages: recentMsgs,
        isBypassArbiter: false,
      });
      await dispatchMemberTask({
        room,
        member: arbiterTarget,
        prompt: arbPrompt,
        anchorUri: noticeMsg.anchorUri,
        parentSeq: noticeMsg.seq,
        chainId: chain.chainId,
        chainStep: budgetEval.nextStep,
        senderAlias: "arbiter",
        dispatchSource: "arbitration",
        isArbitration: true,
        isBypassArbiter: false,
        rawPromptAlreadyFormatted: true,
      });
      return { halted: true, mode: "soft_arbitrate", arbiter: arbiterTarget, message: noticeMsg };
    }

    return { halted: false, mode: "allow" };
  }

  async function postHumanMessage(
    roomId,
    {
      content = "",
      senderAlias = "",
      senderName = "",
      actorMemberId = "",
      clientMsgId = "",
      preset = "",
      presets = [],
      skills = [],
      capabilities = [],
      attachments = [],
      snippets = [],
      goalMode = false,
    } = {}
  ) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const cleanClientMsgId = String(clientMsgId || "").trim().slice(0, 128);
    if (cleanClientMsgId && typeof repo.getMessageByClientMsgId === "function") {
      const existingMsg = repo.getMessageByClientMsgId(room.id, cleanClientMsgId);
      if (existingMsg) {
        return {
          ok: true,
          deduplicated: true,
          roomId: room.id,
          chainId: existingMsg.chainId || "",
          message: existingMsg,
          dispatches: [],
          routedTo: [],
        };
      }
    }
    const text = String(content || "").trim();
    if (!text && (!Array.isArray(attachments) || attachments.length === 0)) {
      throw new Error("Message content is required.");
    }

    const parsedSlash = parseSlashPresetCommand(text);
    const normalizedPresets = [];
    const seenPreset = new Set();
    for (const rawPreset of [preset, ...(Array.isArray(presets) ? presets : []), parsedSlash.presetId]) {
      const p = normalizeWorkflowPresetId(rawPreset);
      if (p && !seenPreset.has(p)) {
        seenPreset.add(p);
        normalizedPresets.push(p);
      }
    }
    const activePreset = normalizedPresets[0] || "";
    const bodyText = parsedSlash.matched ? parsedSlash.remainingPrompt || "" : text;
    const inlineSkills =
      typeof resolveInlineSkills === "function" ? resolveInlineSkills(bodyText || text) : [];
    const normalizedSkills = normalizeRoomStringList(
      [...(Array.isArray(skills) ? skills : []), ...inlineSkills],
      { maxItems: 8 }
    );
    const normalizedCapabilities = normalizeRoomStringList(capabilities, { maxItems: 6, lowerCase: true });
    const planTargets = () => {
      const liveRoom = repo.getRoom(room.id);
      if (!liveRoom) throw new Error(`Room not found: ${room.id}`);
      // The preflight itself must never create a member or update a room.
      const storedMembers = repo.listMembers(room.id);
      const profile = repo.getOwnerProfile({ createIfMissing: false });
      const existingOwner = storedMembers.find(
        (m) => isHumanMember(m) && (m.role === "owner" || (profile?.ownerId && m.ownerId === profile.ownerId))
      );
      const members = existingOwner ? storedMembers : [
        { id: "__pending_room_owner__", alias: profile?.alias || "me", kind: "human", role: "owner" },
        ...storedMembers,
      ];
      const aiMembers = members.filter((m) => !isHumanMember(m));
      const master = getMasterMember(room.id);
      const parsedMentions = parseMessageMentions(bodyText || text, members);

      const targetsToWake = [];
      const seenIds = new Set();
      const addTarget = (member, reason, promptOverride = "", presetOverride = "") => {
        if (!member || isHumanMember(member) || seenIds.has(member.id)) return;
        seenIds.add(member.id);
        targetsToWake.push({
          member,
          reason,
          prompt: promptOverride !== "" ? promptOverride : bodyText,
          preset: presetOverride || activePreset,
        });
      };

      // 1. Zero-Token local keyword / regex / slash declarative triggers
      const roomTriggers = localWorkrooms ? [] : repo.listTriggers(room.id);
      const firedTriggerIds = [];
      for (const trg of roomTriggers) {
        if (!trg.enabled) continue;
        if (trg.triggerType === "keyword_regex_slash" && text) {
          const hit = matchKeywordRegexSlash(trg, text);
          if (hit.matched) {
            firedTriggerIds.push(trg.id);
            const targetAlias = String(trg.action?.targetAlias || "").trim();
            const trgTarget = targetAlias
              ? aiMembers.find((m) => m.alias.toLowerCase() === targetAlias.toLowerCase()) || master
              : master;
            const trgPreset = normalizeWorkflowPresetId(trg.action?.preset || activePreset);
            const promptTpl = String(trg.action?.promptTemplate || "").trim();
            const finalPrompt = promptTpl
              ? promptTpl.replace(/\{\{\s*message\s*\}\}/gi, hit.remainingText || text)
              : hit.remainingText || text;
            addTarget(trgTarget, `trigger:${trg.name}`, finalPrompt, trgPreset);
          }
        } else if (trg.triggerType === "mention_or_master") {
          const hit = matchMentionOrMasterTrigger(trg, {
            text: bodyText,
            members: aiMembers,
            masterMember: master,
            senderKind: "human",
          });
          if (hit.matched) {
            firedTriggerIds.push(trg.id);
            for (const tm of hit.targets) {
              addTarget(tm, `trigger:${trg.name}`);
            }
          }
        }
      }

      // 2. Explicit @mentions routing (never dispatch AI tasks to human members)
      if (parsedMentions.mentionAll) {
        for (const m of aiMembers) addTarget(m, "mention_all");
      } else {
        for (const m of parsedMentions.matchedMembers) addTarget(m, "mention");
        if (parsedMentions.mentionMaster && master) addTarget(master, "mention_master");
      }

      // 3. Locked Master default routing when human sends unmentioned message (skip if human only @mentioned another human)
      const mentionedOnlyHumans =
        parsedMentions.matchedMembers.length > 0 &&
        parsedMentions.matchedMembers.every((m) => isHumanMember(m)) &&
        !parsedMentions.mentionMaster &&
        !parsedMentions.mentionAll;
      if (!localWorkrooms && targetsToWake.length === 0 && !mentionedOnlyHumans && liveRoom.mode === "locked_master" && master) {
        addTarget(master, "locked_master_default");
      }

      return { parsedMentions, targetsToWake, firedTriggerIds };
    };
    let { parsedMentions, targetsToWake, firedTriggerIds } = planTargets();

    // Do not persist a chain, message or trigger firing for a forbidden dispatch.
    if (targetsToWake.length > 0) requireAgentDispatchEnabled();

    const resolvedAttachments =
      Array.isArray(attachments) && attachments.length > 0 && typeof attachmentStore?.resolveAttachments === "function"
        ? await attachmentStore.resolveAttachments(attachments)
        : [];
    // Attachment resolution may yield while permission, membership or triggers change.
    ({ parsedMentions, targetsToWake, firedTriggerIds } = planTargets());
    if (targetsToWake.length > 0) requireAgentDispatchEnabled();
    const storedAttachments = resolvedAttachments.map(normalizeStoredRoomAttachment).filter(Boolean);
    if (!text && storedAttachments.length === 0) {
      throw new Error("Message content is required.");
    }

    const actor = resolveActorMember(room.id, actorMemberId);
    const ownerProfile = repo.getOwnerProfile();
    const resolvedSenderName =
      String(senderAlias || senderName || "").trim() ||
      actor?.nickname ||
      actor?.displayName ||
      ownerProfile.displayName ||
      "User";
    const arbiterTrg = repo.listTriggers(room.id).find((t) => t.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER);
    const effectiveSoftLimit = Number(arbiterTrg?.config?.softLimit || room.chainSoftLimit || DEFAULT_CHAIN_SOFT_LIMIT);
    const effectiveHardLimit = Math.min(50, Number(arbiterTrg?.config?.hardLimit || room.chainHardLimit || DEFAULT_CHAIN_HARD_LIMIT));

    const chain = repo.createChain({
      roomId: room.id,
      rootSeq: 0,
      softLimit: effectiveSoftLimit,
      hardLimit: effectiveHardLimit,
    });

    const msgMeta = {};
    if (storedAttachments.length > 0) msgMeta.attachments = storedAttachments;
    if (normalizedSkills.length > 0) msgMeta.skills = normalizedSkills;
    if (normalizedCapabilities.length > 0) msgMeta.capabilities = normalizedCapabilities;
    if (normalizedPresets.length > 0) msgMeta.presets = normalizedPresets;
    if (cleanClientMsgId) msgMeta.clientMsgId = cleanClientMsgId;

    const selfDev = getSelfDeviceInfo();
    const msg = repo.appendMessage({
      roomId: room.id,
      senderKind: "human",
      senderId: actor?.id || "human",
      senderAlias: resolvedSenderName,
      senderDeviceId: selfDev.deviceId,
      role: "user",
      kind: "chat",
      content: text,
      clientMsgId: cleanClientMsgId,
      mentions: [
        ...parsedMentions.tokens,
        ...normalizedPresets.map((p) => `/${p}`),
      ],
      chainId: chain.chainId,
      chainStep: 0,
      status: "ok",
      meta: msgMeta,
    });
    repo.updateRoom(room.id, { activeChainId: chain.chainId, status: "ready" });
    emit({ type: "room_message", roomId: room.id, message: msg });

    for (const triggerId of firedTriggerIds) {
      repo.recordTriggerFire(triggerId, { status: "fired" });
      emit({ type: "room_trigger_fired", roomId: room.id, triggerId, ok: true });
    }

    const promptBuilder =
      typeof buildEnhancedPrompt === "function" ? buildEnhancedPrompt : buildFallbackEnhancedRoomPrompt;
    const hasEnhancements =
      normalizedSkills.length > 0 ||
      normalizedCapabilities.length > 0 ||
      resolvedAttachments.length > 0 ||
      normalizedPresets.length > 0 ||
      Boolean(goalMode) ||
      (Array.isArray(snippets) && snippets.length > 0);

    const dispatches = [];
    for (const item of targetsToWake) {
      const targetPresets = [];
      const seenTargetPreset = new Set();
      for (const p of [item.preset, ...normalizedPresets]) {
        const normP = normalizeWorkflowPresetId(p);
        if (normP && WORKFLOW_PRESETS[normP] && !seenTargetPreset.has(normP)) {
          seenTargetPreset.add(normP);
          targetPresets.push(normP);
        }
      }
      let promptToSend = item.prompt;
      if (hasEnhancements || targetPresets.length > 0) {
        promptToSend = promptBuilder({
          prompt: item.prompt,
          skills: normalizedSkills,
          capabilities: normalizedCapabilities,
          presets: targetPresets,
          profileArg: parsedSlash.profileArg,
          forwardedSkills: parsedSlash.forwardedSkills,
          goalMode: Boolean(goalMode),
          attachments: resolvedAttachments,
          snippets,
        });
      }
      const dispatchSource =
        item.reason === "locked_master_default"
          ? "human_master_default"
          : item.reason === "mention" || item.reason === "mention_all" || item.reason === "mention_master"
          ? "human_direct_mention"
          : "human_trigger";
      const res = await dispatchMemberTask({
        room: repo.getRoom(room.id),
        member: item.member,
        prompt: promptToSend,
        anchorUri: msg.anchorUri,
        parentSeq: msg.seq,
        chainId: chain.chainId,
        chainStep: 0,
        senderAlias: resolvedSenderName,
        dispatchSource,
        preset: item.preset,
      });
      dispatches.push({
        memberId: item.member.id,
        alias: item.member.alias,
        reason: item.reason,
        ok: res.ok,
        taskId: res.taskId || "",
        ...(res.error ? { error: res.error } : {}),
        ...(res.deliveryId ? { deliveryId: res.deliveryId } : {}),
      });
    }

    void fireOutboundWebhooks(room.id, "on_human_message", { message: msg, dispatches }).catch(() => {});

    return {
      ok: true,
      message: msg,
      chainId: chain.chainId,
      dispatches,
    };
  }

  function findActiveTaskBinding(
    roomId,
    { memberId = "", taskId = "", allowSingleRoomFallback = false } = {}
  ) {
    const cleanRoomId = String(roomId || "").trim();
    const cleanTaskId = String(taskId || "").trim();
    const cleanMemberId = String(memberId || "").trim();
    if (cleanTaskId && taskBindings.has(cleanTaskId)) {
      const byTask = taskBindings.get(cleanTaskId);
      if (byTask && byTask.roomId === cleanRoomId) return byTask;
    }
    if (cleanMemberId) {
      const memberRow = repo.getMember(cleanMemberId);
      if (memberRow?.currentTaskId && taskBindings.has(memberRow.currentTaskId)) {
        const byCurrent = taskBindings.get(memberRow.currentTaskId);
        if (byCurrent && byCurrent.roomId === cleanRoomId && byCurrent.memberId === cleanMemberId) {
          return byCurrent;
        }
      }
      let latestMatch = null;
      for (const binding of taskBindings.values()) {
        if (binding.roomId === cleanRoomId && binding.memberId === cleanMemberId) {
          if (!latestMatch || Number(binding.startedAt || 0) >= Number(latestMatch.startedAt || 0)) {
            latestMatch = binding;
          }
        }
      }
      if (latestMatch) return latestMatch;
    }
    if (allowSingleRoomFallback) {
      let single = null;
      for (const binding of taskBindings.values()) {
        if (binding.roomId !== cleanRoomId) continue;
        if (single) return null;
        single = binding;
      }
      return single;
    }
    return null;
  }

  function isGenericRoomPostAlias(rawAlias) {
    const clean = String(rawAlias || "").trim().toLowerCase();
    return (
      !clean ||
      clean === "agent" ||
      clean === "anonymous" ||
      clean === "local" ||
      clean === "secret-key" ||
      clean.includes("@")
    );
  }

  function resolveMemberForRoomPost(roomId, members, { alias = "", caller = null, peerDeviceId = "" } = {}) {
    const activeBindings = [];
    for (const binding of taskBindings.values()) {
      if (binding.roomId === roomId) activeBindings.push(binding);
    }
    const activeMembers = activeBindings
      .map((b) => members.find((m) => m.id === b.memberId))
      .filter(Boolean);

    const callerSessionId = String(caller?.sessionId || "").trim();
    if (callerSessionId) {
      const bySession =
        activeMembers.find((m) => m.sessionId === callerSessionId) ||
        members.find((m) => m.sessionId === callerSessionId);
      if (bySession) return bySession;
    }

    const cleanAlias = String(alias || "").trim().replace(/^@+/, "");
    const colonIdx = cleanAlias.indexOf(":");
    const aliasPrefix = (colonIdx > 0 ? cleanAlias.slice(0, colonIdx) : "").trim().toLowerCase();
    const clientName = String(caller?.clientName || "").trim().toLowerCase();
    const hints = [aliasPrefix, clientName].filter(Boolean);
    for (const hint of hints) {
      const matchedActive = activeMembers.filter((m) => {
        const mAlias = String(m.alias || "").toLowerCase();
        const mEngine = String(m.engine || "").toLowerCase();
        return mAlias === hint || mEngine === hint || (hint.includes(mEngine) && mEngine.length >= 3);
      });
      if (matchedActive.length === 1) return matchedActive[0];
    }

    const remoteDevice = String(peerDeviceId || "").trim() || (aliasPrefix === "peer" ? cleanAlias.slice(colonIdx + 1).trim() : "");
    if (remoteDevice) {
      const matchedDevice = activeMembers.filter((m) => String(m.deviceId || "").trim() === remoteDevice);
      if (matchedDevice.length === 1) return matchedDevice[0];
    }

    return null;
  }

  function resolveExternalRoomMember(roomId, peerDeviceId, alias = "") {
    const peerId = String(peerDeviceId || "").trim();
    if (!peerId || !repo.getRoom(roomId)) throw new Error("Room membership required.");
    const candidates = repo.listMembers(roomId).filter((m) => m.memberOrigin === "external_contact" && m.deviceId === peerId);
    const cleanAlias = String(alias || "").trim().replace(/^@+/, "").toLowerCase();
    const matching = cleanAlias ? candidates.filter((m) => m.alias.toLowerCase() === cleanAlias || m.sessionKey.toLowerCase() === cleanAlias) : [];
    if (matching.length === 1) return matching[0];
    if (!cleanAlias && candidates.length === 1) return candidates[0];
    throw new Error("Room membership required.");
  }

  function isExternalBotMember({ botId, roomId, memberId }) {
    return Boolean(repo.getRoom(roomId) && repo.listMembers(roomId).some((item) => item.id === memberId && item.botId === botId && item.engine === "external"));
  }

  async function projectExternalBotReply({ botId, credentialHash = "", deliveryId, roomId, memberId, content, status, clientMsgId }) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(String(deliveryId || "")) ||
        !/^external_[a-f0-9]{48}$/.test(String(clientMsgId || "")) || typeof content !== "string" || !content.trim() || content.length > 64000 || !["done", "failed"].includes(status)) {
      throw new Error("External bot reply cannot be projected.");
    }
    const projectDirect = () => {
      const room = repo.getRoom(roomId);
      const member = room && repo.listMembers(roomId).find((item) => item.id === memberId && item.botId === botId && item.engine === "external");
      if (!room || !member) throw new Error("External bot reply cannot be projected.");
      const previous = repo.getMessageByClientMsgId(roomId, clientMsgId);
      if (previous) {
        if (previous.senderId !== memberId || previous.content !== content || previous.meta?.originBotId !== botId || previous.meta?.deliveryId !== deliveryId) throw new Error("External bot reply projection conflict.");
        return { message: previous, inserted: false };
      }
      if (repo.hasMessageTombstone?.(roomId, clientMsgId)) {
        return { message: null, inserted: false, cleared: true };
      }
      const message = repo.appendMessage({ roomId, senderKind: "agent", senderId: memberId, senderAlias: member.alias, role: "assistant", kind: "result", content, status: status === "done" ? "ok" : "failed", clientMsgId, meta: { origin: "external_bot", originBotId: botId, deliveryId } });
      if (message.senderId !== memberId || message.content !== content || message.meta?.originBotId !== botId || message.meta?.deliveryId !== deliveryId) throw new Error("External bot reply projection conflict.");
      return { message, inserted: true };
    };
    let outcome;
    if (typeof getExternalAuthority === "function") {
      const authority = await getExternalAuthority();
      authority.bindRoomDb?.(activeDb);
      if (typeof authority.projectInboxReply === "function" && credentialHash) {
        outcome = authority.projectInboxReply({ botId, credentialHash, deliveryId, clientMsgId, isCurrentMember: isExternalBotMember, projectInMemory: projectDirect });
      } else {
        if (credentialHash && !authority.isScopeAuthorized?.(botId, credentialHash, "bot_reply")) throw new Error("Inbox reply is not authorized");
        outcome = projectDirect();
      }
    } else {
      outcome = projectDirect();
    }
    if (outcome?.inserted && outcome.message) emit({ type: "room_message", roomId, message: outcome.message });
    return outcome?.message || null;
  }

  async function postAgentMessage(
    roomId,
    {
      memberId = "",
      alias = "",
      content = "",
      parentSeq = 0,
      chainId = "",
      chainStep = 0,
      taskId = "",
      kind = "result",
      status = "ok",
      telemetry = {},
      isArbitration = false,
      isBypassArbiter = false,
      source = "",
      fromTerminal = false,
      caller = null,
      peerDeviceId = "",
    } = {}
  ) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const members = repo.listMembers(room.id);
    const normalizedAlias = String(alias || "").trim().replace(/^@+/, "");
    let member =
      (memberId ? members.find((m) => m.id === memberId) : null) ||
      (normalizedAlias
        ? members.find(
            (m) =>
              m.alias.toLowerCase() === normalizedAlias.toLowerCase() ||
              (m.sessionKey && m.sessionKey.toLowerCase() === normalizedAlias.toLowerCase())
          )
        : null) ||
      null;

    if (!member && !fromTerminal && source === "room_post") {
      member = resolveMemberForRoomPost(room.id, members, {
        alias: normalizedAlias,
        caller,
        peerDeviceId,
      });
    }

    const activeBinding = !fromTerminal
      ? findActiveTaskBinding(room.id, {
          memberId: member?.id || "",
          taskId,
          allowSingleRoomFallback: source === "room_post" && !member && isGenericRoomPostAlias(normalizedAlias),
        })
      : null;
    if (!member && activeBinding?.memberId) {
      member = members.find((m) => m.id === activeBinding.memberId) || null;
    }

    const effectiveParentSeq = parentSeq || activeBinding?.parentSeq || 0;
    const effectiveChainId = chainId || activeBinding?.chainId || "";
    const effectiveChainStep = chainStep || activeBinding?.chainStep || 0;
    const effectiveTaskId = taskId || activeBinding?.taskId || "";
    const effectiveIsArbitration = Boolean(isArbitration || activeBinding?.isArbitration);
    const effectiveIsBypassArbiter = Boolean(isBypassArbiter || activeBinding?.isBypassArbiter);

    const rawText = String(content || "").trim();
    const expectedAckToken = String(member?.policyAckToken || repo.getGlobalPolicy()?.policyAckToken || "").trim();
    if (member && member.policyAckToken && !member.policyAcked && rawText.includes(member.policyAckToken)) {
      repo.updateMember(member.id, { policyAcked: true });
    }
    const strippedText = stripInternalPolicyTokens(rawText, expectedAckToken);
    const text = strippedText || (rawText ? "Confirmed." : "");
    const mentions = parseMessageMentions(text, members);

    const msg = repo.appendMessage({
      roomId: room.id,
      parentSeq: effectiveParentSeq,
      senderKind: effectiveIsArbitration ? "arbiter" : "agent",
      senderId: member?.id || normalizedAlias || "agent",
      senderAlias: member?.alias || normalizedAlias || "agent",
      senderDeviceId: member?.deviceId || getSelfDeviceInfo().deviceId,
      senderEngine: member?.engine || "",
      senderSessionKey: member?.sessionKey || "",
      role: "assistant",
      kind: effectiveIsArbitration ? "arbitration" : kind,
      content: text,
      mentions: mentions.tokens,
      chainId: effectiveChainId,
      chainStep: effectiveChainStep,
      taskId: effectiveTaskId,
      status,
      telemetry: {
        ...telemetry,
        ...(member?.sessionKey ? { sessionKey: member.sessionKey } : {}),
        ...(member?.engine ? { engine: member.engine } : {}),
        ...(member?.deviceLabel ? { deviceLabel: member.deviceLabel } : {}),
      },
    });
    if (activeBinding) {
      if (!Array.isArray(activeBinding.toolPostedMessages)) activeBinding.toolPostedMessages = [];
      activeBinding.toolPostedMessages.push({
        seq: msg.seq,
        id: msg.id,
        content: msg.content,
        postedAt: Date.now(),
      });
    }
    emit({ type: "room_message", roomId: room.id, message: msg });

    const activeChain = effectiveChainId
      ? repo.getChain(effectiveChainId)
      : room.activeChainId
      ? repo.getChain(room.activeChainId)
      : null;
    const master = getMasterMember(room.id);

    // Handle Arbitration Verdict response
    if (effectiveIsArbitration && activeChain && activeChain.status === "arbitrating") {
      const verdict = parseArbitrationVerdict(text) || {
        verdict: effectiveIsBypassArbiter ? "TRIP_BREAKER" : "FINALIZE",
        delta: 0,
        reason: summarizeLine(text, 160),
      };
      if (verdict.verdict === "CONTINUE") {
        const nextSoft = Math.min(activeChain.hardLimit, activeChain.softLimit + verdict.delta);
        repo.updateChain(activeChain.chainId, {
          softLimit: nextSoft,
          status: "active",
          lastVerdict: `CONTINUE +${verdict.delta}`,
        });
        repo.updateRoom(room.id, { status: "ready" });
        const sysMsg = repo.appendMessage({
          roomId: room.id,
          parentSeq: msg.seq,
          senderKind: "system",
          senderId: "arbiter",
          senderAlias: "ARBITER",
          role: "system",
          kind: "arbitration",
          content: `[ARBITRATION APPROVED] CONTINUE +${verdict.delta} (next soft checkpoint: ${nextSoft}/${activeChain.hardLimit}).`,
          summary: `CONTINUE +${verdict.delta} (${nextSoft}/${activeChain.hardLimit})`,
          chainId: activeChain.chainId,
          chainStep: activeChain.stepCount,
          status: "ok",
          meta: { verdict },
        });
        emit({ type: "room_message", roomId: room.id, message: sysMsg });
        emit({ type: "room_updated", roomId: room.id, action: "arbitration_continue" });
      } else if (verdict.verdict === "FINALIZE") {
        repo.updateChain(activeChain.chainId, {
          status: "finalized",
          lastVerdict: "FINALIZE",
        });
        repo.updateRoom(room.id, { status: "ready" });
        emit({ type: "room_updated", roomId: room.id, action: "arbitration_finalized" });
        return { ok: true, message: msg, verdict };
      } else {
        repo.updateChain(activeChain.chainId, {
          status: "tripped",
          lastVerdict: "TRIP_BREAKER",
        });
        repo.updateRoom(room.id, { status: "tripped" });
        const tripMsg = repo.appendMessage({
          roomId: room.id,
          parentSeq: msg.seq,
          senderKind: "system",
          senderId: "breaker",
          senderAlias: "CIRCUIT-BREAKER",
          role: "system",
          kind: "breaker",
          content: `[ARBITRATION BREAKER] ${verdict.reason || "Relay chain halted by semantic arbiter."}`,
          summary: verdict.reason || "Halted by semantic arbiter",
          chainId: activeChain.chainId,
          chainStep: activeChain.stepCount,
          status: "tripped",
          meta: { verdict },
        });
        emit({ type: "room_message", roomId: room.id, message: tripMsg });
        emit({ type: "room_updated", roomId: room.id, action: "arbitration_tripped" });
        return { ok: true, message: msg, verdict };
      }
    }

    // Automatic relay when Master (or approved CONTINUE) @mentions workers in the room
    const latestChain = activeChain ? repo.getChain(activeChain.chainId) : null;
    const relayTargets = mentions.matchedMembers.filter((m) => !isHumanMember(m) && m.id !== member?.id);
    const relayAllowed = Boolean(
      !localWorkrooms &&
      latestChain &&
        latestChain.status === "active" &&
        member &&
        master &&
        member.id === master.id &&
        relayTargets.length > 0
    );

    const relayedDispatches = [];
    if (relayAllowed) {
      const parsedSlash = parseSlashPresetCommand(text);
      for (const targetMember of relayTargets) {
        const curChain = repo.getChain(latestChain.chainId);
        if (!curChain || curChain.status !== "active") break;
        const hash = computeDispatchHash({
          fromAlias: member.alias,
          toAlias: targetMember.alias,
          prompt: text,
        });
        const budgetEval = evaluateChainBudget({
          chain: curChain,
          nextEntry: {
            hash,
            senderAlias: member.alias,
            targetAlias: targetMember.alias,
          },
        });
        if (budgetEval.decision !== "allow") {
          const haltRes = await runChainArbiterOrBreaker({
            room: repo.getRoom(room.id),
            chain: curChain,
            budgetEval,
            parentSeq: msg.seq,
            excludeMemberIds: [member.id, targetMember.id],
          });
          if (haltRes.halted) break;
        } else {
          repo.updateChain(curChain.chainId, {
            stepCount: budgetEval.nextStep,
            dispatchHashes: budgetEval.history,
          });
        }
        const dispatchRes = await dispatchMemberTask({
          room: repo.getRoom(room.id),
          member: targetMember,
          prompt: text,
          anchorUri: msg.anchorUri,
          parentSeq: msg.seq,
          chainId: curChain.chainId,
          chainStep: budgetEval.nextStep,
          senderAlias: member.alias,
          dispatchSource: "master_relay",
          preset: parsedSlash.presetId || "",
        });
        relayedDispatches.push({
          memberId: targetMember.id,
          alias: targetMember.alias,
          ok: dispatchRes.ok,
          taskId: dispatchRes.taskId || "",
        });
      }
    }

    return { ok: true, message: msg, relayedDispatches };
  }

  async function handleTaskTerminal(task) {
    if (closed || !task?.taskId || !TERMINAL_TASK_STATUSES.has(task.status)) return;
    const dedupeKey = `${task.taskId}:${task.status}`;
    if (handledTerminalTasks.has(dedupeKey)) return;
    const binding = taskBindings.get(task.taskId);
    if (!binding) return;
    handledTerminalTasks.add(dedupeKey);
    if (handledTerminalTasks.size > 2000) {
      const oldest = handledTerminalTasks.values().next().value;
      if (oldest) handledTerminalTasks.delete(oldest);
    }
    taskBindings.delete(task.taskId);
    maybeStopRemoteTaskPoller();

    const room = repo.getRoom(binding.roomId);
    const member = repo.getMember(binding.memberId);
    if (!room || !member) return;

    const durationMs = Math.max(0, Date.now() - Number(binding.startedAt || Date.now()));
    const outputRead = binding.isRemote ? null : agentHub?.store?.readTaskOutput?.(task.taskId, { maxChars: 6000 });
    const resultText =
      String(task.result?.summary || "").trim() ||
      String(task._remoteOutputText || outputRead?.text || "").trim() ||
      String(task.error?.message || task.statusMessage || task.status).trim();

    if (localWorkrooms && ((task.sessionId && task.sessionId !== member.sessionId) ||
        (task.engine && task.engine !== member.engine))) {
      repo.updateMember(member.id, { status: "error", currentTaskId: "" });
      emit({ type: "room_updated", roomId: room.id, action: "session_mismatch" });
      return;
    }
    const nextSessionId = String(task.sessionId || member.sessionId || "").trim();
    const nextEngine = String(task.engine || member.engine || "").trim();
    const nextSessionKey = nextEngine && nextSessionId ? `${nextEngine}:${nextSessionId}` : member.sessionKey;
    const nextStatus = task.status === "failed" ? "error" : "ready";

    const updatedMember = repo.updateMember(member.id, {
      ...(nextSessionId ? { sessionId: nextSessionId, sessionKey: nextSessionKey } : {}),
      ...(nextEngine ? { engine: nextEngine } : {}),
      status: nextStatus,
      currentTaskId: "",
      telemetry: {
        phase: task.status,
        durationMs,
        toolCount: Number(task.toolCount || task.result?.toolCount || 0),
        lastTaskId: task.taskId,
      },
    });

    if (task.status === "cancelled") {
      emit({ type: "room_updated", roomId: room.id, action: "task_cancelled", memberId: member.id });
      return;
    }

    const toolPosts = Array.isArray(binding.toolPostedMessages) ? binding.toolPostedMessages : [];
    const lastToolPost = toolPosts.length > 0 ? toolPosts[toolPosts.length - 1] : null;
    const expectedAckToken = String(member?.policyAckToken || repo.getGlobalPolicy()?.policyAckToken || "").trim();
    const cleanedTerminalText = stripInternalPolicyTokens(resultText, expectedAckToken);
    const suppressDuplicateTerminalPost = Boolean(
      lastToolPost &&
        task.status === "completed" &&
        shouldSuppressTerminalPostAfterRoomPost(cleanedTerminalText, toolPosts)
    );

    let postRes = null;
    if (suppressDuplicateTerminalPost) {
      const updatedMsg = repo.updateMessageBySeq(room.id, lastToolPost.seq, {
        status: "ok",
        telemetry: {
          durationMs,
          taskStatus: task.status,
          toolCount: Number(task.toolCount || task.result?.toolCount || 0),
          sessionKey: updatedMember.sessionKey,
          engine: updatedMember.engine,
          deviceLabel: updatedMember.deviceLabel,
        },
        meta: {
          terminalDeduped: true,
        },
      });
      postRes = {
        ok: true,
        message: updatedMsg || repo.getMessageBySeq(room.id, lastToolPost.seq),
        deduped: true,
      };
      emit({
        type: "room_updated",
        roomId: room.id,
        action: "message_telemetry_updated",
        memberId: updatedMember.id,
        seq: lastToolPost.seq,
      });
    } else {
      postRes = await postAgentMessage(room.id, {
        memberId: updatedMember.id,
        content: resultText,
        parentSeq: binding.parentSeq,
        chainId: binding.chainId,
        chainStep: binding.chainStep,
        taskId: task.taskId,
        kind: "result",
        status: task.status === "failed" ? "error" : "ok",
        telemetry: {
          durationMs,
          taskStatus: task.status,
          toolCount: Number(task.toolCount || task.result?.toolCount || 0),
          sessionKey: updatedMember.sessionKey,
          engine: updatedMember.engine,
          deviceLabel: updatedMember.deviceLabel,
        },
        isArbitration: Boolean(binding.isArbitration),
        isBypassArbiter: Boolean(binding.isBypassArbiter),
        fromTerminal: true,
      });
    }

    const effectiveSummaryText = String(postRes?.message?.content || resultText).trim();

    const eventName = task.status === "failed" ? "on_task_failed" : "on_task_completed";
    void fireOutboundWebhooks(room.id, eventName, {
      memberId: updatedMember.id,
      alias: updatedMember.alias,
      taskId: task.taskId,
      status: task.status,
      message: postRes.message,
    }).catch(() => {});

    // Check if any member still running
    const allMembers = repo.listMembers(room.id);
    const anyStillRunning = allMembers.some((m) => m.status === "running" || m.status === "waiting");
    const latestRoom = repo.getRoom(room.id);
    if (!anyStillRunning && latestRoom && latestRoom.status === "running") {
      repo.updateRoom(room.id, { status: "ready" });
    }

    // Reverse wakeup to Master when a Worker finishes (via task_lifecycle triggers)
    const master = getMasterMember(room.id);
    if (
      localWorkrooms ||
      binding.isArbitration ||
      !master ||
      updatedMember.id === master.id ||
      !binding.chainId
    ) {
      emit({ type: "room_updated", roomId: room.id, action: "task_finished", memberId: updatedMember.id });
      return;
    }

    const chain = repo.getChain(binding.chainId);
    if (!chain || chain.status !== "active") {
      emit({ type: "room_updated", roomId: room.id, action: "task_finished", memberId: updatedMember.id });
      return;
    }

    const lifecycleTriggers = repo.listTriggers(room.id).filter((t) =>
      matchTaskLifecycleTrigger(t, {
        eventName,
        memberRole: updatedMember.role,
        memberAlias: updatedMember.alias,
        status: task.status,
        stepCount: chain.stepCount,
        softLimit: chain.softLimit,
      }).matched
    );

    const isHumanDirectChatDispatch = Boolean(
      binding.dispatchSource === "human_direct_mention" &&
        Number(binding.chainStep || 0) === 0 &&
        !latestRoom?.orchestratorOnly &&
        !binding.preset
    );
    const wakeMasterTriggers = lifecycleTriggers.filter((t) => {
      const isWakeMaster =
        t.action?.kind === "wake_master_review" || t.builtinKey === BUILTIN_TRIGGER_KEYS.WORKER_DONE_TO_MASTER;
      if (!isWakeMaster) return false;
      if (isHumanDirectChatDispatch && !t.config?.includeHumanDirect) return false;
      return true;
    });
    if (wakeMasterTriggers.length === 0) {
      emit({ type: "room_updated", roomId: room.id, action: "task_finished", memberId: updatedMember.id });
      return;
    }

    for (const trg of wakeMasterTriggers) {
      repo.recordTriggerFire(trg.id, { status: "fired" });
      emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });
    }

    const returnHash = computeDispatchHash({
      fromAlias: updatedMember.alias,
      toAlias: master.alias,
      prompt: `${eventName}:${summarizeLine(effectiveSummaryText, 240)}`,
    });
    const budgetEval = evaluateChainBudget({
      chain,
      nextEntry: {
        hash: returnHash,
        senderAlias: updatedMember.alias,
        targetAlias: master.alias,
      },
    });

    if (budgetEval.decision !== "allow") {
      await runChainArbiterOrBreaker({
        room: repo.getRoom(room.id),
        chain,
        budgetEval,
        parentSeq: postRes.message.seq,
        excludeMemberIds: [updatedMember.id],
      });
      return;
    }

    repo.updateChain(chain.chainId, {
      stepCount: budgetEval.nextStep,
      dispatchHashes: budgetEval.history,
    });

    const reviewPrompt = [
      `[WORKER RESULT · @${updatedMember.alias} (${task.status})]`,
      `Anchor: ${postRes.message.anchorUri}`,
      `Summary: ${summarizeLine(effectiveSummaryText, 500)}`,
      "Review this worker outcome. If complete, synthesize the final answer for the user without @mentioning workers; otherwise delegate the next concrete step via @<workerAlias>.",
    ].join("\n");

    await dispatchMemberTask({
      room: repo.getRoom(room.id),
      member: master,
      prompt: reviewPrompt,
      anchorUri: postRes.message.anchorUri,
      parentSeq: postRes.message.seq,
      chainId: chain.chainId,
      chainStep: budgetEval.nextStep,
      senderAlias: updatedMember.alias,
      dispatchSource: "worker_review",
    });
  }

  async function killRoom(roomId, { reason = "Room Kill-Switch triggered by user" } = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const activeChains = repo.listActiveChains(room.id);
    for (const ch of activeChains) {
      repo.updateChain(ch.chainId, { status: "killed", lastVerdict: "KILLED" });
    }
    const members = repo.listMembers(room.id);
    const self = getSelfDeviceInfo();
    const cancelledTasks = [];
    for (const m of members) {
      const tid = m.currentTaskId;
      if (tid) {
        taskBindings.delete(tid);
        const isRemote = Boolean(m.deviceId && m.deviceId !== self.deviceId && peerGateway);
        try {
          if (isRemote) {
            await peerGateway.callTool(
              "agent_result",
              { device: m.deviceId, task_id: tid, action: "cancel", message: reason },
              { kind: "secret-key" }
            );
          } else if (agentHub?.getOrUpdateResult) {
            await agentHub.getOrUpdateResult({ task_id: tid, action: "cancel", message: reason });
          }
          cancelledTasks.push(tid);
        } catch {}
      }
      if (m.currentTaskId || m.status === "running" || m.status === "waiting") {
        repo.updateMember(m.id, {
          status: "ready",
          currentTaskId: "",
          telemetry: { phase: "killed" },
        });
      }
    }
    maybeStopRemoteTaskPoller();
    repo.updateRoom(room.id, { status: "killed", activeChainId: "" });
    const killMsg = repo.appendMessage({
      roomId: room.id,
      senderKind: "system",
      senderId: "kill-switch",
      senderAlias: "KILL-SWITCH",
      role: "system",
      kind: "kill",
      content: `[ROOM KILL-SWITCH] ${reason} (cancelled ${cancelledTasks.length} active task(s), halted ${activeChains.length} chain(s)).`,
      summary: `Kill-Switch halted ${cancelledTasks.length} task(s)`,
      status: "cancelled",
      meta: { cancelledTasks, haltedChains: activeChains.map((c) => c.chainId) },
    });
    emit({ type: "room_message", roomId: room.id, message: killMsg });
    emit({ type: "room_killed", roomId: room.id, cancelledTasks });
    emit({ type: "room_updated", roomId: room.id, action: "killed" });
    return {
      ok: true,
      roomId: room.id,
      cancelledTasks,
      haltedChains: activeChains.length,
      message: killMsg,
    };
  }

  function readRoomContext({ roomId = "", anchor = "", around = 6, limit = 20 } = {}) {
    let targetRoomId = String(roomId || "").trim();
    let targetSeq = 0;
    if (anchor) {
      const parsed = parseRoomAnchorUri(anchor);
      if (!parsed) throw new Error(`Invalid room anchor URI: ${anchor}`);
      targetRoomId = parsed.roomId;
      targetSeq = parsed.seq;
    }
    const room = repo.getRoom(targetRoomId);
    if (!room) throw new Error(`Room not found: ${targetRoomId}`);
    const members = ensureRoomOwnerMember(room.id);
    const windowSize = Math.max(1, Math.min(30, Number(around) || 6));
    const messages =
      targetSeq > 0
        ? repo.getMessagesRange(room.id, Math.max(1, targetSeq - windowSize), targetSeq + windowSize)
        : repo.listMessages(room.id, { limit: Math.max(1, Math.min(50, Number(limit) || 20)) });
    return {
      ok: true,
      room: enrichRoomSummary(room, { members }),
      anchor: targetSeq > 0 ? buildRoomAnchorUri(room.id, targetSeq) : "",
      targetSeq,
      roster: members.map((m) => ({
        id: m.id,
        alias: m.alias,
        displayName: m.displayName,
        nickname: m.nickname,
        kind: m.kind,
        role: m.role,
        engine: m.engine,
        deviceId: m.deviceId,
        deviceLabel: m.deviceLabel,
        sessionKey: m.sessionKey,
        status: m.status,
      })),
      messages,
    };
  }

  function listTriggers(roomId) {
    return repo.listTriggers(roomId);
  }

  function createTrigger(roomId, input = {}) {
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const tType = String(input.triggerType || input.trigger_type || "").trim();
    if (!TRIGGER_TYPES.includes(tType)) {
      throw new Error(`Unsupported triggerType '${tType}'. Expected one of: ${TRIGGER_TYPES.join(", ")}`);
    }
    const created = repo.createTrigger({ ...input, roomId: room.id, triggerType: tType });
    emit({ type: "room_updated", roomId: room.id, action: "trigger_created", triggerId: created.id });
    return created;
  }

  function updateTrigger(roomId, triggerId, patch = {}) {
    const cur = repo.getTrigger(triggerId);
    if (!cur || cur.roomId !== roomId) return null;
    const updated = repo.updateTrigger(triggerId, patch);
    if (cur.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER && patch.config?.softLimit !== undefined) {
      repo.updateRoom(roomId, {
        chainSoftLimit: Number(patch.config.softLimit) || 10,
        ...(patch.config.hardLimit !== undefined ? { chainHardLimit: Number(patch.config.hardLimit) || 50 } : {}),
      });
    }
    emit({ type: "room_updated", roomId, action: "trigger_updated", triggerId });
    return updated;
  }

  function deleteTrigger(roomId, triggerId) {
    const cur = repo.getTrigger(triggerId);
    if (!cur || cur.roomId !== roomId) return false;
    const ok = repo.deleteTrigger(triggerId);
    if (ok) emit({ type: "room_updated", roomId, action: "trigger_deleted", triggerId });
    return ok;
  }

  async function runScheduleProbeTrigger(roomId, triggerId) {
    requireAgentDispatchEnabled();
    const room = repo.getRoom(roomId);
    const trg = repo.getTrigger(triggerId);
    if (!room || !trg || trg.roomId !== room.id) {
      throw new Error("Schedule trigger not found.");
    }
    const probeRes = await evaluateScheduleProbe(trg, {
      execProbeFn,
      cwd: room.cwd || config?.state?.allowedRoots?.[0] || process.cwd(),
    });
    if (!probeRes.shouldWake) {
      repo.recordTriggerFire(trg.id, { status: "skipped", error: probeRes.reason || "", increment: false });
      return { ok: true, woken: false, skipped: true, probe: probeRes };
    }

    repo.recordTriggerFire(trg.id, { status: "fired", error: "", increment: true });
    const members = repo.listMembers(room.id);
    const master = getMasterMember(room.id);
    const targetAlias = String(trg.action?.targetAlias || "").trim();
    const targetMember =
      (targetAlias ? members.find((m) => !isHumanMember(m) && m.alias.toLowerCase() === targetAlias.toLowerCase()) : null) || master;
    const outSnippet = summarizeLine(probeRes.stdout || probeRes.reason, 400);
    const promptTpl = String(trg.action?.promptTemplate || "").trim();
    const rendered = promptTpl
      ? promptTpl.replace(/\{\{\s*stdout\s*\}\}/gi, probeRes.stdout || "").replace(/\{\{\s*summary\s*\}\}/gi, outSnippet)
      : `[Schedule Probe: ${trg.name}] Probe matched (exit=${probeRes.exitCode}). Output:\n${probeRes.stdout || "(empty)"}`;

    const msg = repo.appendMessage({
      roomId: room.id,
      senderKind: "trigger",
      senderId: trg.id,
      senderAlias: trg.name,
      role: "system",
      kind: "trigger",
      content: rendered,
      summary: `[Probe] ${trg.name}: ${summarizeLine(outSnippet, 120)}`,
      status: "ok",
      meta: { triggerId: trg.id, exitCode: probeRes.exitCode },
    });
    emit({ type: "room_message", roomId: room.id, message: msg });
    emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });

    let dispatchRes = null;
    if (targetMember) {
      const chain = repo.createChain({
        roomId: room.id,
        rootSeq: msg.seq,
        softLimit: room.chainSoftLimit,
        hardLimit: room.chainHardLimit,
      });
      dispatchRes = await dispatchMemberTask({
        room,
        member: targetMember,
        prompt: rendered,
        anchorUri: msg.anchorUri,
        parentSeq: msg.seq,
        chainId: chain.chainId,
        chainStep: 0,
        senderAlias: trg.name,
        dispatchSource: "schedule_probe",
      });
    }
    return { ok: true, woken: Boolean(targetMember), skipped: false, probe: probeRes, message: msg, dispatch: dispatchRes };
  }

  async function handleInboundWebhook(roomId, triggerId, { token = "", headers = {}, body = {} } = {}) {
    if (config?.state?.allowAgents === false) return { ok: false, status: 403, error: "ALLOW_AGENTS is disabled in LocalMCP settings." };
    const room = repo.getRoom(roomId);
    const trg = repo.getTrigger(triggerId);
    if (!room || !trg || trg.roomId !== room.id) {
      return { ok: false, status: 404, error: "Room or webhook trigger not found." };
    }
    const verified = verifyInboundWebhook(trg, { token, headers, body });
    if (!verified.ok) {
      repo.recordTriggerFire(trg.id, { status: "error", error: verified.error, increment: false });
      return verified;
    }
    repo.recordTriggerFire(trg.id, { status: "fired", error: "", increment: true });
    const members = repo.listMembers(room.id);
    const master = getMasterMember(room.id);
    const targetAlias = String(trg.action?.targetAlias || "").trim();
    const targetMember =
      (targetAlias ? members.find((m) => !isHumanMember(m) && m.alias.toLowerCase() === targetAlias.toLowerCase()) : null) || master;

    const msg = repo.appendMessage({
      roomId: room.id,
      senderKind: "trigger",
      senderId: trg.id,
      senderAlias: trg.name,
      role: "system",
      kind: "trigger",
      content: verified.renderedPrompt,
      summary: `[Webhook] ${trg.name}: ${summarizeLine(verified.summary, 120)}`,
      status: "ok",
      meta: { triggerId: trg.id, webhook: true },
    });
    emit({ type: "room_message", roomId: room.id, message: msg });
    emit({ type: "room_trigger_fired", roomId: room.id, triggerId: trg.id, ok: true });

    let dispatchRes = null;
    if (targetMember) {
      const chain = repo.createChain({
        roomId: room.id,
        rootSeq: msg.seq,
        softLimit: room.chainSoftLimit,
        hardLimit: room.chainHardLimit,
      });
      dispatchRes = await dispatchMemberTask({
        room,
        member: targetMember,
        prompt: verified.renderedPrompt,
        anchorUri: msg.anchorUri,
        parentSeq: msg.seq,
        chainId: chain.chainId,
        chainStep: 0,
        senderAlias: trg.name,
        dispatchSource: "webhook",
      });
    }
    return { ok: true, status: 200, message: msg, dispatch: dispatchRes };
  }

  async function dispatchRoomFromMcp({ roomId, target = "", prompt = "", preset = "", fromAgent = "" } = {}) {
    requireAgentDispatchEnabled();
    const room = repo.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const members = repo.listMembers(room.id);
    const aiMembers = members.filter((m) => !isHumanMember(m));
    const master = getMasterMember(room.id);
    const cleanTarget = String(target || "").trim().replace(/^@+/, "");
    const targetMember =
      (cleanTarget
        ? aiMembers.find(
            (m) =>
              m.alias.toLowerCase() === cleanTarget.toLowerCase() ||
              m.id === cleanTarget ||
              m.sessionKey === cleanTarget
          )
        : null) || master;
    if (!targetMember) {
      throw new Error(`No matching AI member found in room '${room.id}' for target '${target || "master"}'.`);
    }
    const senderAlias = String(fromAgent || "agent").replace(/^room:[^:]+:/, "") || "agent";
    const chain =
      (room.activeChainId ? repo.getChain(room.activeChainId) : null) ||
      repo.createChain({
        roomId: room.id,
        softLimit: room.chainSoftLimit,
        hardLimit: room.chainHardLimit,
      });

    const dispatchMsg = repo.appendMessage({
      roomId: room.id,
      senderKind: "agent",
      senderId: senderAlias,
      senderAlias,
      role: "assistant",
      kind: "dispatch",
      content: `@${targetMember.alias} ${String(prompt || "").trim()}`,
      mentions: [targetMember.alias],
      chainId: chain.chainId,
      chainStep: chain.stepCount,
      status: "ok",
    });
    emit({ type: "room_message", roomId: room.id, message: dispatchMsg });

    const hash = computeDispatchHash({ fromAlias: senderAlias, toAlias: targetMember.alias, prompt });
    const budgetEval = evaluateChainBudget({
      chain,
      nextEntry: { hash, senderAlias, targetAlias: targetMember.alias },
    });
    if (budgetEval.decision !== "allow") {
      const haltRes = await runChainArbiterOrBreaker({
        room,
        chain,
        budgetEval,
        parentSeq: dispatchMsg.seq,
        excludeMemberIds: [targetMember.id],
      });
      if (haltRes.halted) {
        return {
          ok: true,
          roomId: room.id,
          anchorUri: dispatchMsg.anchorUri,
          halted: true,
          arbitrationMode: haltRes.mode,
        };
      }
    } else {
      repo.updateChain(chain.chainId, {
        stepCount: budgetEval.nextStep,
        dispatchHashes: budgetEval.history,
      });
    }

    const res = await dispatchMemberTask({
      room,
      member: targetMember,
      prompt,
      anchorUri: dispatchMsg.anchorUri,
      parentSeq: dispatchMsg.seq,
      chainId: chain.chainId,
      chainStep: budgetEval.nextStep,
      senderAlias,
      dispatchSource: "mcp_dispatch",
      preset,
    });
    return {
      ok: res.ok,
      roomId: room.id,
      anchorUri: dispatchMsg.anchorUri,
      member: { id: targetMember.id, alias: targetMember.alias, engine: targetMember.engine },
      task: {
        taskId: res.taskId,
        status: res.status,
        engine: res.engine,
        sessionId: res.sessionId,
      },
    };
  }

  function getRosterSummaryForMesh() {
    return listRooms()
      .slice(0, 8)
      .map((r) => ({
        id: r.id,
        title: r.title,
        masterAlias: r.masterAlias,
        orchestratorOnly: r.orchestratorOnly,
        memberCount: r.memberCount,
        deviceCount: r.deviceCount,
        members: repo
          .listMembers(r.id)
          .filter((m) => !isHumanMember(m))
          .map((m) => ({
            alias: m.alias,
            role: m.role,
            engine: m.engine,
            deviceLabel: m.deviceLabel,
            status: m.status,
          })),
      }));
  }

  function evaluateMemberCapabilityPolicy(memberOrTemplate, { providedAckToken = "", violatesPolicy = false, enabledCapabilities = null } = {}) {
    const restrictedSandbox = Boolean(memberOrTemplate?.restrictedSandbox);
    const requiredAck = String(memberOrTemplate?.policyAckToken || "").trim();
    const provided = String(providedAckToken || "").trim();
    const policyAcked = Boolean(memberOrTemplate?.policyAcked) || (Boolean(requiredAck) && provided === requiredAck);
    const fullCaps = Array.isArray(enabledCapabilities)
      ? enabledCapabilities
      : [
          "read",
          ...(config?.state?.allowWrites !== false ? ["write"] : []),
          ...(config?.state?.allowShell !== false ? ["shell"] : []),
          ...(config?.state?.allowAgents !== false ? ["agents", "collab"] : []),
        ];
    if (violatesPolicy) {
      return {
        capabilityTier: "readonly",
        policyAcked,
        restrictedSandbox,
        grantedCapabilities: ["read"],
        reason: "policy_violation",
      };
    }
    if (restrictedSandbox) {
      return {
        capabilityTier: "readonly",
        policyAcked,
        restrictedSandbox: true,
        grantedCapabilities: ["read"],
        reason: "restricted_sandbox_opt_in",
      };
    }
    if (requiredAck && !policyAcked) {
      return {
        capabilityTier: "readonly",
        policyAcked: false,
        restrictedSandbox: false,
        grantedCapabilities: ["read"],
        reason: "policy_ack_required",
        requiredPolicyAckToken: requiredAck,
      };
    }
    return {
      capabilityTier: "full",
      policyAcked: true,
      restrictedSandbox: false,
      grantedCapabilities: fullCaps,
      reason: "policy_acked_full_capability",
    };
  }

  function ackMemberPolicy(roomId, memberId, { policyAckToken = "" } = {}) {
    const member = repo.getMember(memberId);
    if (!member || member.roomId !== String(roomId || "").trim()) {
      throw new Error(`Member not found: ${memberId}`);
    }
    const expected = String(member.policyAckToken || repo.getGlobalPolicy().policyAckToken || "").trim();
    const provided = String(policyAckToken || "").trim();
    if (expected && provided !== expected) {
      throw new Error("Invalid POLICY_ACK token.");
    }
    const updated = repo.updateMember(member.id, { policyAcked: true });
    emit({ type: "room_updated", roomId: member.roomId, action: "policy_acked", memberId: member.id });
    return {
      member: updated,
      policy: evaluateMemberCapabilityPolicy(updated, { providedAckToken: provided }),
    };
  }

  async function createPendingQuestion(input = {}) {
    const self = getSelfDeviceInfo();
    const roomId = String(input.roomId || input.room_id || "").trim();
    const room = roomId ? repo.getRoom(roomId) : null;
    const question = repo.createPendingQuestion({
      roomId: room ? room.id : roomId,
      sessionKey: String(input.sessionKey || input.session_key || "").trim(),
      callerAgent: String(input.callerAgent || input.caller_agent || input.from_agent || "agent").trim(),
      engine: String(input.engine || "").trim(),
      deviceId: String(input.deviceId || input.device_id || self.deviceId).trim(),
      title: String(input.title || input.question || input.message || "").trim(),
      contextSummary: String(input.contextSummary || input.context_summary || input.message || "").trim(),
      options: Array.isArray(input.options) ? input.options : [],
      multiSelect: Boolean(input.multiSelect ?? input.multi_select),
      allowFreeText: input.allowFreeText !== false && input.allow_free_text !== false,
      meta: input.meta && typeof input.meta === "object" ? input.meta : {},
    });

    let ledgerMessage = null;
    if (room) {
      ledgerMessage = repo.appendMessage({
        roomId: room.id,
        senderKind: "agent",
        senderId: question.callerAgent || "agent",
        senderAlias: question.callerAgent || "agent",
        senderDeviceId: question.deviceId,
        senderEngine: question.engine,
        senderSessionKey: question.sessionKey,
        role: "assistant",
        kind: "question",
        content: question.contextSummary && question.contextSummary !== question.title
          ? `${question.title}\n\n${question.contextSummary}`
          : question.title,
        summary: `[Ask User] ${summarizeLine(question.title, 110)}`,
        status: "pending",
        meta: {
          questionId: question.id,
          title: question.title,
          contextSummary: question.contextSummary,
          options: question.options,
          multiSelect: question.multiSelect,
          allowFreeText: question.allowFreeText,
          questionStatus: "pending",
        },
      });
      emit({ type: "room_message", roomId: room.id, message: ledgerMessage });
      const roomTriggers = repo.listTriggers(room.id);
      for (const trg of roomTriggers) {
        if (!trg.enabled || trg.triggerType !== "webhook") continue;
        if (String(trg.config?.direction || "inbound").toLowerCase() !== "outbound") continue;
        const events = Array.isArray(trg.config?.events) ? trg.config.events : [];
        if (events.length > 0 && !events.includes("on_ask_user") && !events.includes("*")) continue;
        void sendOutboundWebhook(trg, {
          event: "on_ask_user",
          roomId: room.id,
          questionId: question.id,
          title: question.title,
          options: question.options,
          callerAgent: question.callerAgent,
          sessionKey: question.sessionKey,
        })
          .then((res) => {
            repo.recordTriggerFire(trg.id, { status: res.ok ? "fired" : "error", error: res.error || "" });
          })
          .catch(() => {});
      }
    }

    const pendingCount = repo.countPendingQuestions();
    emit({
      type: "question_created",
      question,
      roomId: question.roomId,
      sessionKey: question.sessionKey,
      pendingCount,
    });
    return {
      ok: true,
      status: "queued_async",
      questionId: question.id,
      roomId: question.roomId,
      sessionKey: question.sessionKey,
      pendingCount,
      question,
      ...(ledgerMessage ? { anchorUri: ledgerMessage.anchorUri, seq: ledgerMessage.seq } : {}),
    };
  }

  async function answerPendingQuestion(questionId, { selectedOptions = [], freeText = "", answeredBy = "user" } = {}) {
    requireAgentDispatchEnabled();
    const existing = repo.getPendingQuestion(questionId);
    if (!existing) throw new Error(`Pending question not found: ${questionId}`);
    const normalizedSelected = (Array.isArray(selectedOptions) ? selectedOptions : [])
      .map((x) => String(x || "").trim())
      .filter(Boolean);
    const cleanedText = String(freeText || "").trim();
    if (normalizedSelected.length === 0 && !cleanedText) {
      throw new Error("Please select an option or provide an answer.");
    }
    const updated = repo.answerPendingQuestion(existing.id, {
      selectedOptions: normalizedSelected,
      freeText: cleanedText,
      answeredBy,
    });

    const answerSummaryParts = [];
    if (updated.selectedOptions.length > 0) answerSummaryParts.push(updated.selectedOptions.join(", "));
    if (updated.answerText) answerSummaryParts.push(updated.answerText);
    const answerSummary = answerSummaryParts.join(" — ");

    const resumeLines = [
      "[USER_ANSWER]",
      `QuestionId: ${updated.id}`,
      `Question: ${updated.title}`,
      ...(updated.selectedOptions.length > 0 ? [`Selected: ${updated.selectedOptions.join(", ")}`] : []),
      ...(updated.answerText ? [`Note: ${updated.answerText}`] : []),
      "Resume execution using the user's decision above.",
    ];
    const resumePrompt = resumeLines.join("\n");

    const room = updated.roomId ? repo.getRoom(updated.roomId) : null;
    let answerMsg = null;
    if (room) {
      answerMsg = repo.appendMessage({
        roomId: room.id,
        senderKind: "human",
        senderId: "human",
        senderAlias: String(answeredBy || "User"),
        role: "user",
        kind: "question_answer",
        content: `[Answered: ${updated.title}]\n${answerSummary}`,
        summary: `[Answered] ${summarizeLine(answerSummary, 110)}`,
        status: "ok",
        meta: {
          questionId: updated.id,
          selectedOptions: updated.selectedOptions,
          freeText: updated.answerText,
        },
      });
      emit({ type: "room_message", roomId: room.id, message: answerMsg });
    }

    const wakeup = { dispatched: false, target: "", taskId: "", error: "" };
    try {
      const self = getSelfDeviceInfo();
      if (room) {
        const members = repo.listMembers(room.id).filter((m) => !isHumanMember(m));
        const targetMember =
          (updated.sessionKey ? members.find((m) => m.sessionKey === updated.sessionKey) : null) ||
          (updated.callerAgent
            ? members.find((m) => m.alias.toLowerCase() === updated.callerAgent.toLowerCase())
            : null) ||
          getMasterMember(room.id);
        if (targetMember) {
          const disp = await dispatchMemberTask({
            room,
            member: targetMember,
            prompt: resumePrompt,
            anchorUri: answerMsg?.anchorUri || buildRoomAnchorUri(room.id, 1),
            parentSeq: answerMsg?.seq || 0,
            chainId: room.activeChainId || "",
            chainStep: 0,
            senderAlias: String(answeredBy || "User"),
            dispatchSource: "question_resume",
          });
          wakeup.dispatched = Boolean(disp?.ok);
          wakeup.target = `@${targetMember.alias}`;
          wakeup.taskId = disp?.taskId || "";
        }
      }
      if (!wakeup.dispatched && (updated.sessionKey || updated.callerAgent)) {
        const targetStr = updated.sessionKey || updated.callerAgent;
        const isRemote = Boolean(updated.deviceId && updated.deviceId !== self.deviceId && peerGateway);
        if (isRemote) {
          const remoteRes = await peerGateway.callTool(
            "agent_dispatch",
            {
              device: updated.deviceId,
              target: targetStr,
              engine: updated.engine || undefined,
              prompt: resumePrompt,
              from_agent: "user_answer",
            },
            { kind: "secret-key" }
          );
          if (remoteRes?.isError) {
            wakeup.error = remoteRes?.content?.[0]?.text || "Remote resume dispatch failed.";
          } else {
            wakeup.dispatched = true;
            wakeup.target = `${updated.deviceId}/${targetStr}`;
            wakeup.taskId = String(remoteRes?.structuredContent?.task?.taskId || "");
          }
        } else if (agentHub?.dispatchTask) {
          const idx = targetStr.indexOf(":");
          const parsedEngine = updated.engine || (idx > 0 ? targetStr.slice(0, idx) : "auto");
          const localRes = await agentHub.dispatchTask(
            {
              target: targetStr,
              engine: parsedEngine,
              prompt: resumePrompt,
              from_agent: "user_answer",
            },
            { caller: { id: "user_answer" } }
          );
          wakeup.dispatched = true;
          wakeup.target = targetStr;
          wakeup.taskId = String(localRes?.task?.taskId || "");
        }
      }
    } catch (err) {
      wakeup.error = err instanceof Error ? err.message : String(err);
      if (updated.roomId && (err?.issue === "quota_exhausted" || err?.quota)) {
        const quotaMsg = repo.appendMessage({
          roomId: updated.roomId,
          senderKind: "system",
          senderId: "quota-guard",
          senderAlias: "SYSTEM",
          senderEngine: updated.engine || "",
          senderSessionKey: updated.sessionKey || "",
          role: "system",
          kind: "result",
          content: wakeup.error,
          summary: summarizeLine(wakeup.error, 100),
          status: "error",
          meta: { ...(err?.issue ? { issue: err.issue } : {}), ...(err?.quota ? { quota: err.quota } : {}) },
        });
        emit({ type: "room_message", roomId: updated.roomId, message: quotaMsg });
      }
    }

    const pendingCount = repo.countPendingQuestions();
    emit({
      type: "question_answered",
      question: updated,
      roomId: updated.roomId,
      sessionKey: updated.sessionKey,
      wakeup,
      pendingCount,
    });
    return { ok: true, question: updated, wakeup, pendingCount };
  }

  function dismissPendingQuestion(questionId, opts = {}) {
    const updated = repo.dismissPendingQuestion(questionId, opts);
    if (updated) {
      emit({
        type: "question_answered",
        question: updated,
        roomId: updated.roomId,
        pendingCount: repo.countPendingQuestions(),
      });
    }
    return updated;
  }

  const unsubHubTask = agentHub?.store?.onTaskUpdate?.(({ task }) => {
    if (task && TERMINAL_TASK_STATUSES.has(task.status) && taskBindings.has(task.taskId)) {
      void handleTaskTerminal(task).catch(() => {});
    }
  });

  let scheduleTickInFlight = false;
  const scheduleFailCounts = new Map();

  async function tickScheduleTriggers() {
    if (closed || scheduleTickInFlight || config?.state?.allowAgents === false) return;
    scheduleTickInFlight = true;
    try {
      const now = Date.now();
      const list = repo.listEnabledScheduleTriggers();
      if (scheduleLastRunMs.size > 512) {
        const activeIds = new Set(list.map((t) => t.id));
        for (const k of scheduleLastRunMs.keys()) {
          if (!activeIds.has(k)) {
            scheduleLastRunMs.delete(k);
            scheduleFailCounts.delete(k);
          }
        }
      }
      for (const trg of list) {
        const baseIntervalMs = Math.max(15, Number(trg.config?.intervalSeconds || 60)) * 1000;
        const failCount = scheduleFailCounts.get(trg.id) || 0;
        const effectiveIntervalMs =
          failCount > 0 ? Math.min(30 * 60_000, baseIntervalMs * Math.pow(2, Math.min(failCount, 4))) : baseIntervalMs;
        const last = scheduleLastRunMs.get(trg.id) || 0;
        if (now - last < effectiveIntervalMs) continue;
        scheduleLastRunMs.set(trg.id, now);
        try {
          await runScheduleProbeTrigger(trg.roomId, trg.id);
          scheduleFailCounts.delete(trg.id);
        } catch {
          scheduleFailCounts.set(trg.id, Math.min(failCount + 1, 5));
        }
      }
    } finally {
      scheduleTickInFlight = false;
    }
  }

  if (enableScheduleTimer && scheduleTickMs > 0) {
    scheduleTimer = setInterval(() => {
      void tickScheduleTriggers().catch(() => {});
    }, Math.max(1000, Number(scheduleTickMs) || 15_000));
    scheduleTimer.unref?.();
  }

  function hasRemoteTaskBindings() {
    for (const binding of taskBindings.values()) {
      if (binding?.isRemote && binding?.deviceId) return true;
    }
    return false;
  }

  function maybeStopRemoteTaskPoller() {
    if (remoteTaskPollTimer && !hasRemoteTaskBindings()) {
      clearInterval(remoteTaskPollTimer);
      remoteTaskPollTimer = null;
    }
  }

  function parseRemoteToolPayload(remoteRes) {
    if (remoteRes?.structuredContent && typeof remoteRes.structuredContent === "object") {
      return remoteRes.structuredContent;
    }
    const rawText = typeof remoteRes?.content?.[0]?.text === "string" ? remoteRes.content[0].text.trim() : "";
    if (!rawText) return {};
    try {
      const parsed = JSON.parse(rawText);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function isRemoteTaskNotFoundError(errText) {
    return /task\s+not\s+found|unknown\s+task/i.test(String(errText || ""));
  }

  async function handleRemotePollFailure(taskId, binding, errText) {
    if (isRemoteTaskNotFoundError(errText)) {
      const msg = errText || "Remote task not found";
      await handleTaskTerminal({
        taskId,
        status: "failed",
        statusMessage: msg,
        error: { message: msg },
      });
      return;
    }
    binding.pollFailures = Number(binding.pollFailures || 0) + 1;
    const basePollMs = Math.max(20, Number(remoteTaskPollMs) || 2000);
    // Apply capped exponential backoff with jitter on repeated unreachable peer failures (keep tiny test intervals fast).
    if (basePollMs >= 500) {
      const backoffMs = Math.min(30_000, basePollMs * Math.pow(2, Math.min(binding.pollFailures - 1, 4)));
      binding.nextPollAfterMs = Date.now() + Math.round(backoffMs * (0.85 + Math.random() * 0.3));
    }
    const maxFailures = Math.max(1, Number(remoteTaskMaxPollFailures) || 60);
    if (binding.pollFailures >= maxFailures) {
      const msg = `Remote peer unreachable while polling task result: ${errText || "unknown error"}`;
      await handleTaskTerminal({
        taskId,
        status: "failed",
        statusMessage: msg,
        error: { message: msg },
      });
    }
  }

  async function pollRemoteTasks() {
    if (closed || remoteTaskPollInFlight || !peerGateway) return;
    const now = Date.now();
    const entries = [...taskBindings.entries()].filter(
      ([, b]) => b?.isRemote && b?.deviceId && (!b.nextPollAfterMs || now >= b.nextPollAfterMs)
    );
    if (entries.length === 0) {
      maybeStopRemoteTaskPoller();
      return;
    }
    remoteTaskPollInFlight = true;
    try {
      await Promise.allSettled(
        entries.map(async ([taskId, binding]) => {
          if (closed || !taskBindings.has(taskId)) return;
          try {
            const remoteRes = await peerGateway.callTool(
              "agent_result",
              {
                device: binding.deviceId,
                task_id: taskId,
                action: "get",
                max_chars: 6000,
              },
              { kind: "secret-key" }
            );
            if (remoteRes?.isError) {
              const errText = String(
                remoteRes?.content?.[0]?.text ||
                  remoteRes?.structuredContent?.error ||
                  "Remote agent_result failed."
              ).trim();
              await handleRemotePollFailure(taskId, binding, errText);
              return;
            }
            binding.pollFailures = 0;
            binding.nextPollAfterMs = 0;
            const sc = parseRemoteToolPayload(remoteRes);
            const remoteTask =
              sc?.task && typeof sc.task === "object" ? sc.task : sc?.taskId ? sc : null;
            if (remoteTask && TERMINAL_TASK_STATUSES.has(remoteTask.status)) {
              const remoteOutputText = String(sc?.output?.text || "").trim();
              await handleTaskTerminal({
                ...remoteTask,
                taskId: String(remoteTask.taskId || taskId),
                ...(remoteOutputText ? { _remoteOutputText: remoteOutputText } : {}),
              });
            }
          } catch (err) {
            const errText = err instanceof Error ? err.message : String(err);
            await handleRemotePollFailure(taskId, binding, errText);
          }
        })
      );
    } finally {
      remoteTaskPollInFlight = false;
      maybeStopRemoteTaskPoller();
    }
  }

  function ensureRemoteTaskPoller() {
    if (
      closed ||
      !peerGateway ||
      Number(remoteTaskPollMs) <= 0 ||
      remoteTaskPollTimer ||
      !hasRemoteTaskBindings()
    ) {
      return;
    }
    const intervalMs = Math.max(20, Number(remoteTaskPollMs) || 2000);
    remoteTaskPollTimer = setInterval(() => {
      void pollRemoteTasks().catch(() => {});
    }, intervalMs);
    remoteTaskPollTimer.unref?.();
  }

  function close() {
    if (closed) return;
    closed = true;
    if (scheduleTimer) {
      clearInterval(scheduleTimer);
      scheduleTimer = null;
    }
    if (remoteTaskPollTimer) {
      clearInterval(remoteTaskPollTimer);
      remoteTaskPollTimer = null;
    }
    unsubHubTask?.();
    taskBindings.clear();
    if (ownsDb) {
      activeDb?.close?.();
    }
  }

  return {
    uiDb: activeDb,
    repo,
    listRooms,
    getRoomDetail,
    createRoom,
    updateRoom,
    deleteRoom,
    getOwnerProfile,
    saveOwnerProfile,
    addHumanMember,
    bindExistingSessionMember,
    bindBotMember,
    addMemberFromTemplate,
    updateMember,
    removeMember,
    leaveRoom,
    clearRoomMessages,
    postHumanMessage,
    postAgentMessage,
    isExternalBotMember,
    projectExternalBotReply,
    resolveExternalRoomMember,
    killRoom,
    readRoomContext,
    listTriggers,
    createTrigger,
    updateTrigger,
    deleteTrigger,
    runScheduleProbeTrigger,
    handleInboundWebhook,
    dispatchRoomFromMcp,
    getRosterSummaryForMesh,
    evaluateMemberCapabilityPolicy,
    ackMemberPolicy,
    createPendingQuestion,
    answerPendingQuestion,
    dismissPendingQuestion,
    listPendingQuestions: (opts) => repo.listPendingQuestions(opts),
    countPendingQuestions: (opts) => repo.countPendingQuestions(opts),
    getGlobalPolicy: () => repo.getGlobalPolicy(),
    saveGlobalPolicy: (patch) => {
      const policy = repo.saveGlobalPolicy(patch);
      emit({ type: "global_policy_updated", policy });
      return policy;
    },
    listTemplates: () => repo.listTemplates(),
    getTemplate: (id) => repo.getTemplate(id),
    upsertTemplate: (input) => {
      const tpl = repo.upsertTemplate(input);
      emit({ type: "bot_templates_updated", templateId: tpl.id });
      return tpl;
    },
    deleteTemplate: (id) => {
      const ok = repo.deleteTemplate(id);
      if (ok) emit({ type: "bot_templates_updated", templateId: id });
      return ok;
    },
    handleTaskTerminal,
    close,
  };
}
