import { escHtml as esc } from "/assets/markdown.js";
import {
  renderBotAvatarMarkup,
  renderTemplatePresetCardsMarkup,
  resolveAvatarStateFromRuntime,
} from "./bot-avatar.js";

function renderRoomEngineIcon(engine, size, renderEngineIcon) {
  const fn = typeof renderEngineIcon === "function" ? renderEngineIcon : globalThis?.__lmcpRenderEngineIcon;
  if (typeof fn === "function") return fn(engine, { size });
  return `<span class="engine-brand-icon is-mono is-fallback" data-engine="fallback" aria-hidden="true"><svg viewBox="0 0 24 24" width="${size}" height="${size}" focusable="false" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M12 3.2 19.6 7.6v8.8L12 20.8 4.4 16.4V7.6L12 3.2Z"/><circle cx="12" cy="12" r="2.3" fill="currentColor"/></svg></span>`;
}

function triggerTypeLabel(type, copy) {
  if (type === "mention_or_master") return copy.typeMention || "@Mention";
  if (type === "keyword_regex_slash") return copy.typeKeyword || "Keyword/Slash";
  if (type === "task_lifecycle") return copy.typeLifecycle || "Lifecycle";
  if (type === "schedule_probe") return copy.typeSchedule || "Schedule Probe";
  if (type === "webhook") return copy.typeWebhook || "Webhook";
  return type;
}

function summarizeTriggerRule(trg) {
  const cfg = trg.config || {};
  if (trg.triggerType === "task_lifecycle") {
    const evs = Array.isArray(cfg.events) ? cfg.events.join(",") : "";
    if (cfg.softLimit) return `${evs} · ${cfg.softLimit}/${cfg.hardLimit || 50}`;
    return `${evs}${cfg.roleFilter ? ` · ${cfg.roleFilter}` : ""}`;
  }
  if (trg.triggerType === "keyword_regex_slash") {
    const parts = [];
    if (cfg.slash) parts.push(cfg.slash);
    if (Array.isArray(cfg.keywords) && cfg.keywords.length) parts.push(cfg.keywords.join(","));
    if (cfg.regex) parts.push(`/${cfg.regex}/`);
    return parts.join(" · ") || "match";
  }
  if (trg.triggerType === "schedule_probe") {
    return `${cfg.intervalSeconds || 60}s · ${String(cfg.probeCommand || "timer").slice(0, 32)}`;
  }
  if (trg.triggerType === "webhook") {
    return `${cfg.direction || "inbound"}${cfg.url ? ` · ${String(cfg.url).slice(0, 28)}` : ""}`;
  }
  return cfg.targetAlias ? `@${cfg.targetAlias}` : "@master";
}

function resolveMemberModelOptions(modelsByEngine, engine) {
  const cat = modelsByEngine?.[engine];
  return Array.isArray(cat?.models) ? cat.models : [];
}

function stripDeviceWrapper(rawLabel) {
  const text = String(rawLabel || "").trim();
  const match = text.match(/^LocalMCP\s*[(\uFF08](.+)[)\uFF09]$/i);
  return match && match[1].trim() ? match[1].trim() : text;
}

const COMMON_FALLBACK_ENGINES = [
  { engine: "codex", available: true },
  { engine: "claude", available: true },
  { engine: "antigravity", available: true },
  { engine: "gemini", available: true },
  { engine: "opencode", available: true },
  { engine: "cursor", available: true },
];

function isPeerDeviceOnline(d) {
  return Boolean(
    d &&
      (d.online ||
        d.status === "online" ||
        d.connected ||
        d.linkState === "connected" ||
        d.linkState === "online")
  );
}

function normalizeDeviceEngines(rawEngines) {
  if (Array.isArray(rawEngines) && rawEngines.length > 0) {
    const normalized = rawEngines
      .map((e) => {
        if (typeof e === "string" && e.trim()) {
          return { engine: e.trim(), available: true };
        }
        if (e && typeof e === "object" && e.engine) {
          return e;
        }
        return null;
      })
      .filter(Boolean);
    return normalized.filter((e) => Boolean(e.available || e.cliReady || e.running));
  }
  return [];
}

export async function loadPeerEngineViews(deviceId, fetchApi) {
  const id = String(deviceId || "").trim();
  if (!id) throw new Error("Missing peer device ID");
  const result = await fetchApi(`/api/peers/${encodeURIComponent(id)}/ui/sessions?view=recent&limit=1`, {
    bypassDeviceRewrite: true,
  });
  if (!result?.ok || result.data?.ok === false || !Array.isArray(result.data?.engines)) {
    throw new Error("Peer engine list unavailable");
  }
  return result.data.engines
    .filter((entry) => entry && typeof entry.engine === "string" && entry.engine.trim())
    .map(({ engine, available, cliReady, running, acpSupported }) => ({
      engine: engine.trim(), available: available === true, cliReady: cliReady === true,
      running: running === true, acpSupported: acpSupported === true,
    }));
}

export function buildRoomPickerDevices(state, engineLabel = (e) => e) {
  const allEngines = Array.isArray(state?.engines) ? state.engines : [];
  const contactInstalled = allEngines.filter((e) => e && e.engine && Boolean(e.available || e.cliReady || e.running));
  const contactFallback = contactInstalled.length ? contactInstalled : COMMON_FALLBACK_ENGINES;
  const rawDevices = Array.isArray(state?.peersDevices) ? state.peersDevices : [];
  const selfDevice = rawDevices.find((d) => d && d.isSelf) || null;
  const selfId = selfDevice?.deviceId || state?.hostDeviceId || state?.deviceId || "local";
  const selfLabel = stripDeviceWrapper(selfDevice?.alias || selfDevice?.name || state?.serverName || "LocalMCP");
  const activeId = String(state?.activeDeviceId || selfId);
  const localState = state?.roomEnginesByDevice instanceof Map ? state.roomEnginesByDevice.get(selfId) : null;
  const installedEngines = activeId === selfId
    ? allEngines.filter((e) => e && e.engine && Boolean(e.available || e.cliReady || e.running))
    : normalizeDeviceEngines(localState?.engines);

  const remotePeers = rawDevices.filter((d) => d && !d.isSelf && d.deviceId && d.deviceId !== selfId);
  const onlinePeers = remotePeers.filter(isPeerDeviceOnline);
  const offlinePeers = remotePeers.filter((d) => !isPeerDeviceOnline(d));

  const mapDevice = (dev, online) => {
    const engs = online ? dev.engines : [];
    return {
      deviceId: dev.deviceId,
      label: dev.label,
      isSelf: Boolean(dev.isSelf),
      contactType: dev.contactType === "contact" ? "contact" : "device",
      online: Boolean(online),
      items: engs.map((eng) => ({
        key: `${dev.deviceId}::${eng.engine}`,
        deviceId: dev.deviceId,
        deviceLabel: dev.label,
        contactType: dev.contactType === "contact" ? "contact" : "device",
        engine: eng.engine,
        engineName: engineLabel(eng.engine),
        models: dev.contactType === "contact" || (dev.isSelf && activeId === selfId) ? resolveMemberModelOptions(state?.modelsByEngine, eng.engine) : [],
      })),
    };
  };

  const selfEntry = mapDevice(
    {
      deviceId: selfId,
      label: selfLabel,
      isSelf: true,
      contactType: "device",
      engines: installedEngines,
    },
    true
  );

  const mapRemotePeer = (d, online) => {
    const cType = d.contactType === "contact" ? "contact" : "device";
    const remoteState = state?.roomEnginesByDevice instanceof Map ? state.roomEnginesByDevice.get(d.deviceId) : null;
    let engs = online ? normalizeDeviceEngines(remoteState?.engines ?? d.engines) : [];
    if (online && cType === "contact") {
      const raw = Array.isArray(d.engines) ? d.engines.map((e) => typeof e === "string" ? { engine: e.trim(), available: true } : e).filter((e) => e?.engine) : [];
      const usable = raw.filter((e) => Boolean(e.available || e.cliReady || e.running));
      engs = usable.length ? usable : raw.length ? raw : contactFallback;
      const allowed = Array.isArray(d.allowedEngines) && d.allowedEngines.length > 0
        ? d.allowedEngines
        : Array.isArray(d.contactProfile?.allowedEngines) && d.contactProfile.allowedEngines.length > 0
        ? d.contactProfile.allowedEngines
        : d.contactProfile?.defaultEngine
        ? [d.contactProfile.defaultEngine]
        : [];
      if (allowed.length > 0) {
        const allowSet = new Set(allowed.map((x) => String(x || "").trim().toLowerCase()));
        const filtered = engs.filter((e) => allowSet.has(String(e.engine || "").toLowerCase()));
        engs = filtered.length > 0 ? filtered : allowed.map((eng) => ({ engine: eng }));
      }
    }
    return mapDevice(
      {
        deviceId: d.deviceId,
        label: stripDeviceWrapper(d.alias || d.name || d.hostname || d.deviceId),
        isSelf: false,
        contactType: cType,
        engines: engs,
      },
      online
    );
  };

  const onlinePeerEntries = onlinePeers.map((d) => mapRemotePeer(d, true));
  const offlinePeerEntries = offlinePeers.map((d) => mapRemotePeer(d, false));

  return [selfEntry, ...onlinePeerEntries, ...offlinePeerEntries];
}

