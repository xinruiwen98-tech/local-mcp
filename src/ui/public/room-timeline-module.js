import { escHtml as esc, renderMarkdown } from "/assets/markdown.js";
import { renderAskUserQuestionCardMarkup } from "/assets/mobile-tabs-module.js";
import {
  renderBotAvatarMarkup,
  resolveAvatarStateFromRuntime,
} from "./bot-avatar.js";
import {
  mergeUserMessageSkills,
  parseUserMessageSkillReferences,
  renderUserMessageSkillsMarkup,
} from "/assets/user-message-collapse.js";

const ROOM_MD_CACHE = new Map();
const MAX_ROOM_MD_CACHE = 320;

function renderRoomMarkdownCached(text, { copyCodeLabel = "", resolveLocalImageUrl = null, cacheScope = "" } = {}) {
  const src = String(text || "");
  if (!src) return "";
  const key = `${cacheScope}|${copyCodeLabel}|${src}`;
  const hit = ROOM_MD_CACHE.get(key);
  if (hit !== undefined) {
    ROOM_MD_CACHE.delete(key);
    ROOM_MD_CACHE.set(key, hit);
    return hit;
  }
  const html = renderMarkdown(src, {
    ...(copyCodeLabel ? { copyCodeLabel } : {}),
    ...(typeof resolveLocalImageUrl === "function" ? { resolveLocalImageUrl } : {}),
  });
  ROOM_MD_CACHE.set(key, html);
  if (ROOM_MD_CACHE.size > MAX_ROOM_MD_CACHE) {
    const oldest = ROOM_MD_CACHE.keys().next().value;
    if (oldest !== undefined) ROOM_MD_CACHE.delete(oldest);
  }
  return html;
}

function stripDeviceWrapper(rawLabel) {
  const text = String(rawLabel || "").trim();
  const match = text.match(/^LocalMCP\s*[(\uFF08](.+)[)\uFF09]$/i);
  return match && match[1].trim() ? match[1].trim() : text;
}

function formatDeviceShort(deviceId, rawLabel) {
  const short = stripDeviceWrapper(rawLabel);
  const id = String(deviceId || "").toLowerCase();
  const lower = short.toLowerCase();
  if (id.startsWith("mac_") || lower === "mac" || lower.includes("mac")) {
    return short && !/^mac$/i.test(short) ? `Mac · ${short}` : "Mac";
  }
  if (id.startsWith("win_") || lower.includes("win")) {
    return short && !/^win(?:dows)?$/i.test(short) ? `Win · ${short}` : "Win";
  }
  if (id.startsWith("linux_") || id.startsWith("lnx_")) {
    return short ? `Linux · ${short}` : "Linux";
  }
  return short || "";
}

function resolveMemberToneIndex(memberId, alias, members) {
  const list = Array.isArray(members) ? members : [];
  const idx = list.findIndex((x) => (memberId && x.id === memberId) || (alias && x.alias === alias));
  if (idx >= 0) return idx % 6;
  const seed = String(memberId || alias || "bot");
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return h % 6;
}

function resolveAvatarMonogram({ member, deviceId, deviceLabel, alias, members }) {
  const list = Array.isArray(members) ? members : [];
  const distinctDevices = new Set(list.map((x) => String(x?.deviceId || "")).filter(Boolean));
  const id = String(deviceId || member?.deviceId || "").toLowerCase();
  const shortDev = stripDeviceWrapper(deviceLabel || member?.deviceLabel || "");
  if (distinctDevices.size > 1) {
    const sameDevCount = list.filter((x) => String(x?.deviceId || "").toLowerCase() === id).length;
    if (sameDevCount <= 1) {
      if (id.startsWith("mac_") || /^mac/i.test(shortDev)) return "MAC";
      if (id.startsWith("win_") || /^win/i.test(shortDev)) return "WIN";
      if (id.startsWith("linux_") || id.startsWith("lnx_")) return "LNX";
      if (shortDev) return shortDev.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, "").slice(0, 3).toUpperCase() || "DEV";
    }
  }
  const cleanAlias = String(alias || "B").trim();
  const numMatch = cleanAlias.match(/^(.)[^0-9]*([0-9]+)$/);
  if (numMatch) {
    return `${numMatch[1].toUpperCase()}${numMatch[2]}`.slice(0, 3);
  }
  return cleanAlias.slice(0, 2).toUpperCase();
}

function formatBytesCompact(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num < 1024) return `${num}B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(num < 10240 ? 1 : 0)}KB`;
  return `${(num / (1024 * 1024)).toFixed(1)}MB`;
}

export function rankLocalSkills(skillsList, query = "", localizeSkill = null) {
  const q = String(query || "").trim().toLowerCase();
  const list = (Array.isArray(skillsList) ? skillsList : [])
    .filter((s) => s && s.name)
    .map((s) => {
      const meta = typeof localizeSkill === "function" ? localizeSkill(s.name, s.description || "") : null;
      return {
        ...s,
        localizedLabel: meta?.localized && meta?.label ? meta.label : "",
        localizedDescription: meta?.description || s.description || "",
      };
    });
  if (!q) {
    return list.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return String(a.name).localeCompare(String(b.name));
    });
  }
  const scored = [];
  for (const s of list) {
    const nameLow = String(s.name || "").toLowerCase();
    const labelLow = String(s.localizedLabel || "").toLowerCase();
    const descLow = `${s.description || ""} ${s.localizedDescription || ""}`.toLowerCase();
    let score = 0;
    if (nameLow === q) score = 500;
    else if (nameLow.startsWith(q)) score = 400;
    else if (nameLow.includes(q)) score = 300;
    else if (labelLow && labelLow.includes(q)) score = 220;
    else if (descLow.includes(q)) score = 120;
    else continue;
    if (s.pinned) score += 25;
    scored.push({ s, score });
  }
  scored.sort((a, b) => b.score - a.score || String(a.s.name).localeCompare(String(b.s.name)));
  return scored.map((item) => item.s);
}

