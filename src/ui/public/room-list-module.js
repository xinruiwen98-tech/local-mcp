import { escHtml as esc } from "/assets/markdown.js";

export function renderRoomScopeBarMarkup({ enabled = false, scope = "all", roomCount = 0, copy = {}, icons = {} } = {}) {
  if (!enabled) return "";
  const c = copy || {};
  const tabs = [
    { id: "all", label: c.scopeAll || "All", disabled: false },
    { id: "groups", label: c.scopeGroups || "Groups", count: roomCount, disabled: false },
    { id: "direct", label: c.scopeDirect || "Direct", disabled: false },
  ];
  return `
    <div class="room-scope-strip" id="room-scope-strip">
      <div class="room-scope-seg" role="tablist">
        ${tabs
          .map(
            (t) => `
              <button
                type="button"
                role="tab"
                class="room-scope-btn${scope === t.id ? " is-active" : ""}${t.disabled ? " is-reserved" : ""}"
                data-action="room-set-scope"
                data-scope="${esc(t.id)}"
                aria-selected="${scope === t.id ? "true" : "false"}"
                ${t.disabled ? 'disabled aria-disabled="true"' : ""}
              >
                <span>${esc(t.label)}</span>
                ${t.count > 0 ? `<span class="room-scope-count">${t.count}</span>` : ""}
              </button>
            `
          )
          .join("")}
      </div>
    </div>
  `;
}

const ROOM_STATUS_RUNNING_SVG = `<svg class="session-status-svg is-spinning" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity="0.26"></circle><path d="M12 3a9 9 0 0 1 7.79 13.5"></path></svg>`;
const ROOM_STATUS_ERROR_SVG = `<svg class="session-status-svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity="0.44"></circle><line x1="12" y1="8" x2="12" y2="12.5"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;

function stripMarkdownPreview(raw = "") {
  return String(raw || "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)#+\s+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function renderRoomItemMarkup(room, { activeRoomId = "", formatRelativeTime = (x) => x || "", copy = {}, icons = {} } = {}) {
  const selected = room.id === activeRoomId;
  const st = room.runningCount > 0 || room.status === "running" || room.status === "arbitrating"
    ? "running"
    : room.status === "tripped" || room.status === "killed"
    ? "error"
    : "ready";
  const memberCount = Number(room.memberCount || 0);
  const memberText = (copy.memberCountLabel || "{n} members").replace("{n}", String(memberCount));
  const masterLabel = room.masterAlias ? `@${room.masterAlias}` : "";
  const lastKind = room.lastMessage?.kind || "";
  const rawSummary = stripMarkdownPreview(room.lastMessage?.summary || "");
  const preview =
    lastKind === "dispatch" && room.lastMessage?.mentions?.length
      ? `${copy.dispatchedPrefix || "▽ Dispatched to"} ${room.lastMessage.mentions[0]}`
      : room.lastMessage?.kind === "kill"
      ? copy.systemTasksStopped || "All active tasks stopped"
      : rawSummary || (masterLabel ? `${copy.roleMaster || "Lead"}: ${masterLabel}` : "");
  const metaLeftLabel = (st === "running" || st === "error") && masterLabel ? masterLabel : "";

  return `
    <div
      role="button"
      tabindex="0"
      class="session-item room-list-item${selected ? " is-selected" : ""}${room.pinned ? " is-pinned" : ""}${room.muted ? " is-muted" : ""}"
      data-action="room-select"
      data-room-id="${esc(room.id)}"
    >
      <div class="list-card-shell">
        <span class="room-avatar-grid" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
        <div class="list-card-main">
          <div class="session-item-top">
            <span class="session-title-lead">
              <div class="session-title" data-full-title="${esc(room.title || room.id)}">${esc(room.title || room.id)}</div>
              ${room.pinned ? `<span class="room-flag-icon is-pin" title="${esc(copy.pinChatLabel || "Pinned")}">${icons.pin || ""}</span>` : ""}
              ${room.muted ? `<span class="room-flag-icon is-muted" title="${esc(copy.muteChatLabel || "Muted")}">${icons.bellOff || ""}</span>` : ""}
            </span>
            <span class="session-item-top-right">
              ${
                st === "running"
                  ? `<span class="status-pill is-icon-only status-running" data-tip="${esc(copy.telemetryLive || "Running")}" aria-label="${esc(copy.telemetryLive || "Running")}">${icons.statusRunning || ROOM_STATUS_RUNNING_SVG}</span>`
                  : st === "error"
                  ? `<span class="status-pill is-icon-only status-error" data-tip="${esc(copy.statusError || "Error")}" aria-label="${esc(copy.statusError || "Error")}">${icons.statusError || ROOM_STATUS_ERROR_SVG}</span>`
                  : ""
              }
              <span class="session-time">${esc(formatRelativeTime(room.updatedAt))}</span>
            </span>
          </div>
          <div class="session-meta-row">
            ${preview ? `<div class="session-preview">${esc(preview)}</div>` : `<div class="session-preview"></div>`}
            <span class="session-meta-left room-meta-tail">
              <span class="room-member-pill">${esc(memberText)}</span>
              ${masterLabel && st === "ready" && !preview.includes(masterLabel) ? `<span class="room-master-handle">${esc(masterLabel)}</span>` : ""}
              ${metaLeftLabel ? `<span class="session-cwd">${esc(metaLeftLabel)}</span>` : ""}
            </span>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function renderRoomsListSectionMarkup({
  enabled = false,
  rooms = [],
  activeRoomId = "",
  scope = "all",
  searchQuery = "",
  formatRelativeTime = (x) => x || "",
  copy = {},
  icons = {},
} = {}) {
  if (!enabled) return "";
  if (scope === "direct") return "";
  const c = copy || {};
  const q = String(searchQuery || "").trim().toLowerCase();
  const filtered = (Array.isArray(rooms) ? rooms : []).filter((r) => {
    if (!q) return true;
    const hay = `${r.title || ""} ${r.masterAlias || ""} ${r.id || ""} ${r.lastMessage?.summary || ""}`.toLowerCase();
    return hay.includes(q);
  });

  const groupActionsHtml =
    scope === "groups"
      ? `<div class="room-scope-actions">
          <button
            type="button"
            class="btn btn-compact room-scope-act-btn"
            data-action="room-open-create-modal"
            title="${esc(c.createRoomTitle || "New Collab Room")}"
            aria-label="${esc(c.createRoomTitle || "New Collab Room")}"
          >${icons.plus || "+"}<span>${esc(c.newRoomBtn || "Room")}</span></button>
        </div>`
      : "";

  if (scope === "groups" && filtered.length === 0) {
    return `
      ${groupActionsHtml}
      <div class="empty-state room-empty-state">
        <div class="empty-title">${esc(c.emptyRoomsTitle || "No rooms yet")}</div>
        <button type="button" class="btn btn-gold" style="margin-top:8px" data-action="room-open-create-modal">
          ${icons.plus || "+"}
          <span>${esc(c.createRoomTitle || "New Collab Room")}</span>
        </button>
      </div>
    `;
  }

  if (filtered.length === 0) return "";

  return `
    ${groupActionsHtml}
    <div class="room-list-section" data-room-section="1">
      ${
        scope === "all"
          ? `<div class="room-section-head">
              <span class="room-section-tag">${esc(c.roomsSectionTag || "Collab Rooms")}</span>
              <span class="project-section-count">${filtered.length}</span>
            </div>`
          : ""
      }
      ${filtered.map((r) => renderRoomItemMarkup(r, { activeRoomId, formatRelativeTime, copy: c, icons })).join("")}
    </div>
  `;
}