function resolveDeviceProjectsList(state, deviceId, isSelf = false) {
  const cleanId = String(deviceId || "").trim();
  const byDev = state?.roomProjectsByDevice instanceof Map ? state.roomProjectsByDevice : null;
  if (cleanId && byDev && Array.isArray(byDev.get(cleanId))) {
    return byDev.get(cleanId);
  }
  if (isSelf && Array.isArray(state?.projects)) {
    return state.projects;
  }
  return [];
}

function renderProjectOptionsHtml(projects, currentCwd, copy = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const cleanCur = String(currentCwd || "").trim();
  const seen = new Set();
  const opts = [];
  for (const p of list) {
    const pPath = String(p?.path || "").trim();
    if (!pPath || seen.has(pPath)) continue;
    seen.add(pPath);
    const pName = String(p?.name || "").trim();
    const label = pName && pName !== pPath ? `${pName} (${pPath})` : pPath;
    opts.push(`<option value="${esc(pPath)}"${cleanCur === pPath ? " selected" : ""}>${esc(label)}</option>`);
  }
  const hasCur = !cleanCur || seen.has(cleanCur);
  return `
    <option value=""${!cleanCur ? " selected" : ""}>${esc(copy.defaultProjectOption || "默认工作目录（未绑定项目）")}</option>
    ${!hasCur ? `<option value="${esc(cleanCur)}" selected>${esc(cleanCur)}</option>` : ""}
    ${opts.join("")}
  `;
}

function renderMemberChecklistMarkup({ state, copy = {}, wbCopy = {}, engineLabel = (e) => e, renderEngineIcon = null, existingKeys = new Set() } = {}) {
  const devices = buildRoomPickerDevices(state, engineLabel);
  const onlineDevices = devices.filter((d) => d.online);
  const selectedMap = state?.roomPickerSelected instanceof Map ? state.roomPickerSelected : new Map();
  const modelsMap = state?.roomPickerModels instanceof Map ? state.roomPickerModels : new Map();
  const cwdsMap = state?.roomPickerCwds instanceof Map ? state.roomPickerCwds : new Map();

  const requestedId = String(state?.roomPickerActiveDeviceId || "").trim();
  const activeDevice =
    onlineDevices.find((d) => d.deviceId === requestedId) ||
    onlineDevices.find((d) => d.isSelf) ||
    onlineDevices.find((d) => d.items.length > 0) ||
    onlineDevices[0] ||
    null;

  const selectedCountByDevice = new Map();
  for (const entry of selectedMap.values()) {
    if (!entry?.deviceId) continue;
    selectedCountByDevice.set(entry.deviceId, (selectedCountByDevice.get(entry.deviceId) || 0) + 1);
  }

  const selfBadge = copy.pickerLocalBadge || wbCopy?.peers?.thisDeviceTag || "Local";
  const renderDeviceRow = (dev) => {
    const displayName = dev.isSelf ? `${selfBadge} · ${dev.label}` : dev.label;
    if (!dev.online) {
      return `
        <button type="button" class="room-picker-dev-btn is-offline" disabled title="${esc(dev.label)}">
          <span class="status-dot"></span>
          <span class="room-picker-dev-name">${esc(displayName)}</span>
          <span class="room-picker-offline-badge">${esc(copy.pickerOfflineBadge || "Offline")}</span>
        </button>
      `;
    }
    const isActive = activeDevice && dev.deviceId === activeDevice.deviceId;
    const count = selectedCountByDevice.get(dev.deviceId) || 0;
    return `
      <button
        type="button"
        class="room-picker-dev-btn${isActive ? " is-active" : ""}"
        data-action="room-picker-select-device"
        data-device-id="${esc(dev.deviceId)}"
        title="${esc(dev.label)}"
      >
        <span class="status-dot is-online"></span>
        <span class="room-picker-dev-name">${esc(displayName)}</span>
        ${count > 0 ? `<span class="room-picker-count-pill">${count}</span>` : ""}
      </button>
    `;
  };

  const ownDevices = devices.filter((d) => d.contactType !== "contact");
  const externalContacts = devices.filter((d) => d.contactType === "contact");
  const leftDevicesHtml = ownDevices.map(renderDeviceRow).join("");
  const leftContactsHtml =
    externalContacts.length > 0
      ? `<div class="room-picker-dev-list">${externalContacts.map(renderDeviceRow).join("")}</div>`
      : `<div class="room-picker-contacts-empty">${esc(copy.pickerNoContactsHint || "No external contacts")}</div>`;

  const rightItems = activeDevice ? activeDevice.items : [];
  const engineState = activeDevice && state?.roomEnginesByDevice instanceof Map
    ? state.roomEnginesByDevice.get(activeDevice.deviceId) : null;
  const activeDeviceProjects = activeDevice
    ? resolveDeviceProjectsList(state, activeDevice.deviceId, activeDevice.isSelf)
    : [];
  const rightHtml =
    rightItems.length === 0
      ? `<div class="combo-empty">${esc(engineState?.status === "loading" ? (copy.pickerEnginesLoading || "Loading device engines...") : engineState?.status === "error" ? (copy.pickerEnginesFailed || "Couldn't load device engines. Select the device to retry.") : (copy.noInstalledEnginesHint || "No installed AI engines available"))}</div>`
      : `
        <div class="room-picker-list">
          ${rightItems
            .map((item) => {
              const alreadyIn = existingKeys.has(item.key);
              const isChecked = selectedMap.has(item.key);
              const chosenModel = String(selectedMap.get(item.key)?.model ?? modelsMap.get(item.key) ?? "").trim();
              const chosenCwd = String(selectedMap.get(item.key)?.cwd ?? cwdsMap.get(item.key) ?? "").trim();
              return `
                <div class="room-picker-row${alreadyIn ? " is-joined" : ""}${isChecked ? " is-checked" : ""}">
                  <div class="room-picker-row-main">
                    <label class="room-picker-check">
                      <input
                        type="checkbox"
                        name="memberKey"
                        value="${esc(item.key)}"
                        data-device-id="${esc(item.deviceId)}"
                        data-device-label="${esc(item.deviceLabel)}"
                        data-contact-type="${esc(item.contactType || "device")}"
                        data-engine="${esc(item.engine)}"
                        data-engine-name="${esc(item.engineName)}"
                        ${isChecked ? "checked" : ""}
                      />
                      <span class="room-picker-label">${renderRoomEngineIcon(item.engine, 15, renderEngineIcon)}<strong>${esc(item.engineName)}</strong></span>
                    </label>
                    ${
                      item.models.length > 0
                        ? `<select class="field-input room-picker-model" data-member-model="${esc(item.key)}" aria-label="${esc(copy.switchModelLabel || "Model")}">
                            <option value=""${!chosenModel ? " selected" : ""}>${esc(copy.defaultModelOption || "Default model")}</option>
                            ${item.models
                              .map((mdl) => {
                                const mid = typeof mdl === "string" ? mdl : mdl.id || mdl.value || "";
                                const mlabel = typeof mdl === "string" ? mdl : mdl.label || mdl.name || mid;
                                return mid ? `<option value="${esc(mid)}"${chosenModel === mid ? " selected" : ""}>${esc(mlabel)}</option>` : "";
                              })
                              .join("")}
                          </select>`
                        : ""
                    }
                  </div>
                  ${
                    isChecked
                      ? `<div class="room-picker-cwd-wrap">
                          <select
                            class="field-input room-picker-cwd-select"
                            data-member-cwd-select="${esc(item.key)}"
                            aria-label="${esc(copy.memberProjectLabel || "工作项目目录")}"
                          >
                            ${renderProjectOptionsHtml(activeDeviceProjects, chosenCwd, copy)}
                          </select>
                          <input
                            type="text"
                            class="field-input room-picker-cwd-input"
                            data-member-cwd="${esc(item.key)}"
                            value="${esc(chosenCwd)}"
                            placeholder="${esc(copy.memberCwdPlaceholder || "工作项目路径（可选，可下拉选择或手填）")}"
                          />
                        </div>`
                      : ""
                  }
                </div>
              `;
            })
            .join("")}
        </div>
      `;

  return `
    <div class="room-picker-split">
      <div class="room-picker-left">
        <div class="room-picker-section-head">${esc(copy.pickerDevicesHeading || "Devices")}</div>
        <div class="room-picker-dev-list">${leftDevicesHtml}</div>
        <div class="room-picker-section-head">${esc(copy.pickerContactsHeading || "Contacts")}</div>
        ${leftContactsHtml}
      </div>
      <div class="room-picker-right">
        ${rightHtml}
      </div>
    </div>
  `;
}