export function renderRoomHeaderMarkup({
  detail,
  rightPanelOpen = false,
  pcSidebarCollapsed = false,
  killing = false,
  copy = {},
  navCopy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const room = detail?.room || {};
  const members = Array.isArray(detail?.members) ? detail.members : [];
  const hasRunning =
    members.some((m) => m.status === "running" || m.status === "waiting") ||
    Boolean(room.activeChain && Number(room.activeChain.stepCount || 0) > 0) ||
    room.status === "running" ||
    room.status === "arbitrating";
  const showChainBadge = Boolean(room.activeChain && Number(room.activeChain.stepCount || 0) > 0);
  const infoLabel = copy.groupInfoTitle || copy.tabNodes || "Group Info";
  const mobileInfoIcon = icons.moreHorizontal || icons.panelRight || "";

  return `
    <div class="detail-header-left">
      <button type="button" class="btn btn-icon mobile-back-btn" data-action="back-list" aria-label="${esc(navCopy.backToList || "Back")}">
        ${icons.back || ""}
      </button>
      <button type="button" class="btn tablet-drawer-btn" data-action="toggle-tablet-drawer">
        ${icons.sidebar || ""}
        <span>${esc(navCopy.toggleSidebar || "Sessions")}</span>
      </button>
      ${
        pcSidebarCollapsed
          ? `<button type="button" class="btn btn-icon pc-collapse-btn" data-action="toggle-pc-sidebar" title="${esc(navCopy.expandSidebar || "Expand")}">${icons.sidebar || ""}</button>`
          : ""
      }
      <button
        type="button"
        class="detail-heading-wrap room-heading-wrap room-header-trigger"
        data-action="toggle-right-panel"
        title="${esc(infoLabel)}"
        aria-label="${esc(infoLabel)}"
      >
        <div class="detail-title-row room-header-title-row">
          <h2 class="detail-title">${esc(room.title || room.id)}</h2>
          <span class="room-header-count">(${members.length})</span>
          ${
            showChainBadge
              ? `<span class="room-chain-pill">${esc(`${room.activeChain.stepCount}/${room.activeChain.softLimit}`)}</span>`
              : ""
          }
        </div>
      </button>
    </div>
    <div class="detail-header-actions room-header-actions">
      ${
        hasRunning
          ? `<button
              type="button"
              class="btn btn-icon room-kill-btn is-active"
              data-action="room-kill"
              data-room-id="${esc(room.id)}"
              title="${esc(copy.killSwitchLabel || "Stop active tasks")}"
              aria-label="${esc(copy.killSwitchLabel || "Stop active tasks")}"
              ${killing ? "disabled" : ""}
            >${icons.stop || ""}</button>`
          : ""
      }
      <button
        type="button"
        class="btn btn-icon-mobile edge-action-btn${rightPanelOpen ? " btn-gold" : ""}"
        data-action="toggle-right-panel"
        title="${esc(rightPanelOpen ? wbCopy.toolsClose || "Close" : infoLabel)}"
        aria-label="${esc(rightPanelOpen ? wbCopy.toolsClose || "Close" : infoLabel)}"
      >
        <span class="room-info-icon-desktop" aria-hidden="true">${icons.panelRight || ""}</span>
        <span class="room-info-icon-mobile" aria-hidden="true">${mobileInfoIcon}</span>
        <span class="btn-label-desktop">${esc(infoLabel)}</span>
      </button>
    </div>
  `;
}

export function renderRoomTimelineMarkup({
  detail,
  bots = [],
  optimisticMessages = [],
  pendingQuestions = [],
  questionDrafts = new Map(),
  searchOpen = false,
  searchQuery = "",
  announcementExpanded = false,
  copy = {},
  wbCopy = {},
  icons = {},
  formatRelativeTime = (x) => x || "",
  renderAttachments = null,
  resolveLocalImageUrl = null,
  copyCodeLabel = "",
} = {}) {
  const room = detail?.room || {};
  const members = Array.isArray(detail?.members) ? detail.members : [];
  const serverMessages = Array.isArray(detail?.messages) ? detail.messages : [];
  const serverClientIds = new Set(
    serverMessages.map((m) => String(m?.clientMsgId || m?.meta?.clientMsgId || "").trim()).filter(Boolean)
  );
  const pendingOpts = (Array.isArray(optimisticMessages) ? optimisticMessages : []).filter(
    (m) => m && (!m.clientMsgId || !serverClientIds.has(String(m.clientMsgId)))
  );
  const allMessages = [...serverMessages, ...pendingOpts];
  const showNicknames = room.showMemberNicknames !== false;
  const searchTerm = searchOpen ? String(searchQuery || "").trim().toLowerCase() : "";
  const filteredMessages = searchTerm
    ? allMessages.filter((m) => {
        const hay = `${m.content || ""} ${m.senderAlias || ""} ${m.summary || ""}`.toLowerCase();
        return hay.includes(searchTerm);
      })
    : allMessages;
  const memberById = new Map(members.map((m) => [m.id, m]));
  const botsById = new Map((Array.isArray(bots) ? bots : []).map((b) => [b.botId, b]));
  const distinctDevices = new Set(members.map((m) => String(m?.deviceId || "")).filter(Boolean));
  const multiDeviceRoom = distinctDevices.size > 1;
  const questionById = new Map((Array.isArray(pendingQuestions) ? pendingQuestions : []).map((q) => [q.id, q]));
  const runningMembers = members.filter((m) => m.kind !== "human" && (m.status === "running" || m.status === "waiting"));

  const cleanAnnouncement = String(room.announcement || "").trim();
  const announcementBannerHtml = cleanAnnouncement
    ? `<button type="button" class="room-announcement-bar${announcementExpanded ? " is-expanded" : ""}" data-action="room-toggle-announcement-expand">
        <span class="room-announcement-tag">${esc(copy.announcementLabel || "Notice")}</span>
        <span class="room-announcement-text">${esc(cleanAnnouncement)}</span>
      </button>`
    : "";

  const searchBarHtml = searchOpen
    ? `<div class="room-chat-search-bar">
        <span class="room-chat-search-icon" aria-hidden="true">${icons.search || ""}</span>
        <input
          type="text"
          id="room-chat-search-input"
          class="field-input room-chat-search-input"
          data-action="room-chat-search-input"
          value="${esc(searchQuery || "")}"
          placeholder="${esc(copy.searchChatPlaceholder || "Search room messages...")}"
          autocomplete="off"
        />
        ${
          searchTerm
            ? `<span class="room-chat-search-count">${esc((copy.searchChatCount || "{n} matches").replace("{n}", String(filteredMessages.length)))}</span>`
            : ""
        }
        <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-close-search" aria-label="${esc(copy.cancelBtn || "Close")}">${icons.close || ""}</button>
      </div>`
    : "";

  const renderedParts = [];
  let lastSystemSig = "";

  for (const m of filteredMessages) {
    if (!m) continue;

    if (m.kind === "question" && m.meta?.questionId) {
      lastSystemSig = "";
      const liveQ = questionById.get(m.meta.questionId) || {
        id: m.meta.questionId,
        roomId: room.id,
        callerAgent: m.senderAlias || "agent",
        title: m.meta.title || m.content || "",
        contextSummary: m.meta.contextSummary || "",
        options: Array.isArray(m.meta.options) ? m.meta.options : [],
        multiSelect: Boolean(m.meta.multiSelect),
        allowFreeText: m.meta.allowFreeText !== false,
        status: m.meta.questionStatus || m.status || "pending",
        createdAt: m.createdAt,
      };
      renderedParts.push(`
        <div class="turn-item room-msg-question" data-room-seq="${esc(String(m.seq ?? ""))}">
          ${renderAskUserQuestionCardMarkup(liveQ, {
            draft: questionDrafts instanceof Map ? questionDrafts.get(liveQ.id) || null : null,
            copy,
            icons,
            formatRelativeTime,
          })}
        </div>
      `);
      continue;
    }

    if (m.senderKind === "system" || m.senderKind === "trigger" || m.kind === "breaker" || m.kind === "kill") {
      const rawText = String(m.content || m.summary || "").trim();
      const isKill = m.kind === "kill" || /\[ROOM KILL-SWITCH\]/i.test(rawText);
      const humanText = isKill
        ? copy.systemTasksStopped || "All active tasks stopped"
        : rawText.replace(/^\[[A-Z0-9_\- ]+\]\s*/i, "").trim() || rawText;
      if (!humanText) continue;
      const tone =
        m.kind === "breaker" || m.status === "error" || m.status === "tripped"
          ? "is-danger"
          : m.kind === "arbitration"
          ? "is-gold"
          : "is-quiet";
      const sig = `${tone}::${humanText}`;
      if (sig === lastSystemSig) {
        continue;
      }
      lastSystemSig = sig;
      renderedParts.push(`
        <div class="room-system-pill-row" data-room-seq="${esc(String(m.seq ?? ""))}">
          <span class="room-system-pill ${tone}">${esc(humanText)}</span>
        </div>
      `);
      continue;
    }

    lastSystemSig = "";

    if (m.senderKind === "human") {
      const senderMember = memberById.get(m.senderId) || null;
      const isOtherHuman = Boolean(m.senderId && room.selfMemberId && m.senderId !== room.selfMemberId);
      const senderLabel = isOtherHuman
        ? senderMember?.nickname || senderMember?.displayName || m.senderAlias || ""
        : "";
      const atts = Array.isArray(m.attachments)
        ? m.attachments
        : Array.isArray(m.meta?.attachments)
        ? m.meta.attachments
        : [];
      const msgSkills = Array.isArray(m.skills)
        ? m.skills
        : Array.isArray(m.meta?.skills)
        ? m.meta.skills
        : [];
      const attachmentsHtml =
        atts.length > 0 && typeof renderAttachments === "function"
          ? renderAttachments(atts, room.cwd || "")
          : "";
      const parsedContent = parseUserMessageSkillReferences(String(m.content || ""));
      const mergedSkills = mergeUserMessageSkills(parsedContent.skills, msgSkills);
      const cleanText = parsedContent.cleanText;
      const skillsBlockHtml = renderUserMessageSkillsMarkup(mergedSkills, {
        esc,
        icon: icons.sparkles || icons.layers || "",
        chevronIcon: icons.chevronDown || "",
        label: wbCopy.skillPickerTitle || "Skills",
      });
      const bubbleHtml =
        cleanText || skillsBlockHtml
          ? skillsBlockHtml
            ? `<div class="turn-user-bubble has-skills${cleanText ? "" : " is-skills-only"}">${cleanText ? `<div class="turn-user-body">${esc(cleanText)}</div>` : ""}${skillsBlockHtml}</div>`
            : `<div class="turn-user-bubble">${esc(cleanText)}</div>`
          : "";
      const relTime = formatRelativeTime(m.createdAt);
      renderedParts.push(`
        <div class="turn-item turn-user room-msg-user${m._optimistic ? " is-optimistic" : ""}" data-room-seq="${esc(String(m.seq ?? ""))}">
          ${showNicknames && senderLabel ? `<div class="room-user-sender-row"><span class="room-user-sender">${esc(senderLabel)}</span></div>` : ""}
          ${attachmentsHtml}
          ${bubbleHtml}
          <div class="turn-foot">
            ${m._optimistic ? `<span class="turn-send-status">${esc(wbCopy.sendingStatus || "Sending...")}</span>` : ""}
            ${relTime ? `<span class="room-msg-time">${esc(relTime)}</span>` : ""}
          </div>
        </div>
      `);
      continue;
    }

    const member = memberById.get(m.senderId) || members.find((x) => x.alias === m.senderAlias) || null;
    const drillSessionKey = m.senderSessionKey || m.telemetry?.sessionKey || member?.sessionKey || "";
    const drillDeviceId = m.senderDeviceId || member?.deviceId || "";
    const deviceLabel = m.telemetry?.deviceLabel || member?.deviceLabel || "";
    const deviceSuffix = multiDeviceRoom ? formatDeviceShort(drillDeviceId, deviceLabel) : "";
    const toneIdx = resolveMemberToneIndex(member?.id || m.senderId, m.senderAlias, members);
    const linkedBot = member?.botId
      ? botsById.get(member.botId) || null
      : m.meta?.originBotId
      ? botsById.get(m.meta.originBotId) || null
      : null;
    const isBotMsg = Boolean(linkedBot || member?.botId || m.meta?.originBotId);
    const avatarInitial = resolveAvatarMonogram({
      member,
      deviceId: drillDeviceId,
      deviceLabel,
      alias: m.senderAlias,
      members,
    });
    const avatarInnerHtml = isBotMsg
      ? renderBotAvatarMarkup({
          avatar: linkedBot?.avatar || member?.botAvatar || "",
          seedName: m.senderAlias || linkedBot?.name || "Bot",
          state: resolveAvatarStateFromRuntime({ bot: linkedBot, runtime: linkedBot?.runtime, member }),
          size: 32,
          still: true,
          copy,
        })
      : esc(avatarInitial);
    const canDrill = Boolean(drillSessionKey);
    const relTime = formatRelativeTime(m.createdAt);
    const mdHtml = renderRoomMarkdownCached(m.content || "", {
      copyCodeLabel,
      resolveLocalImageUrl,
      cacheScope: room.cwd || "",
    });
    const agentAtts = Array.isArray(m.attachments)
      ? m.attachments
      : Array.isArray(m.meta?.attachments)
      ? m.meta.attachments
      : [];
    const agentAttsHtml =
      agentAtts.length > 0 && typeof renderAttachments === "function"
        ? renderAttachments(agentAtts, room.cwd || "")
        : "";

    renderedParts.push(`
      <article class="turn-item turn-assistant room-msg-agent" data-room-seq="${esc(String(m.seq ?? ""))}" data-member-tone="${toneIdx}">
        <button
          type="button"
          class="room-agent-avatar${canDrill ? " is-clickable" : ""}${isBotMsg ? " is-oba" : ""}"
          ${canDrill ? `data-action="room-drilldown-session" data-session-key="${esc(drillSessionKey)}" data-device-id="${esc(drillDeviceId)}"` : "disabled"}
          title="${esc(canDrill ? copy.telemetryClickDrill || "Open native chat stream" : m.senderAlias || "")}"
          aria-label="${esc(canDrill ? `${m.senderAlias || "agent"} · ${copy.drilldownBtn || "Open Chat"}` : m.senderAlias || "agent")}"
        >${avatarInnerHtml}</button>
        <div class="room-agent-col">
          <div class="room-agent-head">
            ${showNicknames ? `<span class="room-agent-alias">@${esc(m.senderAlias || "bot")}</span>` : ""}
            ${deviceSuffix ? `<span class="room-agent-dev-suffix" title="${esc(deviceLabel || drillDeviceId)}">· ${esc(deviceSuffix)}</span>` : ""}
            ${m.status === "error" ? `<span class="room-agent-err-tag">${esc(copy.telemetryError || "Error")}</span>` : ""}
            ${relTime ? `<span class="room-msg-time">${esc(relTime)}</span>` : ""}
            ${
              canDrill
                ? `<button
                    type="button"
                    class="room-agent-drill-btn"
                    data-action="room-drilldown-session"
                    data-session-key="${esc(drillSessionKey)}"
                    data-device-id="${esc(drillDeviceId)}"
                    title="${esc(copy.drilldownBtn || "Open Chat")}"
                    aria-label="${esc(copy.drilldownBtn || "Open Chat")}"
                  >${icons.arrowUpRight || icons.externalLink || ""}</button>`
                : ""
            }
          </div>
          <div class="room-agent-bubble${m.status === "error" ? " is-error" : ""}">
            ${agentAttsHtml}
            <div class="md-body room-agent-body">${mdHtml}</div>
          </div>
        </div>
      </article>
    `);
  }

  const msgHtml = renderedParts.join("");

  const liveBarsHtml = runningMembers
    .map((m) => {
      const canDrill = Boolean(m.sessionKey);
      const toneIdx = resolveMemberToneIndex(m.id, m.alias, members);
      const deviceSuffix = multiDeviceRoom ? formatDeviceShort(m.deviceId, m.deviceLabel) : "";
      const linkedBot = m.botId ? botsById.get(m.botId) || null : null;
      const liveAvatarHtml =
        linkedBot || m.botId
          ? renderBotAvatarMarkup({
              avatar: linkedBot?.avatar || m.botAvatar || "",
              seedName: m.alias || linkedBot?.name || m.botId,
              state: resolveAvatarStateFromRuntime({ bot: linkedBot, runtime: linkedBot?.runtime, member: m }),
              size: 22,
              copy,
            })
          : `<span class="status-dot"></span>`;
      return `
        <button
          type="button"
          class="room-telemetry-strip status-running room-live-bar${canDrill ? " is-clickable" : ""}"
          data-member-tone="${toneIdx}"
          ${canDrill ? `data-action="room-drilldown-session" data-session-key="${esc(m.sessionKey)}" data-device-id="${esc(m.deviceId || "")}"` : "disabled"}
        >
          ${liveAvatarHtml}
          <span class="room-telemetry-engine">@${esc(m.alias)}${deviceSuffix ? ` · ${esc(deviceSuffix)}` : ""}</span>
          <span class="room-telemetry-stat">${esc(copy.telemetryLive || "Running")}</span>
          ${canDrill ? `<span class="room-telemetry-link">${icons.arrowUpRight || icons.externalLink || ""}</span>` : ""}
        </button>
      `;
    })
    .join("");

  return `
    <div class="timeline-inner room-timeline-inner" data-room-id="${esc(room.id || "")}">
      ${announcementBannerHtml}
      ${searchBarHtml}
      ${
        msgHtml ||
        `<div class="empty-state"><div class="empty-title">${esc(searchTerm ? copy.searchChatEmpty || "No matching messages" : room.title || "")}</div></div>`
      }
      ${liveBarsHtml}
    </div>
  `;
}

export function buildRoomMentionOptions(detail, query = "", copy = {}) {
  const room = detail?.room || {};
  const members = Array.isArray(detail?.members) ? detail.members : [];
  const aiMembers = members.filter((m) => m.kind !== "human");
  const otherHumans = members.filter((m) => m.kind === "human" && m.id !== room.selfMemberId);
  const q = String(query || "").trim().toLowerCase();
  const options = [
    { token: "@master", label: copy.mentionMaster || "@master", meta: room.masterAlias ? `@${room.masterAlias}` : "" },
    { token: "@all", label: copy.mentionAll || "@all", meta: `${aiMembers.length} BOT` },
    ...aiMembers.map((m) => ({
      token: `@${m.alias}`,
      label: `@${m.alias}`,
      meta: `${m.role === "master" ? copy.roleMaster || "Lead" : m.role.toUpperCase()} · ${m.engine || "auto"}`,
    })),
    ...otherHumans.map((m) => ({
      token: `@${m.alias}`,
      label: `@${m.nickname || m.displayName || m.alias}`,
      meta: m.role === "admin" ? copy.roleAdmin || "Admin" : copy.roleHumanMember || "Member",
    })),
  ];
  if (!q) return options;
  return options.filter(
    (o) =>
      o.token.toLowerCase().includes(q) ||
      o.label.toLowerCase().includes(q) ||
      o.meta.toLowerCase().includes(q)
  );
}

export function renderRoomMentionPopoverMarkup({
  detail,
  open = false,
  fromPlus = false,
  query = "",
  activeIndex = 0,
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  if (!open || !detail) return "";
  const options = buildRoomMentionOptions(detail, query, copy);
  const clampedIdx = options.length > 0 ? Math.max(0, Math.min(activeIndex, options.length - 1)) : -1;
  const cleanQ = String(query || "").trim();

  return `
    <div class="combo-popover composer-popover room-mention-popover" data-combo-popover="room-mention">
      <div class="composer-popover-head">
        ${
          fromPlus
            ? `<button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="room-plus-back" aria-label="${esc(wbCopy.backLabel || "Back")}">${icons.back || ""}</button>`
            : ""
        }
        <span class="composer-section-label">${esc(cleanQ ? `@${cleanQ}` : copy.typeMention || "@Mention")}</span>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="room-close-popover" aria-label="${esc(wbCopy.closePopover || "Close")}">${icons.close || ""}</button>
      </div>
      <div class="combo-list composer-popover-list">
        ${
          options.length > 0
            ? options
                .map(
                  (o, idx) => `
                    <button
                      type="button"
                      class="combo-item${idx === clampedIdx ? " is-highlighted" : ""}"
                      data-action="room-insert-mention"
                      data-mention="${esc(o.token)}"
                    >
                      <span class="combo-item-main">${esc(o.label)}</span>
                      <span class="combo-item-meta">${esc(o.meta)}</span>
                    </button>
                  `
                )
                .join("")
            : `<div class="combo-empty">${esc(wbCopy.noFilterMatch || "No matches")}</div>`
        }
      </div>
    </div>
  `;
}

export function renderRoomSkillsPopoverMarkup({
  open = false,
  fromPlus = false,
  query = "",
  activeIndex = 0,
  skills = [],
  selectedSkills = [],
  wbCopy = {},
  icons = {},
  localizeSkill = null,
} = {}) {
  if (!open) return "";
  const pickedSet = new Set(Array.isArray(selectedSkills) ? selectedSkills : []);
  const ranked = rankLocalSkills(skills, query, localizeSkill);
  const visible = ranked.slice(0, 60);
  const clampedIdx = visible.length > 0 ? Math.max(0, Math.min(activeIndex, visible.length - 1)) : -1;
  const cleanQ = String(query || "").trim();
  const emptyText = cleanQ
    ? wbCopy.skillNoMatch || "No matching skills"
    : wbCopy.skillEmpty || "No local skills found";

  return `
    <div class="combo-popover composer-popover skill-popover room-skill-popover" data-combo-popover="room-skills">
      <div class="composer-popover-head">
        ${
          fromPlus
            ? `<button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="room-plus-back" aria-label="${esc(wbCopy.backLabel || "Back")}">${icons.back || ""}</button>`
            : ""
        }
        ${
          fromPlus
            ? `<div class="combo-search-wrap">
                <input type="search" id="room-skill-search-input" class="combo-search-input" value="${esc(query || "")}" placeholder="${esc(wbCopy.skillSearchPlaceholder || "Search skills...")}" autocomplete="off" />
              </div>`
            : `<span class="composer-inline-hint-wrap">
                <span class="composer-inline-query">/${esc(cleanQ)}</span>
                <span class="composer-inline-hint">${esc(wbCopy.skillInlineHint || "Type to filter · Enter or tap to attach")}</span>
              </span>`
        }
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="room-close-popover" aria-label="${esc(wbCopy.closePopover || "Close")}">${icons.close || ""}</button>
      </div>
      <div class="combo-list composer-popover-list" id="room-skill-list-region">
        ${
          visible.length > 0
            ? visible
                .map(
                  (s, idx) => `
                    <button
                      type="button"
                      class="combo-item${pickedSet.has(s.name) ? " is-active" : ""}${idx === clampedIdx ? " is-highlighted" : ""}"
                      data-action="room-pick-skill"
                      data-skill="${esc(s.name)}"
                      title="${esc(s.localizedDescription || s.name)}"
                    >
                      <div class="combo-item-top">
                        <span class="combo-item-name">/${esc(s.name)}</span>
                        ${
                          s.localizedLabel || pickedSet.has(s.name)
                            ? `<span class="combo-item-meta">${s.localizedLabel ? `<span class="combo-item-tag">${esc(s.localizedLabel)}</span>` : ""}${pickedSet.has(s.name) ? icons.check || "" : ""}</span>`
                            : ""
                        }
                      </div>
                      ${s.localizedDescription ? `<div class="combo-item-sub">${esc(s.localizedDescription)}</div>` : ""}
                    </button>
                  `
                )
                .join("")
            : `<div class="combo-empty">${esc(emptyText)}</div>`
        }
      </div>
    </div>
  `;
}

export function renderRoomPlusPopoverMarkup({
  open = false,
  selectedSkillCount = 0,
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  if (!open) return "";
  const uploadLabel = copy.plusUploadFile || wbCopy.plusUploadFile || "Upload Image / File";
  const cameraLabel = wbCopy.plusTakePhoto || "Take Photo";
  const skillsLabel = copy.plusUseSkill || wbCopy.plusSkills || "/ Use Local Skill";
  const mentionLabel = copy.plusMentionMember || copy.typeMention || "@ Mention Member";
  return `
    <div class="combo-popover composer-popover plus-popover room-plus-popover" data-combo-popover="room-plus">
      <div class="composer-popover-head">
        <span class="composer-section-label">${esc(wbCopy.plusMenuTitle || "Add Context & Files")}</span>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="room-close-popover" aria-label="${esc(wbCopy.closePopover || "Close")}">${icons.close || ""}</button>
      </div>
      <div class="plus-menu-list">
        <button type="button" class="plus-menu-item" data-action="room-plus-upload-file" title="${esc(uploadLabel)}" aria-label="${esc(uploadLabel)}">
          <span class="plus-menu-icon" aria-hidden="true">${icons.upload || ""}</span>
          <span class="plus-menu-label">${esc(uploadLabel)}</span>
        </button>
        <button type="button" class="plus-menu-item" data-action="room-plus-take-photo" title="${esc(cameraLabel)}" aria-label="${esc(cameraLabel)}">
          <span class="plus-menu-icon" aria-hidden="true">${icons.camera || ""}</span>
          <span class="plus-menu-label">${esc(cameraLabel)}</span>
        </button>
        <button type="button" class="plus-menu-item" data-action="room-plus-open-skills" title="${esc(skillsLabel)}" aria-label="${esc(skillsLabel)}">
          <span class="plus-menu-icon" aria-hidden="true">${icons.sparkles || ""}</span>
          <span class="plus-menu-label">${esc(skillsLabel)}</span>
          ${selectedSkillCount > 0 ? `<span class="plus-menu-badge">${selectedSkillCount}</span>` : ""}
        </button>
        <button type="button" class="plus-menu-item" data-action="room-plus-open-mention" title="${esc(mentionLabel)}" aria-label="${esc(mentionLabel)}">
          <span class="plus-menu-icon" aria-hidden="true">${icons.atSign || ""}</span>
          <span class="plus-menu-label">${esc(mentionLabel)}</span>
        </button>
      </div>
    </div>
  `;
}

export function renderRoomPopoverMarkup({
  detail,
  mode = "",
  fromPlus = false,
  mentionQuery = "",
  skillQuery = "",
  activeIndex = 0,
  skills = [],
  selectedSkills = [],
  copy = {},
  wbCopy = {},
  icons = {},
  localizeSkill = null,
} = {}) {
  if (!mode || !detail) return "";
  if (mode === "plus") {
    return renderRoomPlusPopoverMarkup({
      open: true,
      selectedSkillCount: Array.isArray(selectedSkills) ? selectedSkills.length : 0,
      copy,
      wbCopy,
      icons,
    });
  }
  if (mode === "mention") {
    return renderRoomMentionPopoverMarkup({
      detail,
      open: true,
      fromPlus,
      query: mentionQuery,
      activeIndex,
      copy,
      wbCopy,
      icons,
    });
  }
  if (mode === "skills") {
    return renderRoomSkillsPopoverMarkup({
      open: true,
      fromPlus,
      query: skillQuery,
      activeIndex,
      skills,
      selectedSkills,
      wbCopy,
      icons,
      localizeSkill,
    });
  }
  return "";
}

export function renderVideoAttachmentChip(att, copy, icons, action, retryAction = "") {
  const phase = att.uploading ? att.phase : att.failed ? "error" : "done";
  const label = phase === "compress" ? copy.videoCompressing
    : phase === "prepare" ? copy.filePreparing
    : phase === "retrying" ? (copy.fileRetrying || copy.fileUploading)
    : phase === "error" ? (copy.filePausedRetry || copy.uploadFailed)
    : phase === "done" ? copy.fileUploaded : copy.fileUploading;
  const percent = Math.max(0, Math.min(100, Number(att.uploadProgress) || 0));
  const measured = phase === "compress" || phase === "upload" || phase === "retrying";
  const size = formatBytesCompact(att.size);
  const poster = /^data:image\/jpeg;base64,/.test(att.poster || "")
    ? `<img alt="" src="${esc(att.poster)}">` : icons.fileVideo;
  const statusIcon = att.uploading ? icons.loader : att.failed ? (icons.refresh || icons.close) : icons.check;
  const resolvedRetryAction = retryAction || (action === "room-remove-attachment" ? "room-retry-attachment" : "retry-attachment");
  const retryBtn = att.failed
    ? `<button type="button" class="composer-chip-remove transfer-retry" data-action="${esc(resolvedRetryAction)}" data-local-id="${esc(att.localId)}" title="${esc(copy.retryUpload || label)}" aria-label="${esc(copy.retryUpload || label)}">${icons.refresh || "↻"}</button>`
    : "";
  const titleAttr = att.failed && att.errorMessage ? `${att.name} · ${att.errorMessage}` : att.name;
  return `<span id="transfer-${esc(att.localId)}" data-phase="${phase}" class="composer-chip composer-att-chip video-transfer">
    <span class="transfer-poster" aria-hidden="true">${poster}</span>
    <span class="transfer-body">
      <span class="composer-att-name" title="${esc(titleAttr)}">${esc(att.name)}</span>
      <span class="transfer-info">
        <span class="transfer-icon" aria-hidden="true">${statusIcon}</span>
        <span class="transfer-label">${esc(label)}</span>
        ${measured ? `<span class="transfer-percent">${percent}%</span>` : ""}
        <span class="transfer-size">${esc(size)}</span>
      </span>
      ${att.uploading ? `<progress aria-label="${esc(label)}" max="100" ${measured ? `value="${percent}"` : ""}></progress>` : ""}
    </span>
    ${retryBtn}
    <button type="button" class="composer-chip-remove" data-action="${action}" data-local-id="${esc(att.localId)}" aria-label="${esc(copy.removeFileAttachment)}">${icons.close}</button>
  </span>`;
}

export function renderRoomComposerChipsMarkup({
  attachments = [],
  skills = [],
  allSkills = [],
  wbCopy = {},
  icons = {},
  localizeSkill = null,
} = {}) {
  const attList = Array.isArray(attachments) ? attachments : [];
  const skList = Array.isArray(skills) ? skills : [];
  if (attList.length === 0 && skList.length === 0) return "";

  const imgAtts = attList.filter((a) => a && a.kind === "image");
  const fileAtts = attList.filter((a) => a && a.kind !== "image");
  const imgStripHtml =
    imgAtts.length > 0
      ? `<div class="composer-att-strip">${imgAtts
          .map((att) => {
            const sizeText = att.uploading ? wbCopy.uploadingFile || "Uploading..." : formatBytesCompact(att.size);
            return `
              <span class="composer-chip composer-att-chip is-image-tile${att.uploading ? " is-uploading" : ""}" title="${esc(att.name)}${sizeText ? ` · ${esc(sizeText)}` : ""}">
                ${
                  att.previewUrl
                    ? `<img class="composer-att-thumb" src="${esc(att.previewUrl)}" alt="${esc(att.name)}" />`
                    : `<span class="composer-att-icon">${icons.image || icons.paperclip || ""}</span>`
                }
                ${att.uploading ? `<span class="composer-att-tile-spin" aria-hidden="true">${icons.loader || ""}</span>` : ""}
                <button type="button" class="composer-chip-remove composer-att-tile-remove" data-action="room-remove-attachment" data-local-id="${esc(att.localId)}" aria-label="Remove attachment">${icons.close || ""}</button>
              </span>
            `;
          })
          .join("")}</div>`
      : "";

  const metaItemsHtml = [
    ...fileAtts.map((att) => {
      if (att.isVideo) return renderVideoAttachmentChip(att, wbCopy, icons, "room-remove-attachment", "room-retry-attachment");
      const sizeText = att.uploading
        ? att.phase === "retrying"
          ? `${wbCopy.fileRetrying || "Retrying"} ${Number.isFinite(att.uploadProgress) ? `${att.uploadProgress}%` : ""}`.trim()
          : Number.isFinite(att.uploadProgress) ? `${att.uploadProgress}%` : wbCopy.uploadingFile || "Uploading..."
        : att.failed
          ? wbCopy.filePausedRetry || wbCopy.uploadFailed || "Retry"
          : formatBytesCompact(att.size);
      const retryBtn = att.failed
        ? `<button type="button" class="composer-chip-remove transfer-retry" data-action="room-retry-attachment" data-local-id="${esc(att.localId)}" title="${esc(wbCopy.retryUpload || sizeText)}" aria-label="${esc(wbCopy.retryUpload || sizeText)}">${icons.refresh || "↻"}</button>`
        : "";
      return `
        <span class="composer-chip composer-att-chip${att.uploading ? " is-uploading" : ""}${att.failed ? " is-upload-error" : ""}" title="${esc(att.name)}${att.errorMessage ? ` · ${esc(att.errorMessage)}` : sizeText ? ` · ${esc(sizeText)}` : ""}">
          <span class="composer-att-icon">${icons.paperclip || ""}</span>
          <span class="composer-att-name">${esc(att.name)}</span>
          ${sizeText ? `<span class="composer-att-meta">${esc(sizeText)}</span>` : ""}
          ${retryBtn}
          <button type="button" class="composer-chip-remove" data-action="room-remove-attachment" data-local-id="${esc(att.localId)}" aria-label="Remove attachment">${icons.close || ""}</button>
        </span>
      `;
    }),
    ...skList.map((sk) => {
      const rawSkill = (Array.isArray(allSkills) ? allSkills : []).find((item) => item && item.name === sk);
      const meta = typeof localizeSkill === "function" ? localizeSkill(sk, rawSkill?.description || "") : null;
      const tip = meta?.description
        ? `${meta.localized && meta.label ? `${meta.label} — ` : ""}${meta.description}`
        : `/${sk}`;
      return `
        <span class="composer-chip" title="${esc(tip)}">
          <span>/${esc(sk)}</span>
          <button type="button" class="composer-chip-remove" data-action="room-remove-skill" data-skill="${esc(sk)}" aria-label="Remove skill">${icons.close || ""}</button>
        </span>
      `;
    }),
  ].join("");

  const metaStripHtml = metaItemsHtml ? `<div class="composer-meta-chips">${metaItemsHtml}</div>` : "";
  return `<div class="composer-chips">${imgStripHtml}${metaStripHtml}</div>`;
}

export function renderRoomComposerMarkup({
  detail,
  draft = "",
  sending = false,
  popoverMode = "",
  popoverFromPlus = false,
  mentionOpen = false,
  mentionQuery = "",
  skillQuery = "",
  activeIndex = 0,
  skills = [],
  selectedSkills = [],
  attachments = [],
  copy = {},
  wbCopy = {},
  sessionCopy = {},
  icons = {},
  localizeSkill = null,
} = {}) {
  const room = detail?.room || {};
  const resolvedMode = popoverMode || (mentionOpen ? "mention" : "");
  const attList = Array.isArray(attachments) ? attachments : [];
  const skList = Array.isArray(selectedSkills) ? selectedSkills : [];
  const hasUploading = attList.some((a) => a && a.uploading);
  const hasExtras = attList.length > 0 || skList.length > 0;
  const canSend = !sending && !hasUploading && (Boolean(String(draft || "").trim()) || attList.length > 0);
  const sendLabel = sending ? sessionCopy.sending || "Sending..." : sessionCopy.send || "Send";

  const popoverHtml = renderRoomPopoverMarkup({
    detail,
    mode: resolvedMode,
    fromPlus: popoverFromPlus,
    mentionQuery,
    skillQuery,
    activeIndex,
    skills,
    selectedSkills: skList,
    copy,
    wbCopy,
    icons,
    localizeSkill,
  });

  const chipsHtml = renderRoomComposerChipsMarkup({
    attachments: attList,
    skills: skList,
    allSkills: skills,
    wbCopy,
    icons,
    localizeSkill,
  });

  return `
    <form id="room-composer-form" class="composer-card room-composer-card" data-room-id="${esc(room.id || "")}">
      <div class="composer-drop-mask" aria-hidden="true">
        ${icons.upload || ""}
        <span>${esc(wbCopy.dropHint || "Drop files or images to attach")}</span>
      </div>
      <input type="file" id="room-composer-file-input" multiple hidden />
      <input type="file" id="room-composer-camera-input" accept="image/*" capture="environment" hidden />
      <div id="room-composer-popover-region">${popoverHtml}</div>
      <div id="room-composer-chips-region">${chipsHtml}</div>
      <textarea
        id="room-composer-input"
        class="composer-textarea"
        rows="2"
        placeholder="${esc((room.localWorkroom && copy.workroomPlaceholder) || copy.composerPlaceholder || "Message group, @mention or /skill...")}"
      >${esc(draft)}</textarea>
      <div class="composer-bar room-composer-bar">
        <div class="room-composer-bar-left">
          <button
            type="button"
            class="btn btn-icon composer-plus-btn${resolvedMode === "plus" || resolvedMode === "skills" || hasExtras ? " is-active" : ""}${resolvedMode === "plus" || resolvedMode === "skills" ? " is-open" : ""}"
            data-action="room-toggle-plus"
            data-plus-open="${resolvedMode === "plus" || resolvedMode === "skills" ? "1" : "0"}"
            aria-expanded="${resolvedMode === "plus" || resolvedMode === "skills" ? "true" : "false"}"
            title="${esc(resolvedMode === "plus" || resolvedMode === "skills" ? (wbCopy.closePopover || "Close") : (wbCopy.plusMenuTitle || "Add Context & Files"))}"
            aria-label="${esc(resolvedMode === "plus" || resolvedMode === "skills" ? (wbCopy.closePopover || "Close") : (wbCopy.plusMenuTitle || "Add Context & Files"))}"
          >
            <span class="composer-plus-icon" aria-hidden="true">${resolvedMode === "plus" || resolvedMode === "skills" ? (icons.close || "×") : (icons.plus || "+")}</span>
            ${hasExtras ? '<span class="composer-plus-dot" aria-hidden="true"></span>' : ""}
          </button>
          <button
            type="button"
            class="btn btn-icon composer-at-btn${resolvedMode === "mention" ? " is-active" : ""}"
            data-action="room-toggle-mention"
            title="${esc(copy.typeMention || "@Mention")}"
            aria-label="${esc(copy.typeMention || "@Mention")}"
          >${icons.atSign || "@"}</button>
        </div>
        <div class="composer-bar-spacer"></div>
        <div class="composer-bar-right">
          <button
            type="submit"
            class="btn btn-gold btn-icon composer-send-btn"
            title="${esc(sendLabel)}"
            aria-label="${esc(sendLabel)}"
            ${canSend ? "" : "disabled"}
          >${sending ? `<span class="spin-glyph" style="display:inline-flex;">${icons.loader || ""}</span>` : icons.arrowUp || icons.send || ""}</button>
        </div>
      </div>
    </form>
  `;
}