function resolveHumanDisplayLabel(member, { selfMemberId = "", ownerProfile = null, copy = {} } = {}) {
  if (!member) return copy.defaultSelfName || "Me";
  const isSelf = Boolean(
    (selfMemberId && member.id === selfMemberId) ||
      (ownerProfile?.ownerId && member.ownerId && member.ownerId === ownerProfile.ownerId)
  );
  const direct = String(member.nickname || member.displayName || "").trim();
  if (direct) return direct;
  if (isSelf) {
    return String(ownerProfile?.displayName || "").trim() || copy.defaultSelfName || "Me";
  }
  return String(member.alias || "").trim() || copy.roleHumanMember || "Member";
}

function resolveMemberTileMonogram(member, label) {
  const clean = String(label || member?.alias || "?").trim().replace(/^@+/, "");
  if (!clean) return "?";
  const isCjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(clean[0]);
  return isCjk ? clean.slice(0, 1) : clean.slice(0, 2).toUpperCase();
}

function sortMembersForGrid(members, room) {
  const rankOf = (m) => {
    if (m.kind === "human") {
      if (m.role === "owner") return 0;
      if (m.role === "admin") return 1;
      return 2;
    }
    if (m.id === room.masterMemberId || m.role === "master") return 3;
    return 4;
  };
  return [...members].sort((a, b) => rankOf(a) - rankOf(b));
}

export function renderRoomRightPaneMarkup({
  detail,
  bots = [],
  modelsByEngine = {},
  projectsByDevice = null,
  localProjects = [],
  selfDeviceId = "",
  renamingRoomId = "",
  deleteConfirmRoomId = "",
  clearConfirmRoomId = "",
  leaveConfirmRoomId = "",
  selectedMemberId = "",
  memberSearchQuery = "",
  membersExpanded = false,
  editingAnnouncement = false,
  editingNickname = false,
  addingHuman = false,
  filePreviewAvailable = false,
  engineLabel = (e) => e,
  renderEngineIcon = null,
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const room = detail?.room || {};
  const ownerProfile = detail?.ownerProfile || null;
  const rawMembers = Array.isArray(detail?.members) ? detail.members : [];
  const members = sortMembersForGrid(rawMembers, room);
  const botsById = new Map((Array.isArray(bots) ? bots : []).map((b) => [b.botId, b]));
  const aiMembers = members.filter((m) => m.kind !== "human");
  const humanMembers = members.filter((m) => m.kind === "human");
  const triggers = Array.isArray(detail?.triggers) ? detail.triggers : [];
  const isRenaming = renamingRoomId === room.id;
  const isConfirmingDelete = deleteConfirmRoomId === room.id;
  const isConfirmingClear = clearConfirmRoomId === room.id;
  const isConfirmingLeave = leaveConfirmRoomId === room.id;
  const canManageRoom = room.canManageRoom !== false;
  const isRoomOwner = room.isRoomOwner !== false;
  const onlyManagersEditMeta = Boolean(room.managePolicy?.onlyManagersEditMeta);
  const canEditMeta = canManageRoom || !onlyManagersEditMeta;
  const selfMember =
    humanMembers.find((m) => room.selfMemberId && m.id === room.selfMemberId) ||
    humanMembers.find((m) => m.role === "owner") ||
    humanMembers[0] ||
    null;
  const selfDisplayName = resolveHumanDisplayLabel(selfMember, {
    selfMemberId: room.selfMemberId,
    ownerProfile,
    copy,
  });
  const memberCountText = (copy.memberCountLabel || "{n} members").replace("{n}", String(members.length));

  const searchLower = String(memberSearchQuery || "").trim().toLowerCase();
  const filteredMembers = searchLower
    ? members.filter((m) => {
        const isHuman = m.kind === "human";
        const label = isHuman
          ? resolveHumanDisplayLabel(m, { selfMemberId: room.selfMemberId, ownerProfile, copy })
          : m.alias || m.displayName || "";
        const hay = `${label} ${m.alias || ""} ${m.displayName || ""} ${m.nickname || ""} ${m.engine || ""} ${m.deviceLabel || ""}`.toLowerCase();
        return hay.includes(searchLower);
      })
    : members;

  const MAX_COMPACT_TILES = 15;
  const showExpandToggle = !searchLower && filteredMembers.length > MAX_COMPACT_TILES;
  const visibleMembers =
    !searchLower && !membersExpanded && filteredMembers.length > MAX_COMPACT_TILES
      ? filteredMembers.slice(0, MAX_COMPACT_TILES)
      : filteredMembers;

  const selectedMember = selectedMemberId ? members.find((m) => m.id === selectedMemberId) || null : null;

  const memberTilesHtml = visibleMembers
    .map((m, idx) => {
      const isHuman = m.kind === "human";
      const isOwner = isHuman && m.role === "owner";
      const isAdmin = isHuman && m.role === "admin";
      const isMaster = !isHuman && (m.id === room.masterMemberId || m.role === "master");
      const isSelected = Boolean(selectedMember && selectedMember.id === m.id);
      const displayLabel = isHuman
        ? resolveHumanDisplayLabel(m, { selfMemberId: room.selfMemberId, ownerProfile, copy })
        : `@${m.alias}`;
      const shortName = isHuman ? displayLabel : m.alias;
      const mono = resolveMemberTileMonogram(m, shortName);
      const linkedBot = !isHuman && m.botId ? botsById.get(m.botId) || null : null;
      const botAvatarHtml =
        !isHuman && (linkedBot || m.botId)
          ? renderBotAvatarMarkup({
              avatar: linkedBot?.avatar || m.botAvatar || "",
              seedName: shortName || m.botId,
              state: resolveAvatarStateFromRuntime({ bot: linkedBot, runtime: linkedBot?.runtime, member: m }),
              size: 32,
              copy,
            })
          : `<span class="room-tile-mono">${esc(mono)}</span>`;
      const stClass = `status-${esc(m.status || "ready")}`;
      const roleTag = isOwner
        ? copy.roleOwner || "Owner"
        : isAdmin
        ? copy.roleAdmin || "Admin"
        : isMaster
        ? copy.roleMaster || "Lead"
        : "";
      const roleClass = isOwner ? "is-owner" : isAdmin ? "is-admin" : isMaster ? "is-master" : "";
      const devTip = isHuman
        ? `${displayLabel}${roleTag ? ` · ${roleTag}` : ""}`
        : `${displayLabel} · ${engineLabel(m.engine || "auto")} · ${stripDeviceWrapper(m.deviceLabel || m.deviceId || "Local")}`;

      return `
        <button
          type="button"
          class="room-member-tile room-node-card${isSelected ? " is-selected" : ""}${isHuman ? " is-human" : ""}${isOwner ? " is-owner" : ""}${isAdmin ? " is-admin" : ""}${isMaster ? " is-master" : ""}"
          data-action="room-select-member"
          data-room-id="${esc(room.id)}"
          data-member-id="${esc(m.id)}"
          data-member-kind="${esc(m.kind || "bound_session")}"
          data-member-tone="${idx % 6}"
          aria-pressed="${isSelected ? "true" : "false"}"
          title="${esc(devTip)}"
        >
          <span class="room-tile-avatar${isHuman ? " is-human" : ""}${isOwner ? " is-owner" : ""}${isMaster ? " is-master" : ""}${!isHuman && (linkedBot || m.botId) ? " is-oba" : ""}">
            ${botAvatarHtml}
            ${!isHuman ? `<span class="status-dot room-tile-dot ${stClass}"></span>` : ""}
          </span>
          <span class="room-tile-name">${esc(shortName)}</span>
          ${roleTag ? `<span class="room-tile-role ${roleClass}">${esc(roleTag)}</span>` : ""}
        </button>
      `;
    })
    .join("");

  const addTileHtml = canManageRoom
    ? `
        <button
          type="button"
          class="room-member-tile room-member-tile-add"
          data-action="room-open-add-member-modal"
          title="${esc(copy.addMemberBtn || "+ Add Member")}"
          aria-label="${esc(copy.addMemberBtn || "+ Add Member")}"
        >
          <span class="room-tile-avatar is-add">${icons.plus || "+"}</span>
          <span class="room-tile-name">${esc(copy.addShortBtn || "Add")}</span>
        </button>
      `
    : "";

  let inspectorHtml = "";
  if (selectedMember) {
    const m = selectedMember;
    const isHuman = m.kind === "human";
    const isOwner = isHuman && m.role === "owner";
    const isAdmin = isHuman && m.role === "admin";
    const isSelf = Boolean(selfMember && m.id === selfMember.id);
    const isMaster = !isHuman && (m.id === room.masterMemberId || m.role === "master");

    if (isHuman) {
      const hName = resolveHumanDisplayLabel(m, { selfMemberId: room.selfMemberId, ownerProfile, copy });
      const roleLabel = isOwner
        ? copy.roleOwner || "Owner"
        : isAdmin
        ? copy.roleAdmin || "Admin"
        : copy.roleHumanMember || "Member";
      const canToggleAdmin = isRoomOwner && !isOwner;
      const canKickHuman = !isOwner && !isSelf && (isRoomOwner || (canManageRoom && !isAdmin));
      inspectorHtml = `
        <div class="room-member-inspector is-human" data-inspector-member="${esc(m.id)}">
          <div class="room-inspector-head">
            <div class="room-inspector-title-wrap">
              <strong class="room-inspector-name">${esc(hName)}</strong>
              <span class="room-role-badge ${isOwner ? "is-owner" : isAdmin ? "is-admin" : ""}">${esc(roleLabel)}</span>
            </div>
            <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-close-member-inspector" aria-label="${esc(wbCopy.toolsClose || "Close")}">${icons.close || "×"}</button>
          </div>
          ${
            isSelf
              ? `<div class="room-inspector-meta">${esc(copy.multiDeviceSelfHint || "Shared across your devices")}</div>`
              : ""
          }
          <div class="room-node-row-bot room-member-actions">
            ${
              isSelf
                ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-start-edit-nickname" data-room-id="${esc(room.id)}">${esc(copy.myNicknameLabel || "My Alias")}</button>`
                : ""
            }
            ${
              canToggleAdmin
                ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-toggle-member-admin" data-room-id="${esc(room.id)}" data-member-id="${esc(m.id)}" data-next-role="${isAdmin ? "member" : "admin"}">${esc(isAdmin ? copy.unsetAdminBtn || "Remove Admin" : copy.setAdminBtn || "Make Admin")}</button>`
                : ""
            }
            ${
              canKickHuman
                ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-remove-member" data-room-id="${esc(room.id)}" data-member-id="${esc(m.id)}">${esc(copy.removeBtn || "Remove")}</button>`
                : ""
            }
          </div>
        </div>
      `;
    } else {
      const engName = engineLabel(m.engine || "auto");
      const devName = stripDeviceWrapper(m.deviceLabel || m.deviceId || "Local");
      const modelText = m.model || copy.defaultModelOption || "Default model";
      const modelOpts = resolveMemberModelOptions(modelsByEngine, m.engine);
      const hasCurInOpts = !m.model || modelOpts.some((x) => (typeof x === "string" ? x : x.id || x.value) === m.model);
      const isSelfDev = !m.deviceId || (selfDeviceId && m.deviceId === selfDeviceId);
      const devProjects =
        projectsByDevice instanceof Map && m.deviceId && Array.isArray(projectsByDevice.get(m.deviceId))
          ? projectsByDevice.get(m.deviceId)
          : isSelfDev
          ? localProjects
          : [];
      const curCwd = String(m.cwd || "").trim();
      inspectorHtml = `
        <div class="room-member-inspector" data-inspector-member="${esc(m.id)}">
          <div class="room-inspector-head">
            <div class="room-inspector-title-wrap">
              <span class="status-dot status-${esc(m.status || "ready")}"></span>
              <strong class="room-inspector-name">@${esc(m.alias)}</strong>
              ${isMaster ? `<span class="room-role-badge is-master">${esc(copy.roleMaster || "Lead")}</span>` : ""}
            </div>
            <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-close-member-inspector" aria-label="${esc(wbCopy.toolsClose || "Close")}">${icons.close || "×"}</button>
          </div>
          <div class="room-member-subline" title="${esc(`${engName} · ${devName} · ${modelText}`)}">
            <strong class="room-member-engine">${renderRoomEngineIcon(m.engine || "auto", 14, renderEngineIcon)}<span>${esc(engName)}</span></strong>
            <span class="room-member-sep" aria-hidden="true">·</span>
            <span class="room-member-device">${esc(devName)}</span>
          </div>
          ${
            canManageRoom && !room.localWorkroom && m.memberOrigin !== "external_contact"
              ? `<div class="room-member-cwd-box">
                  <select
                    class="field-input room-member-cwd-select"
                    data-action="room-change-member-cwd-select"
                    data-room-id="${esc(room.id)}"
                    data-member-id="${esc(m.id)}"
                    aria-label="${esc(copy.memberProjectLabel || "Working directory")}"
                  >
                    ${renderProjectOptionsHtml(devProjects, curCwd, copy)}
                  </select>
                  <div class="room-member-cwd-input-row">
                    <input
                      type="text"
                      class="field-input room-member-cwd-input"
                      data-member-cwd-input="${esc(m.id)}"
                      value="${esc(curCwd)}"
                      placeholder="${esc(copy.memberCwdPlaceholder || "Leave blank for default")}"
                    />
                    <button
                      type="button"
                      class="btn btn-ghost btn-compact"
                      data-action="room-save-member-cwd"
                      data-room-id="${esc(room.id)}"
                      data-member-id="${esc(m.id)}"
                    >${esc(copy.saveCwdBtn || "Save")}</button>
                  </div>
                </div>`
              : ""
          }
          <div class="room-node-row-bot room-member-actions">
            ${
              canManageRoom && !room.localWorkroom && modelOpts.length > 0
                ? `<select
                    class="field-input room-member-model-select"
                    data-action="room-change-member-model"
                    data-room-id="${esc(room.id)}"
                    data-member-id="${esc(m.id)}"
                    aria-label="${esc(copy.switchModelLabel || "Model")}"
                  >
                    <option value=""${!m.model ? " selected" : ""}>${esc(copy.defaultModelOption || "Default model")}</option>
                    ${!hasCurInOpts ? `<option value="${esc(m.model)}" selected>${esc(m.model)}</option>` : ""}
                    ${modelOpts
                      .map((mdl) => {
                        const mid = typeof mdl === "string" ? mdl : mdl.id || mdl.value || "";
                        const mlabel = typeof mdl === "string" ? mdl : mdl.label || mdl.name || mid;
                        if (!mid) return "";
                        return `<option value="${esc(mid)}"${m.model === mid ? " selected" : ""}>${esc(mlabel)}</option>`;
                      })
                      .join("")}
                  </select>`
                : ""
            }
            <span class="room-node-btns">
              ${
                canManageRoom && !isMaster && m.memberOrigin !== "external_contact"
                  ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-set-master" data-room-id="${esc(room.id)}" data-member-id="${esc(m.id)}">${esc(copy.setMasterBtn || "Set Lead")}</button>`
                  : ""
              }
              ${
                m.sessionKey
                  ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-drilldown-session" data-session-key="${esc(m.sessionKey)}" data-device-id="${esc(m.deviceId || "")}">${esc(copy.drilldownBtn || "Open Chat")}</button>`
                  : ""
              }
              ${
                canManageRoom
                  ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-remove-member" data-room-id="${esc(room.id)}" data-member-id="${esc(m.id)}">${esc(copy.removeBtn || "Remove")}</button>`
                  : ""
              }
            </span>
          </div>
        </div>
      `;
    }
  }

  const triggersHtml =
    triggers.length === 0
      ? `<div class="empty-state"><div class="empty-title">${esc(copy.emptyTriggers || "No trigger rules")}</div></div>`
      : triggers
          .map(
            (trg) => `
              <div class="room-trigger-card${trg.enabled ? " is-enabled" : ""}" data-trigger-id="${esc(trg.id)}">
                <div class="room-trigger-line1">
                  <span class="room-trigger-name" title="${esc(trg.name)}">${esc(trg.name)}</span>
                  <span class="room-trigger-type">${esc(triggerTypeLabel(trg.triggerType, copy))}</span>
                  <button
                    type="button"
                    class="room-switch-btn${trg.enabled ? " is-on" : ""}"
                    data-action="room-toggle-trigger"
                    data-room-id="${esc(room.id)}"
                    data-trigger-id="${esc(trg.id)}"
                    aria-pressed="${trg.enabled ? "true" : "false"}"
                  ><span class="room-switch-knob"></span></button>
                </div>
                <div class="room-trigger-line2">
                  <span class="room-trigger-meta">${esc(summarizeTriggerRule(trg))} · #${Number(trg.fireCount || 0)}</span>
                  <span class="room-trigger-ops">
                    ${
                      trg.triggerType === "schedule_probe"
                        ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-fire-trigger" data-room-id="${esc(room.id)}" data-trigger-id="${esc(trg.id)}">${esc(copy.testProbeBtn || "Probe")}</button>`
                        : ""
                    }
                    ${
                      !trg.builtinKey
                        ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-delete-trigger" data-room-id="${esc(room.id)}" data-trigger-id="${esc(trg.id)}">${esc(copy.deleteBtn || "Delete")}</button>`
                        : ""
                    }
                  </span>
                </div>
              </div>
            `
          )
          .join("");

  const managerRosterPills = humanMembers
    .filter((m) => m.role === "owner" || m.role === "admin")
    .map((m) => {
      const label = resolveHumanDisplayLabel(m, { selfMemberId: room.selfMemberId, ownerProfile, copy });
      const roleLabel = m.role === "owner" ? copy.roleOwner || "Owner" : copy.roleAdmin || "Admin";
      return `<span class="room-mgr-pill${m.role === "owner" ? " is-owner" : " is-admin"}">${esc(label)} · ${esc(roleLabel)}</span>`;
    })
    .join("");

  const announcementPreview = String(room.announcement || "").trim();

  return `
    <div class="right-pane-head hg-hatch">
      <div class="room-info-pane-title">
        ${icons.users || ""}
        <span>${esc(copy.groupInfoTitle || "Group Info")}</span>
        <span class="room-info-head-count">${esc(memberCountText)}</span>
      </div>
      ${filePreviewAvailable ? `<button type="button" class="btn btn-icon btn-compact" data-action="room-show-file-preview" title="${esc(wbCopy.tabFiles || "Files")}" aria-label="${esc(wbCopy.tabFiles || "Files")}">${icons.folder || ""}</button>` : ""}
      <button type="button" class="btn btn-icon btn-compact" data-action="toggle-right-panel" aria-label="${esc(wbCopy.toolsClose || "Close")}">${icons.close || "×"}</button>
    </div>
    <div class="right-pane-body" data-rendered-tab="room-info">
      <div class="room-side-body room-info-body">
        <div class="room-member-search-wrap">
          <span class="room-member-search-icon" aria-hidden="true">${icons.search || ""}</span>
          <input
            type="text"
            id="room-member-search-input"
            class="field-input room-member-search-input"
            data-action="room-member-search"
            value="${esc(memberSearchQuery || "")}"
            placeholder="${esc(copy.searchMembersPlaceholder || "Search members")}"
            autocomplete="off"
          />
          ${
            memberSearchQuery
              ? `<button type="button" class="btn btn-ghost btn-icon btn-compact room-member-search-clear" data-action="room-member-search-clear" aria-label="${esc(wbCopy.filesSelectClear || "Clear")}">${icons.close || "×"}</button>`
              : ""
          }
        </div>

        <div class="room-member-grid">
          ${memberTilesHtml}
          ${addTileHtml}
        </div>

        ${
          showExpandToggle
            ? `<button type="button" class="btn btn-ghost btn-compact room-members-more-btn" data-action="room-toggle-members-expand">
                <span>${esc(
                  membersExpanded
                    ? copy.collapseMembersBtn || "Collapse"
                    : (copy.showMoreMembersBtn || "Show all ({n})").replace("{n}", String(filteredMembers.length))
                )}</span>
              </button>`
            : ""
        }

        ${inspectorHtml}

        <div class="room-info-list">
          <div class="room-info-row room-info-profile">
            <div class="room-info-row-head">
              <span class="room-info-row-label">${esc(copy.roomNameRowLabel || "Group Name")}</span>
              ${
                !isRenaming && canEditMeta
                  ? `<button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-start-rename" data-room-id="${esc(room.id)}" title="${esc(copy.renameRoomLabel || "Rename group")}" aria-label="${esc(copy.renameRoomLabel || "Rename group")}">${icons.pencil || ""}</button>`
                  : ""
              }
            </div>
            ${
              isRenaming
                ? `<form id="room-rename-form" class="room-rename-form" data-room-id="${esc(room.id)}">
                    <input id="room-rename-input" name="title" type="text" class="field-input room-rename-input" value="${esc(room.title || "")}" required />
                    <button type="submit" class="btn btn-gold btn-icon btn-compact" title="${esc(copy.saveBtn || "Save")}">${icons.check || "✓"}</button>
                    <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-cancel-rename" title="${esc(copy.cancelBtn || "Cancel")}">${icons.close || "×"}</button>
                  </form>`
                : `<div class="room-info-row-val room-info-name">${esc(room.title || room.id)}</div>`
            }
          </div>

          <div class="room-info-row">
            <div class="room-info-row-head">
              <span class="room-info-row-label">${esc(copy.announcementLabel || "Notice")}</span>
              ${
                !editingAnnouncement && canEditMeta
                  ? `<button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-start-edit-announcement" data-room-id="${esc(room.id)}" title="${esc(copy.announcementLabel || "Notice")}" aria-label="${esc(copy.announcementLabel || "Notice")}">${icons.pencil || ""}</button>`
                  : ""
              }
            </div>
            ${
              editingAnnouncement
                ? `<form id="room-announcement-form" class="room-inline-edit-form" data-room-id="${esc(room.id)}">
                    <textarea id="room-announcement-input" name="announcement" class="field-input room-announcement-textarea" rows="3" placeholder="${esc(copy.announcementPlaceholder || "Group notice...")}">${esc(announcementPreview)}</textarea>
                    <div class="room-inline-edit-actions">
                      <button type="button" class="btn btn-ghost btn-compact" data-action="room-cancel-edit-announcement">${esc(copy.cancelBtn || "Cancel")}</button>
                      <button type="submit" class="btn btn-gold btn-compact">${esc(copy.saveBtn || "Save")}</button>
                    </div>
                  </form>`
                : `<div class="room-info-row-val room-announcement-preview${announcementPreview ? "" : " is-empty"}">${esc(announcementPreview || copy.announcementEmpty || "Not set")}</div>`
            }
          </div>

          <div class="room-info-row">
            <div class="room-info-row-head">
              <span class="room-info-row-label">${esc(copy.myNicknameLabel || "My Alias in Group")}</span>
              ${
                !editingNickname && selfMember
                  ? `<button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-start-edit-nickname" data-room-id="${esc(room.id)}" title="${esc(copy.myNicknameLabel || "My Alias")}" aria-label="${esc(copy.myNicknameLabel || "My Alias")}">${icons.pencil || ""}</button>`
                  : ""
              }
            </div>
            ${
              editingNickname && selfMember
                ? `<form id="room-nickname-form" class="room-rename-form" data-room-id="${esc(room.id)}" data-member-id="${esc(selfMember.id)}">
                    <input id="room-nickname-input" name="nickname" type="text" class="field-input room-rename-input" value="${esc(selfMember.nickname || selfMember.displayName || "")}" placeholder="${esc(copy.myNicknamePlaceholder || "Enter your nickname")}" />
                    <button type="submit" class="btn btn-gold btn-icon btn-compact" title="${esc(copy.saveBtn || "Save")}">${icons.check || "✓"}</button>
                    <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-cancel-edit-nickname" title="${esc(copy.cancelBtn || "Cancel")}">${icons.close || "×"}</button>
                  </form>`
                : `<div class="room-info-row-val">${esc(selfDisplayName)}</div>`
            }
          </div>

          <button type="button" class="room-info-row room-info-row-btn" data-action="room-open-search">
            <span class="room-info-row-label">${esc(copy.searchChatLabel || "Search Messages")}</span>
            <span class="room-info-row-chevron" aria-hidden="true">${icons.chevronRight || ""}</span>
          </button>
        </div>

        ${
          canManageRoom && !room.localWorkroom
            ? `<details class="room-advanced-details" id="room-advanced-rules">
                <summary class="room-advanced-summary">
                  <span class="room-manage-summary-left">${icons.shield || ""}<span>${esc(copy.groupManageLabel || "Group Admin")}</span></span>
                  <span class="room-advanced-count">${triggers.length}</span>
                </summary>
                <div class="room-advanced-body">
                  <div class="room-manage-block">
                    <div class="room-manage-block-head">
                      <span class="room-manage-label">${esc(copy.managersRowLabel || "Owner & Admins")}</span>
                      ${
                        isRoomOwner
                          ? `<button type="button" class="btn btn-ghost btn-compact" data-action="room-toggle-add-human">${esc(copy.addHumanBtn || "+ Add Person")}</button>`
                          : ""
                      }
                    </div>
                    <div class="room-mgr-pill-list">${managerRosterPills}</div>
                    ${
                      addingHuman && isRoomOwner
                        ? `<form id="room-add-human-form" class="room-rename-form" data-room-id="${esc(room.id)}">
                            <input id="room-add-human-input" name="displayName" type="text" class="field-input room-rename-input" placeholder="${esc(copy.addHumanPlaceholder || "Person name")}" required />
                            <button type="submit" class="btn btn-gold btn-compact">${esc(copy.addHumanConfirmBtn || "Add")}</button>
                            <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="room-toggle-add-human">${icons.close || "×"}</button>
                          </form>`
                        : ""
                    }
                  </div>

                  <div class="room-master-orch-row">
                    <span class="room-master-orch-label">${esc(copy.onlyManagersEditLabel || "Managers only edit info")}</span>
                    <button
                      type="button"
                      class="room-switch-btn${onlyManagersEditMeta ? " is-on" : ""}"
                      data-action="room-toggle-only-managers-edit"
                      data-room-id="${esc(room.id)}"
                      aria-pressed="${onlyManagersEditMeta ? "true" : "false"}"
                    ><span class="room-switch-knob"></span></button>
                  </div>

                  ${
                    aiMembers.length > 0
                      ? `<div class="room-manage-select-row">
                          <label class="room-manage-label" for="room-default-master-select">${esc(copy.defaultMasterLabel || "Default Lead AI")}</label>
                          <select
                            id="room-default-master-select"
                            class="field-input room-manage-select"
                            data-action="room-select-default-master"
                            data-room-id="${esc(room.id)}"
                          >
                            ${aiMembers
                              .map(
                                (am) =>
                                  `<option value="${esc(am.id)}"${am.id === room.masterMemberId ? " selected" : ""}>@${esc(am.alias)} (${esc(engineLabel(am.engine || "auto"))})</option>`
                              )
                              .join("")}
                          </select>
                        </div>`
                      : ""
                  }

                  <div class="room-master-orch-row">
                    <span class="room-master-orch-label">${esc(copy.orchestratorOnlyLabel || "Orchestrator Only")}</span>
                    <button
                      type="button"
                      class="room-switch-btn${room.orchestratorOnly ? " is-on" : ""}"
                      data-action="room-toggle-orchestrator-only"
                      data-room-id="${esc(room.id)}"
                      aria-pressed="${room.orchestratorOnly ? "true" : "false"}"
                    ><span class="room-switch-knob"></span></button>
                  </div>

                  <button type="button" class="btn btn-compact room-side-act-btn" data-action="room-open-trigger-modal">
                    <span>${esc(copy.newTriggerBtn || "+ New Rule")}</span>
                  </button>
                  <div class="room-trigger-list">
                    ${triggersHtml}
                  </div>
                </div>
              </details>`
            : ""
        }

        <div class="room-info-list room-pref-list">
          <div class="room-pref-row">
            <span class="room-pref-label">${esc(copy.muteChatLabel || "Mute Alerts")}</span>
            <button
              type="button"
              class="room-switch-btn${room.muted ? " is-on" : ""}"
              data-action="room-toggle-muted"
              data-room-id="${esc(room.id)}"
              aria-pressed="${room.muted ? "true" : "false"}"
            ><span class="room-switch-knob"></span></button>
          </div>
          <div class="room-pref-row">
            <span class="room-pref-label">${esc(copy.pinChatLabel || "Pin Group")}</span>
            <button
              type="button"
              class="room-switch-btn${room.pinned ? " is-on" : ""}"
              data-action="room-toggle-pinned"
              data-room-id="${esc(room.id)}"
              aria-pressed="${room.pinned ? "true" : "false"}"
            ><span class="room-switch-knob"></span></button>
          </div>
          <div class="room-pref-row">
            <span class="room-pref-label">${esc(copy.showNicknamesLabel || "Show Nicknames")}</span>
            <button
              type="button"
              class="room-switch-btn${room.showMemberNicknames !== false ? " is-on" : ""}"
              data-action="room-toggle-show-nicknames"
              data-room-id="${esc(room.id)}"
              aria-pressed="${room.showMemberNicknames !== false ? "true" : "false"}"
            ><span class="room-switch-knob"></span></button>
          </div>
        </div>

        <div class="room-danger-zone">
          ${
            canManageRoom
              ? isConfirmingClear
                ? `<div class="room-delete-confirm-box">
                    <div class="room-delete-confirm-text">${esc(copy.clearHistoryConfirm || "Clear all messages in this group?")}</div>
                    <div class="room-delete-confirm-actions">
                      <button type="button" class="btn btn-compact" data-action="room-clear-history-cancel">${esc(copy.cancelBtn || "Cancel")}</button>
                      <button type="button" class="btn btn-compact room-delete-btn" data-action="room-clear-history-confirm" data-room-id="${esc(room.id)}">${esc(copy.clearHistoryConfirmBtn || "Confirm Clear")}</button>
                    </div>
                  </div>`
                : `<button type="button" class="btn btn-ghost room-side-act-btn room-clear-btn" data-action="room-clear-history-request" data-room-id="${esc(room.id)}">
                    ${icons.eraser || ""}
                    <span>${esc(copy.clearHistoryBtn || "Clear Chat History")}</span>
                  </button>`
              : ""
          }
          ${
            isRoomOwner
              ? isConfirmingDelete
                ? `<div class="room-delete-confirm-box">
                    <div class="room-delete-confirm-text">${esc(copy.deleteRoomConfirm || "Delete this group and clear all messages?")}</div>
                    <div class="room-delete-confirm-actions">
                      <button type="button" class="btn btn-compact" data-action="room-delete-cancel">${esc(copy.cancelBtn || "Cancel")}</button>
                      <button type="button" class="btn btn-compact room-delete-btn" data-action="room-delete-confirm" data-room-id="${esc(room.id)}">${esc(copy.deleteRoomConfirmBtn || "Confirm Delete")}</button>
                    </div>
                  </div>`
                : `<button type="button" class="btn room-side-act-btn room-delete-btn" data-action="room-delete-request" data-room-id="${esc(room.id)}">
                    ${icons.trash || ""}
                    <span>${esc(copy.deleteRoomBtn || "Delete Group")}</span>
                  </button>`
              : isConfirmingLeave
              ? `<div class="room-delete-confirm-box">
                  <div class="room-delete-confirm-text">${esc(copy.leaveRoomConfirm || "Leave this group?")}</div>
                  <div class="room-delete-confirm-actions">
                    <button type="button" class="btn btn-compact" data-action="room-leave-cancel">${esc(copy.cancelBtn || "Cancel")}</button>
                    <button type="button" class="btn btn-compact room-delete-btn" data-action="room-leave-confirm" data-room-id="${esc(room.id)}">${esc(copy.leaveRoomConfirmBtn || "Leave")}</button>
                  </div>
                </div>`
              : `<button type="button" class="btn room-side-act-btn room-delete-btn" data-action="room-leave-request" data-room-id="${esc(room.id)}">
                  ${icons.logout || ""}
                  <span>${esc(copy.leaveRoomBtn || "Leave Group")}</span>
                </button>`
          }
        </div>
      </div>
    </div>
  `;
}

export function renderRoomModalsMarkup({ state, copy = {}, wbCopy = {}, icons = {}, engineLabel = (e) => e, renderEngineIcon = null, modelOptions = () => [], effortOptions = () => [], formatEffort = (e) => e, effortLabel = "Reasoning", defaultLabel = "Default", modelDefaultLabel = "Default" } = {}) {
  const modal = state.roomModal;
  if (!modal) return "";

  if (modal === "local-create" || modal === "local-add") {
    const adding = modal === "local-add";
    const sessions = state.workroomCandidates || [];
    return `<div class="modal-backdrop" data-action="close-modals">
      <div class="modal-card room-modal-card workroom-picker" data-stop-prop="1" role="dialog" aria-modal="true" aria-labelledby="workroom-title">
        <div class="modal-head hg-hatch">
          <div class="modal-head-left">
            <span class="modal-tag">${esc(copy.bindModalTag)}</span>
            <h3 id="workroom-title" class="modal-title">${esc(adding ? copy.addMemberTitle : copy.createRoomTitle)}</h3>
          </div>
          <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(copy.cancelBtn)}">${icons.close}</button>
        </div>
        <form id="workroom-form" class="modal-form">
          <div class="modal-body">
            ${adding ? "" : `<label class="field-group">
              <span class="field-label">${esc(copy.roomTitleLabel)}</span>
              <input class="field-input" name="title" maxlength="100" placeholder="${esc(copy.roomTitlePlaceholder)}">
            </label>`}
            <label class="field-group">
              <span class="field-label">${esc(copy.bindModalTitle)} · ${sessions.length}</span>
              <input class="field-input" id="workroom-filter" type="search" autocomplete="off" placeholder="${esc(wbCopy.searchPlaceholder || copy.searchMembersPlaceholder)}">
            </label>
            <div class="workroom-options">
              ${sessions.map((s) => `<label class="workroom-option" data-workroom-option>
                <input type="${adding ? "radio" : "checkbox"}" name="sessionKey" value="${esc(s.id)}">
                <span class="workroom-session" title="${esc(s.cwd)}">
                  <strong>${esc(s.title || s.sessionId)}</strong>
                  <span>${esc(engineLabel(s.engine))} · ${esc(s.sessionId.slice(-6))} · ${esc(s.cwd)}</span>
                </span>
              </label>`).join("")}
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn)}</button>
            <button type="submit" class="btn btn-gold" ${sessions.length ? "" : "disabled"}>${esc(adding ? copy.addMemberConfirmBtn : copy.createBtn)}<span id="workroom-count"></span></button>
          </div>
        </form>
      </div>
    </div>`;
  }

  if (modal === "create-room") {
    const selectedCount = state.roomPickerSelected instanceof Map ? state.roomPickerSelected.size : 0;
    const baseCreateBtn = copy.createBtn || "Create Group";
    const createBtnText =
      selectedCount > 0
        ? (copy.pickerSelectedCount || "{btn} ({n} selected)")
            .replace("{btn}", baseCreateBtn)
            .replace("{n}", String(selectedCount))
        : baseCreateBtn;
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card room-modal-picker" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.createRoomTag || "GROUP // NEW")} ]</span>
              <h3 class="modal-title">${esc(copy.createRoomTitle || "New Group")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-create-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="room-create-title">${esc(copy.roomTitleLabel || "Group Name")}</label>
                <input id="room-create-title" name="title" type="text" class="field-input" value="${esc(state.roomPickerTitle || "")}" placeholder="${esc(copy.roomTitlePlaceholder || "Auto-named from members if blank")}" />
              </div>
              <div class="field-group">
                <label class="field-label">${esc(copy.selectMembersLabel || "Select AI Members")}</label>
                ${renderMemberChecklistMarkup({ state, copy, wbCopy, engineLabel, renderEngineIcon })}
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(createBtnText)}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "add-member") {
    const existingKeys = new Set(
      (state.activeRoomDetail?.members || []).map((m) => `${m.deviceId || ""}::${m.engine || ""}`)
    );
    const selectedCount = state.roomPickerSelected instanceof Map ? state.roomPickerSelected.size : 0;
    const baseAddBtn = copy.addMemberConfirmBtn || "Add Selected";
    const addBtnText =
      selectedCount > 0
        ? (copy.pickerSelectedCount || "{btn} ({n} selected)")
            .replace("{btn}", baseAddBtn)
            .replace("{n}", String(selectedCount))
        : baseAddBtn;
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card room-modal-picker" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.groupInfoTitle || "GROUP // ADD")} ]</span>
              <h3 class="modal-title">${esc(copy.addMemberTitle || "Add Members")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-add-members-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label">${esc(copy.selectMembersLabel || "Select AI Members")}</label>
                ${renderMemberChecklistMarkup({ state, copy, wbCopy, engineLabel, renderEngineIcon, existingKeys })}
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(addBtnText)}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "templates") {
    const templates = Array.isArray(state.botTemplates) ? state.botTemplates : [];
    const engines = (Array.isArray(state.engines) ? state.engines : []).filter((e) => e?.engine && (e.available || e.installed || e.cliInstalled || e.desktopInstalled)).map((e) => e.engine);
    const engineOpts = Array.from(new Set(engines));
    const draft = state.roomTemplateDraft || {};
    const firstEngine = engineOpts.includes(draft.engine) ? draft.engine : engineOpts[0] || "";
    const models = modelOptions(firstEngine);
    const selectedModel = models.some((m) => m.id === draft.defaultModel) ? draft.defaultModel : "";
    const efforts = effortOptions(firstEngine, selectedModel);
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card room-modal-wide" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.templatesTag || "BOT // TEMPLATES")} ]</span>
              <h3 class="modal-title">${esc(copy.templatesTitle || "Bot Templates")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <div class="modal-body">
            <div class="room-tpl-list">
              ${
                templates.length === 0
                  ? renderTemplatePresetCardsMarkup({ copy, escape: esc, icons })
                  : templates
                      .map(
                        (tpl) => `
                          <div class="room-tpl-row">
                            <span class="room-tpl-info">
                              <strong>${esc(tpl.name)}</strong>
                              <span class="room-fui-badge">${esc(tpl.engine)}${tpl.defaultModel ? ` · ${esc(tpl.defaultModel)}` : ""}</span>
                            </span>
                            <button type="button" class="btn btn-ghost btn-compact" data-action="room-delete-template" data-template-id="${esc(tpl.id)}">${esc(copy.deleteBtn || "Delete")}</button>
                          </div>
                        `
                      )
                      .join("")
              }
            </div>
            <form id="room-template-form" class="room-tpl-form">
              <div class="room-form-grid">
                <div class="field-group">
                  <label class="field-label" for="tpl-name">${esc(copy.templateNameLabel || "Template Name")}</label>
                  <input id="tpl-name" name="name" type="text" class="field-input" value="${esc(draft.name || "")}" required />
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-engine">${esc(copy.templateEngineLabel || "Engine")}</label>
                  <select id="tpl-engine" name="engine" class="field-input" required>
                    ${engineOpts.length ? "" : `<option value="">${esc(copy.noInstalledEnginesHint || "No installed AI engines available")}</option>`}
                    ${engineOpts.map((eng) => `<option value="${esc(eng)}"${eng === firstEngine ? " selected" : ""}>${esc(eng)}</option>`).join("")}
                  </select>
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-model">${esc(copy.templateModelLabel || "Default Model")}</label>
                  <select id="tpl-model" name="defaultModel" class="field-input">
                    <option value="">${esc(modelDefaultLabel)}</option>
                    ${models.map((m) => `<option value="${esc(m.id)}"${m.id === selectedModel ? " selected" : ""}>${esc(m.label || m.id)}</option>`).join("")}
                  </select>
                </div>
                <div class="field-group" id="tpl-effort-group" ${efforts.length ? "" : 'style="display:none"'}>
                  <label class="field-label" for="tpl-effort">${esc(effortLabel)}</label>
                  <select id="tpl-effort" name="defaultEffort" class="field-input">
                    <option value="">${esc(defaultLabel)}</option>
                    ${efforts.map((e) => `<option value="${esc(e)}"${e === draft.defaultEffort ? " selected" : ""}>${esc(formatEffort(e))}</option>`).join("")}
                  </select>
                </div>
              </div>
            </form>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
            <button type="submit" form="room-template-form" class="btn btn-gold" ${engineOpts.length ? "" : "disabled"}>${esc(copy.addTemplateBtn || "Save Template")}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal === "bind-member") {
    const sessions = Array.isArray(state.sessions) ? state.sessions.slice(0, 40) : [];
    const devices = [
      { id: state.hostDeviceId || state.deviceId || "local", label: state.serverName || "Local" },
      ...(Array.isArray(state.peersDevices) ? state.peersDevices.map((p) => ({ id: p.deviceId, label: p.alias || p.hostname || p.deviceId })) : []),
    ];
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.bindModalTag || "NODE // BIND")} ]</span>
              <h3 class="modal-title">${esc(copy.bindModalTitle || "Bind Live Session")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-bind-member-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="bind-device">${esc(copy.deviceLabel || "Device")}</label>
                <select id="bind-device" name="deviceId" class="field-input">
                  ${devices.map((d) => `<option value="${esc(d.id)}">${esc(d.label)}</option>`).join("")}
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="bind-session">${esc(copy.sessionLabel || "Live Session")}</label>
                <select id="bind-session" name="sessionKey" class="field-input">
                  ${sessions
                    .map((s) => `<option value="${esc(s.id)}">${esc(`[${s.engine}] ${(s.title || s.sessionId || s.id).slice(0, 48)}`)}</option>`)
                    .join("")}
                </select>
              </div>
              <div class="room-form-grid">
                <div class="field-group">
                  <label class="field-label" for="bind-alias">${esc(copy.aliasLabel || "Node Alias")}</label>
                  <input id="bind-alias" name="alias" type="text" class="field-input" required placeholder="worker-1" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="bind-role">${esc(copy.roleLabel || "Role")}</label>
                  <select id="bind-role" name="role" class="field-input">
                    <option value="worker">${esc(copy.roleWorker || "Worker")}</option>
                    <option value="master">${esc(copy.roleMaster || "Master")}</option>
                    <option value="arbiter">${esc(copy.roleArbiter || "Arbiter")}</option>
                  </select>
                </div>
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(copy.bindConfirmBtn || "Bind Node")}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "template-member") {
    const templates = Array.isArray(state.botTemplates) ? state.botTemplates : [];
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.tplMemberTag || "NODE // TEMPLATE")} ]</span>
              <h3 class="modal-title">${esc(copy.tplMemberTitle || "New Node from Template")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-tpl-member-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="tpl-member-select">${esc(copy.selectTemplateLabel || "Template")}</label>
                <select id="tpl-member-select" name="templateId" class="field-input" required>
                  ${templates.map((t) => `<option value="${esc(t.id)}">${esc(`${t.name} (${t.engine})`)}</option>`).join("")}
                </select>
              </div>
              <div class="room-form-grid">
                <div class="field-group">
                  <label class="field-label" for="tpl-member-alias">${esc(copy.aliasLabel || "Node Alias")}</label>
                  <input id="tpl-member-alias" name="alias" type="text" class="field-input" placeholder="reviewer" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="tpl-member-role">${esc(copy.roleLabel || "Role")}</label>
                  <select id="tpl-member-role" name="role" class="field-input">
                    <option value="worker">${esc(copy.roleWorker || "Worker")}</option>
                    <option value="master">${esc(copy.roleMaster || "Master")}</option>
                    <option value="arbiter">${esc(copy.roleArbiter || "Arbiter")}</option>
                  </select>
                </div>
              </div>
              <label class="toggle-filter">
                <input type="checkbox" name="instantiateNow" />
                <span>${esc(copy.instantiateNowLabel || "Start Session Now")}</span>
              </label>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold" ${templates.length === 0 ? "disabled" : ""}>${esc(copy.tplConfirmBtn || "Create Node")}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (modal === "create-trigger") {
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card room-modal-card" data-stop-prop="1" role="dialog" aria-modal="true">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(copy.triggerModalTag || "TRIGGER // RULE")} ]</span>
              <h3 class="modal-title">${esc(copy.triggerModalTitle || "New Trigger Rule")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals">${icons.close || "×"}</button>
          </div>
          <form id="room-trigger-form" class="modal-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="trg-name">${esc(copy.triggerNameLabel || "Rule Name")}</label>
                <input id="trg-name" name="name" type="text" class="field-input" required />
              </div>
              <div class="field-group">
                <label class="field-label" for="trg-type">${esc(copy.triggerTypeLabel || "Trigger Source")}</label>
                <select id="trg-type" name="triggerType" class="field-input">
                  <option value="keyword_regex_slash">${esc(copy.typeKeyword || "Keyword/Slash")}</option>
                  <option value="mention_or_master">${esc(copy.typeMention || "@Mention")}</option>
                  <option value="task_lifecycle">${esc(copy.typeLifecycle || "Lifecycle")}</option>
                  <option value="schedule_probe">${esc(copy.typeSchedule || "Schedule Probe")}</option>
                  <option value="webhook">${esc(copy.typeWebhook || "Webhook")}</option>
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="trg-cond">${esc(copy.triggerConfigLabel || "Match Condition")}</label>
                <input id="trg-cond" name="condition" type="text" class="field-input" placeholder="/deploy | keyword | git status -s | https://..." />
              </div>
              <div class="field-group">
                <label class="field-label" for="trg-target">${esc(copy.triggerTargetLabel || "Target Alias")}</label>
                <input id="trg-target" name="targetAlias" type="text" class="field-input" placeholder="master" />
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(copy.cancelBtn || "Cancel")}</button>
              <button type="submit" class="btn btn-gold">${esc(copy.triggerSaveBtn || "Add Rule")}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  return "";
}
