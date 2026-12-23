import { execFile } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import {
  isTrustedMobileOrigin,
  signUiSessionToken,
  UI_SESSION_RENEW_INTERVAL_MS,
  UI_SESSION_TTL_MS,
  UI_SESSION_TTL_SECONDS,
  verifyUiSessionToken,
} from "../core/auth.js";
import {
  analyzeAuthInput,
  detectAuthPageLanguage,
  getAuthSessionLinkHint,
  renderAuthPageHtml,
} from "../core/auth-page.js";
import { discoverLocalSkills } from "../core/context-discovery.js";
import { isPathInside } from "../core/config.js";
import { renderJoinPageHtml } from "../core/join-page.js";
import { renderPortalPageHtml } from "../core/portal-page.js";
import { corsHeaders, readJsonBody } from "../core/protocol.js";
import { safeEqualStr } from "../core/safe-equal.js";
import { extractRequestOrigin } from "../core/remote-links.js";
import {
  createAndroidUpdateProxy,
  normalizeAndroidUpdateChannel,
} from "../core/android-update-proxy.js";
import { createShareStore, inspectArtifactDescriptorForShare } from "../core/share-store.js";
import { createReplyTicketStore } from "../core/reply-ticket-store.js";
import {
  buildFileContentDisposition,
  createFileShareStore,
  parseByteRange,
} from "../core/file-share-store.js";
import { createScopedFileShareP2pHandler } from "../core/file-share-p2p.js";
import { getUnifiedUpdateStatus, invokeSelfUpdate, recordUiActivityForMcp } from "../core/updater-client.js";
import { acceptWebSocketUpgrade } from "../core/ws-server.js";
import { extractInlineSkillNames } from "./public/user-message-collapse.js";
import {
  createAttachmentStore,
  isSafeInlinePreviewMime,
  MAX_ATTACHMENT_BYTES,
  MAX_JSON_ATTACHMENT_BYTES,
} from "./attachments.js";
import {
  buildWorkflowPresetInstruction,
  parseSlashPresetCommand,
} from "../agents/workflow-presets.js";
import { readAntigravityBgTaskLogTail } from "../agents/providers/antigravity-transcript.js";
import { getUiCopy } from "./copy.js";
import {
  AMBIGUOUS_MPEG_TS_EXTS,
  detectMagicBytes,
  MAGIC_SNIFF_BYTES,
  readFileHead,
  sniffWorkspaceFile,
} from "./file-sniff.js";
import {
  DEFAULT_WINDOW_LINES,
  MAX_WINDOW_BYTES,
  readWorkspaceTextWindow,
} from "./file-window.js";
import { renderQrSvg } from "./qr.js";
import { createTailRemoteManager, redactSensitiveText } from "../remote-desktop/tailremote-manager.js";
import { createLanDiscovery } from "../peers/lan-discovery.js";
import { createPeersRouter } from "../peers/router.js";
import { createPeerStore } from "../peers/store.js";
import { createRoomsHttpHandler } from "../rooms/router.js";
import { createRoomService } from "../rooms/service.js";
import { createBotsHttpHandler } from "../bots/router.js";
import { resolveTerminalDeliveryStatusFromTask } from "../bots/store.js";

// External room routes and unattended triggers stay disconnected in this fork.
const ROOMS_FEATURE_ENABLED = false;
import { createCodexMemorySummarizer } from "../bots/distill.js";
import { resolveBotDataDir } from "../bots/catalog.js";
import { renderShareShellHtml, renderShareUnavailableHtml, SHARE_PAGE_CSP } from "./share-page.js";
import {
  FILE_SHARE_PAGE_CSP,
  renderFileSharePageHtml,
  renderFileShareUnavailableHtml,
} from "./file-share-page.js";
import { createSessionStreamManager } from "./session-stream.js";
import { createSessionController } from "./sessions.js";
import { DEFAULT_DETAIL_PAGE_LIMIT } from "./sessions/io-cache.js";
import { createShellManager } from "./shell-manager.js";
import { createUiStaticAssets, UI_STATIC_ASSET_DEFS } from "./static-assets.js";
import { DEFAULT_BROWSER_ICE_SERVERS, WebRtcPeerManager } from "./webrtc/peer-session.js";
import { parseSessionFilterValues } from "./ui-db.js";

const UI_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(UI_DIR, "public");
const PUBLIC_DIST_DIR = path.join(UI_DIR, "public-dist");
const COOKIE_NAME = "lmcp_ui_sess";
const COOKIE_TTL_SECONDS = UI_SESSION_TTL_SECONDS;
const RENEWED_TOKEN_HEADER = "X-LocalMCP-Renewed-Token";
const TOKEN_EXPIRES_HEADER = "X-LocalMCP-Token-Expires-At";
const WS_SUBPROTOCOL_UI = "lmcp-ui-v1";
const WS_SUBPROTOCOL_BEARER_PREFIX = "lmcp-bearer.";
const WS_TICKET_TTL_MS = 60 * 1000;
const MAX_WS_TICKETS = 256;
const MEDIA_TICKET_TTL_MS = 2 * 60 * 60 * 1000;
const MEDIA_TICKET_PREFIX = "lmcp_mt_v1.";
const MAX_P2P_HTTP_BODY_BYTES = 8 * 1024 * 1024;
const P2P_HTTP_CHUNK_RAW_BYTES = 12 * 1024;
const P2P_HTTP_HIGH_WATER_BYTES = 24 * 1024;
const P2P_HTTP_LOW_WATER_BYTES = 12 * 1024;
const MAX_CONCURRENT_P2P_HTTP_PER_PEER = 6;
const P2P_HTTP_FORWARD_HEADERS = new Set([
  "content-type",
  "x-original-size",
  "x-original-type",
  "x-preview-format",
  "x-preview-size",
  "x-preview-width",
  "x-preview-height",
  "x-original-width",
  "x-original-height",
  "x-cache-status",
  "etag",
  "cache-control",
  "content-disposition",
]);
const UI_CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const UI_CORS_ALLOW_HEADERS =
  "Content-Type, Authorization, Accept, Range, If-Range, If-None-Match, X-LocalMCP-Client, X-LocalMCP-Device, X-Session-Id, X-Attachment-Name, X-Workspace-Cwd, X-Upload-Id, X-Chunk-Index, x-secret-key, X-Peer-Token, X-Idempotency-Key, Idempotency-Key";
const UI_CORS_EXPOSE_HEADERS =
  "ETag, Accept-Ranges, Content-Range, Content-Length, Content-Disposition, X-LocalMCP-Renewed-Token, X-LocalMCP-Token-Expires-At, X-LocalMCP-Peer-Device, X-LocalMCP-Apk-Sha256, X-Original-Size, X-Original-Type, X-Preview-Format, X-Preview-Size, X-Preview-Width, X-Preview-Height, X-Original-Width, X-Original-Height, X-Cache-Status";
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const VISUAL_PREVIEW_TEXT_EXTS = new Set([".md", ".markdown", ".mdx", ".csv", ".tsv", ".svg", ".html", ".htm"]);
const MAX_DIFF_CHARS = 160 * 1024;
const MAX_ENV_SECRET_VALUE_BYTES = 32 * 1024;
const MAX_ENV_SECRET_BATCH_ITEMS = 100;
const MAX_ENV_SECRET_NOTE_CHARS = 200;
const MAX_ENV_SECRET_BODY_BYTES = 256 * 1024;
const ENV_SECRET_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GZIP_MIN_BYTES = 2048;

function mergeVaryHeader(existingVary, token) {
  const raw = String(existingVary || "").trim();
  if (!raw) return token;
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase())) return raw;
  return `${raw}, ${token}`;
}

let sharedGb18030Decoder = null;
function getGb18030Decoder() {
  if (!sharedGb18030Decoder) {
    sharedGb18030Decoder = new TextDecoder("gb18030");
  }
  return sharedGb18030Decoder;
}

async function runWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, list.length));
  let cursor = 0;
  const workers = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(
      (async () => {
        while (cursor < list.length) {
          const idx = cursor;
          cursor += 1;
          await fn(list[idx], idx);
        }
      })()
    );
  }
  await Promise.all(workers);
}

export function sendJson(res, statusCode, payload, extraHeaders = {}, req = res?.req) {
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const acceptEnc = String(req?.headers?.["accept-encoding"] || "");
  const managedUiHeaders = res?._lmcpUiCorsManaged ? res._lmcpUiHeaders || {} : null;
  const headers = {
    ...(managedUiHeaders ? managedUiHeaders : corsHeaders()),
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  };
  if (managedUiHeaders?.Vary && extraHeaders?.Vary && managedUiHeaders.Vary !== extraHeaders.Vary) {
    headers.Vary = mergeVaryHeader(managedUiHeaders.Vary, extraHeaders.Vary);
  }
  const sendPlain = () => {
    if (res.writableEnded || res.destroyed) return;
    headers["Content-Length"] = String(jsonBuf.length);
    res.writeHead(statusCode, headers);
    res.end(jsonBuf);
  };
  if (req?.method !== "HEAD" && jsonBuf.length > GZIP_MIN_BYTES) {
    if (/\bbr\b/i.test(acceptEnc)) {
      zlib.brotliCompress(
        jsonBuf,
        { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 2 } },
        (err, br) => {
          if (res.writableEnded || res.destroyed) return;
          if (!err && br && br.length < jsonBuf.length) {
            const varyKey = Object.keys(headers).find((k) => k.toLowerCase() === "vary") || "Vary";
            headers[varyKey] = mergeVaryHeader(headers[varyKey], "Accept-Encoding");
            headers["Content-Encoding"] = "br";
            headers["Content-Length"] = String(br.length);
            res.writeHead(statusCode, headers);
            res.end(br);
            return;
          }
          sendPlain();
        }
      );
      return;
    }
    if (/\bgzip\b/i.test(acceptEnc)) {
      zlib.gzip(jsonBuf, { level: 4 }, (err, gz) => {
        if (res.writableEnded || res.destroyed) return;
        if (!err && gz && gz.length < jsonBuf.length) {
          const varyKey = Object.keys(headers).find((k) => k.toLowerCase() === "vary") || "Vary";
          headers[varyKey] = mergeVaryHeader(headers[varyKey], "Accept-Encoding");
          headers["Content-Encoding"] = "gzip";
          headers["Content-Length"] = String(gz.length);
          res.writeHead(statusCode, headers);
          res.end(gz);
          return;
        }
        sendPlain();
      });
      return;
    }
  }
  sendPlain();
}

function normalizeEtagValue(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.replace(/^W\//i, "").replace(/^"+|"+$/g, "");
}

function etagMatchesHeader(ifNoneMatchHeader, etag) {
  const target = normalizeEtagValue(etag);
  if (!target || !ifNoneMatchHeader) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === "*") return true;
  for (const part of raw.split(",")) {
    if (normalizeEtagValue(part) === target) return true;
  }
  return false;
}

function sendNotModified(res, etag, extraHeaders = {}) {
  const managedUiHeaders = res?._lmcpUiCorsManaged ? res._lmcpUiHeaders || {} : null;
  const headers = {
    ...(managedUiHeaders ? managedUiHeaders : corsHeaders()),
    ...extraHeaders,
    ETag: etag,
    "Cache-Control": "no-cache",
  };
  res.writeHead(304, headers);
  res.end();
}

function computeSessionsListEtag(listing, capabilities = null, serverName = "") {
  const sessions = Array.isArray(listing?.sessions) ? listing.sessions : [];
  const engines = Array.isArray(listing?.engines) ? listing.engines : [];
  let h = 2166136261;
  const mix = (str) => {
    const s = String(str || "");
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  };
  const sc = listing?.stats?.statusCounts;
  mix(
    `${listing?.totalMatching || 0}|${listing?.offset || 0}|${listing?.hasMore ? 1 : 0}|${listing?.stats?.totalCount || 0}|${sessions.length}|sc:${sc?.running || 0}:${sc?.waiting || 0}:${sc?.ready || 0}:${sc?.error || 0}`
  );
  if (serverName || capabilities) {
    mix(`|meta:${serverName || ""}:${capabilities?.agents ? 1 : 0}:${capabilities?.writes ? 1 : 0}:${capabilities?.shell ? 1 : 0}:${capabilities?.gui ? 1 : 0}`);
  }
  for (const s of sessions) {
    mix(
      `|${s.id}:${s.status}:${s.pendingQuestion ? 1 : 0}:${s.pendingPermission ? 1 : 0}:${Math.round(Number(s.mtimeMs) || 0)}:${s.queuedCount || 0}:${s.title || ""}:${s.preview || ""}`
    );
  }
  const projGroups = Array.isArray(listing?.stats?.projectGroups) ? listing.stats.projectGroups : [];
  for (const g of projGroups) {
    mix(`|g:${g.key}:${g.totalCount || 0}:${g.runningCount || 0}:${g.waitingCount || 0}`);
  }
  for (const e of engines) {
    mix(
      `|${e.engine}:${e.available ? 1 : 0}:${e.running ? 1 : 0}:${e.canLaunch ? 1 : 0}:${e.remoteLaunched ? 1 : 0}:${e.canStopDesktop ? 1 : 0}:${e.issue || ""}`
    );
  }
  return `"list-${(h >>> 0).toString(36)}-${sessions.length}"`;
}

function formatEnvSecretValue(value) {
  const raw = String(value ?? "");
  if (raw === "" || /[\s#"\\'\r\n$`]/.test(raw)) {
    const escaped = raw
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n");
    return `"${escaped}"`;
  }
  return raw;
}

function sanitizeEnvSecretNote(note) {
  return String(note ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[\t ]+/g, " ")
    .trim()
    .slice(0, MAX_ENV_SECRET_NOTE_CHARS);
}

function isEnvRhsEmpty(rawRhs) {
  const s = String(rawRhs ?? "").trim();
  if (!s) return true;
  if (s.startsWith("#")) return true;
  const quote = s[0];
  if (quote === '"' || quote === "'" || quote === "`") {
    let i = 1;
    let hasContent = false;
    while (i < s.length) {
      const ch = s[i];
      if (quote === '"' && ch === "\\" && i + 1 < s.length) {
        hasContent = true;
        i += 2;
        continue;
      }
      if (ch === quote) {
        const tail = s.slice(i + 1).trim();
        if (tail === "" || tail.startsWith("#")) {
          return !hasContent;
        }
      }
      hasContent = true;
      i += 1;
    }
    return false;
  }
  const stripped = s.replace(/\s+#.*$/, "").trim();
  return stripped.length === 0;
}

function extractDotEnvKeyEntries(existingText) {
  const raw = String(existingText ?? "");
  const map = new Map();
  if (!raw) return { keys: [], entries: [] };
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    map.set(m[1], isEnvRhsEmpty(m[2]));
  }
  const keys = Array.from(map.keys());
  const entries = Array.from(map.entries(), ([key, empty]) => ({ key, empty }));
  return { keys, entries };
}

function upsertDotEnvText(existingText, key, formattedValue, note = "") {
  const raw = String(existingText ?? "");
  const cleanNote = sanitizeEnvSecretNote(note);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  if (!raw) {
    const prefixNote = cleanNote ? `# ${cleanNote}\n` : "";
    return { content: `${prefixNote}${key}=${formattedValue}\n`, updated: false };
  }
  const lines = raw.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const nextLines = [];
  let updated = false;
  for (const line of lines) {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=.*)$/.exec(line);
    if (m && m[2] === key) {
      if (!updated) {
        const prefix = m[1].trimStart().startsWith("export") ? m[1] : "";
        if (cleanNote) {
          if (nextLines.length > 0 && /^\s*#/.test(nextLines[nextLines.length - 1])) {
            nextLines[nextLines.length - 1] = `# ${cleanNote}`;
          } else {
            nextLines.push(`# ${cleanNote}`);
          }
        }
        nextLines.push(`${prefix}${key}=${formattedValue}`);
        updated = true;
      }
      continue;
    }
    nextLines.push(line);
  }
  if (!updated) {
    if (cleanNote) {
      nextLines.push(`# ${cleanNote}`);
    }
    nextLines.push(`${key}=${formattedValue}`);
  }
  return {
    content: `${nextLines.join(eol)}${eol}`,
    updated,
  };
}

async function ensureGitignoreHasDotEnv(resolvedCwd) {
  const gitStat = await lstat(path.join(resolvedCwd, ".git")).catch(() => null);
  if (!gitStat) return false;

  const gitignorePath = path.join(resolvedCwd, ".gitignore");
  const giStat = await lstat(gitignorePath).catch(() => null);
  let existing = "";
  if (giStat) {
    if (giStat.isSymbolicLink()) {
      const realGi = await realpath(gitignorePath).catch(() => "");
      if (!realGi || !isPathInside(resolvedCwd, realGi)) {
        throw new Error("Symlink .gitignore target is outside workspace.");
      }
    }
    if (giStat.isDirectory()) return false;
    existing = await readFile(gitignorePath, "utf8");
  }

  let ignored = false;
  for (const rawLine of existing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^(?:\/)?\.env\*?$/.test(line) || /^\*\.env$/.test(line)) {
      ignored = true;
    } else if (/^!(?:\/)?\.env\*?$/.test(line)) {
      ignored = false;
    }
  }
  if (ignored) return false;

  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing ? existing.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  lines.push(".env");
  await writeFile(gitignorePath, `${lines.join(eol)}${eol}`, "utf8");
  return true;
}

function runGitReadOnly(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      }
    );
  });
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== "string" || !header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function clientIp(req) {
  const fwd = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || String(req.socket?.remoteAddress || "unknown");
}

function isSecureRequest(req, config, auth = null) {
  if (req?.socket?.encrypted) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (proto === "https") return true;
  if (proto === "http") return false;
  const cfVisitorRaw = String(req.headers["cf-visitor"] || "").trim();
  if (cfVisitorRaw) {
    try {
      const scheme = String(JSON.parse(cfVisitorRaw)?.scheme || "").trim().toLowerCase();
      if (scheme === "https") return true;
      if (scheme === "http") return false;
    } catch {}
  }
  if (auth && typeof auth.isDirectLoopback === "function" && auth.isDirectLoopback(req)) {
    return false;
  }
  const publicUrlRaw = String(config?.state?.publicMcpUrl || "").trim();
  if (publicUrlRaw.startsWith("https://")) {
    const hasProxyHeaders = Boolean(
      req.headers["cf-connecting-ip"] ||
        cfVisitorRaw ||
        req.headers["x-forwarded-for"] ||
        req.headers["x-forwarded-host"]
    );
    if (hasProxyHeaders) return true;
    try {
      const publicHost = new URL(publicUrlRaw).host.toLowerCase();
      const reqHost = String(req.headers.host || "").split(",")[0].trim().toLowerCase();
      if (publicHost && reqHost && reqHost === publicHost) return true;
    } catch {}
  }
  return false;
}

const SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-cache",
};

const MAX_WORKSPACE_DELETE_BATCH = 200;

function normalizePathForCompare(rawPath) {
  let clean = path.resolve(String(rawPath || ""));
  const root = path.parse(clean).root;
  while (clean.length > root.length && (clean.endsWith("/") || clean.endsWith("\\"))) {
    clean = clean.slice(0, -1);
  }
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

async function resolveNormalizedComparePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  try {
    return normalizePathForCompare(await realpath(resolved));
  } catch {
    const parent = path.dirname(resolved);
    try {
      const realParent = await realpath(parent);
      return normalizePathForCompare(path.join(realParent, path.basename(resolved)));
    } catch {
      return normalizePathForCompare(resolved);
    }
  }
}

function isSameOrSubPath(parentNorm, childNorm) {
  if (!parentNorm || !childNorm) return false;
  if (parentNorm === childNorm) return true;
  const rel = path.relative(parentNorm, childNorm);
  return Boolean(rel && rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function validateWorkspaceEntryRelName(rawName, kind) {
  if (typeof rawName !== "string") {
    return { ok: false, error: "Invalid name" };
  }
  let cleaned = rawName.trim().replace(/\\/g, "/");
  if (kind === "dir") {
    cleaned = cleaned.replace(/\/+$/, "");
  }
  if (!cleaned || cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned) || /[\x00-\x1f]/.test(cleaned)) {
    return { ok: false, error: "Invalid name or path" };
  }
  const segments = cleaned.split("/");
  if (segments.length === 0 || segments.length > 24) {
    return { ok: false, error: "Invalid path depth" };
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.length > 255) {
      return { ok: false, error: "Invalid path segment" };
    }
    if (seg === ".env" || seg.startsWith(".env.")) {
      return { ok: false, error: "Managing .env files here is not allowed" };
    }
    if (process.platform === "win32" && /[<>:"|?*]/.test(seg)) {
      return { ok: false, error: "Name contains characters not allowed on Windows" };
    }
  }
  return { ok: true, relPath: segments.join("/"), segments };
}

async function assertSafeWorkspaceDeleteTarget(targetPath, rootDir, config) {
  const rootNorm = await resolveNormalizedComparePath(rootDir);
  const targetNorm = normalizePathForCompare(targetPath);
  const parsedRoot = normalizePathForCompare(path.parse(targetNorm).root);
  if (targetNorm === parsedRoot) {
    throw new Error("Refusing to delete filesystem root.");
  }
  const homeNorm = await resolveNormalizedComparePath(os.homedir());
  if (targetNorm === homeNorm) {
    throw new Error("Refusing to delete user home directory.");
  }
  if (targetNorm === rootNorm) {
    throw new Error("Refusing to delete workspace root directory.");
  }
  if (!isSameOrSubPath(rootNorm, targetNorm)) {
    throw new Error("Target escapes workspace root.");
  }
  const roots = Array.isArray(config?.state?.allowedRoots) ? config.state.allowedRoots : [];
  for (const r of roots) {
    const allowedNorm = await resolveNormalizedComparePath(r);
    if (targetNorm === allowedNorm) {
      throw new Error("Refusing to delete authorized root directory.");
    }
  }
  const baseName = path.basename(targetPath);
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    throw new Error("Refusing to delete .env file via workspace explorer.");
  }
  return targetNorm;
}

function buildSessionListQuery(searchParams) {
  const engineFilters = parseSessionFilterValues(searchParams.getAll("engine"), { splitComma: true });
  const projectFilters = parseSessionFilterValues(searchParams.getAll("project"), { splitComma: false });
  return {
    engineFilter: engineFilters[0] || "all",
    engineFilters,
    runningOnly: searchParams.get("running") === "1",
    statusFilter: String(searchParams.get("status") || "").trim().toLowerCase(),
    projectFilter: projectFilters[0] || "all",
    projectFilters,
    q: searchParams.get("q") || "",
    view: searchParams.get("view") || "legacy",
    offset: Number(searchParams.get("offset") || 0) || 0,
    limit: Number(searchParams.get("limit") || 0) || 0,
    perProject: Number(searchParams.get("perProject") || 5) || 5,
    recentDays: Number(searchParams.get("recentDays") || 7) || 7,
    ungroupedLimit: Number(searchParams.get("ungroupedLimit") || 20) || 20,
    detailId: String(searchParams.get("detailId") || "").trim(),
  };
}

export function createUiRouter({
  config,
  auth,
  audit,
  agentHub,
  peerGateway = null,
  homeDir,
  dbPath,
  imgCacheDir,
  attachmentsDir,
  publicDir = PUBLIC_DIR,
  publicDistDir,
  uiDir = UI_DIR,
  peerStore: providedPeerStore = null,
  lanDiscovery: providedLanDiscovery = null,
  peersRouter: providedPeersRouter = null,
  getPeerPresence = null,
  pingPeer = null,
  webrtc = {},
  now = () => Date.now(),
  resolvePeerCredential = null,
  androidUpdateProxy: providedAndroidUpdateProxy = null,
  roomService: providedRoomService = null,
  enableLocalWorkrooms = process.env.LOCALMCP_WORKROOMS === "1",
  enableRoomScheduleTimer = true,
  shareStore: providedShareStore = null,
  fileShareStore: providedFileShareStore = null,
  sharesDir = "",
  botDataDir = "",
  botMemorySummarize = null,
  getExternalAuthority = null,
  externalBotSendMail = null,
  externalBotPost = undefined,
  replyTicketStore: providedReplyTicketStore = null,
  updateController = null,
  tailremoteManager: providedTailremoteManager = null,
}) {
  const replyTicketStore = providedReplyTicketStore || createReplyTicketStore({ now });
  const androidUpdateProxy = providedAndroidUpdateProxy || createAndroidUpdateProxy({ now });
  const tailremoteManager = providedTailremoteManager || createTailRemoteManager({
    dataDir: config?.state?.artifactDir
      ? path.join(config.state.artifactDir, "external", "tailremote")
      : "",
    renderQr: renderQrSvg,
  });
  const loginFailures = new Map();
  const wsTickets = new Map();
  const sendIdempotencyCache = new Map();
  const SEND_IDEMPOTENCY_WINDOW_MS = 15 * 60 * 1000;
  const SEND_IDEMPOTENCY_MAX_ENTRIES = 512;

  function extractRequestClientMsgId(body, req) {
    const headerVal = req?.headers?.["x-idempotency-key"] || req?.headers?.["idempotency-key"] || "";
    const raw = body?.clientMsgId || headerVal || "";
    return String(raw).trim().slice(0, 128);
  }

  function normalizeUiUpdatePayload(rawStatus, fallbackCanApply = typeof process.send === "function") {
    const base = rawStatus && typeof rawStatus === "object" ? rawStatus : {};
    const info = base.updateInfo && typeof base.updateInfo === "object" ? base.updateInfo : {};
    const canApply = typeof base.canApply === "boolean"
      ? base.canApply
      : typeof info.canApply === "boolean"
      ? info.canApply
      : Boolean(fallbackCanApply);
    const currentVersion = String(info.currentVersion || base.currentVersion || config.state.version || "").trim();
    const applying = Boolean(base.applying ?? info.applying);
    const applyingVersion = String(base.applyingVersion ?? info.applyingVersion ?? "").trim();
    const applyStage = String(base.applyStage ?? info.applyStage ?? "").trim();
    const normalizedInfo = {
      ...info,
      currentVersion,
      applying,
      applyingVersion,
      applyStage,
      canApply,
    };
    return {
      ...base,
      currentVersion,
      canApply,
      applying,
      applyingVersion,
      applyStage,
      updateInfo: normalizedInfo,
    };
  }

  async function resolveUiUpdateStatus({ live = false, req = null } = {}) {
    if (updateController && typeof updateController.getStatus === "function") {
      const custom = await updateController.getStatus({ config, agentHub, live, req });
      return normalizeUiUpdatePayload(custom, typeof updateController.applyUpdate === "function");
    }
    if (live && typeof process.send === "function") {
      try {
        const res = await invokeSelfUpdate("status", {
          config,
          agentHub,
          timeoutMs: 3000,
        });
        if (res && typeof res === "object" && res.updateInfo) {
          return normalizeUiUpdatePayload(res, true);
        }
      } catch {}
    }
    return normalizeUiUpdatePayload(getUnifiedUpdateStatus({ config, agentHub }), typeof process.send === "function");
  }

  function pruneSendIdempotencyCache(nowMs = now()) {
    for (const [k, entry] of sendIdempotencyCache.entries()) {
      if (!entry || (!entry.pending && entry.expiresAt <= nowMs)) {
        sendIdempotencyCache.delete(k);
      }
    }
    while (sendIdempotencyCache.size > SEND_IDEMPOTENCY_MAX_ENTRIES) {
      const oldestKey = sendIdempotencyCache.keys().next().value;
      if (!oldestKey) break;
      sendIdempotencyCache.delete(oldestKey);
    }
  }

  function readPersistedIdempotency(dedupKey, tsNow = now()) {
    if (!dedupKey || typeof sessionCtl.uiDb?.getIdempotencyRecord !== "function") return null;
    return sessionCtl.uiDb.getIdempotencyRecord(dedupKey, tsNow);
  }

  function persistIdempotency(dedupKey, { statusCode = 200, result = null, tsNow = now() } = {}) {
    if (!dedupKey || !result || typeof result !== "object") return;
    if (typeof sessionCtl.uiDb?.putIdempotencyRecord === "function") {
      sessionCtl.uiDb.putIdempotencyRecord(dedupKey, {
        statusCode,
        result,
        ttlMs: SEND_IDEMPOTENCY_WINDOW_MS,
        nowMs: tsNow,
      });
    }
  }
  const sseClients = new Map();
  const wsClients = new Map();
  const wsClientsById = new Map();
  const sseClientsById = new Map();
  const browserIceServers = Array.isArray(webrtc?.browserIceServers)
    ? webrtc.browserIceServers
    : webrtc?.enableStun === false
    ? []
    : DEFAULT_BROWSER_ICE_SERVERS;
  const webrtcMgr = new WebRtcPeerManager({
    maxPeersPerClient: webrtc?.maxPeersPerClient ?? 2,
    maxTotalPeers: webrtc?.maxTotalPeers ?? 32,
    stunServers: webrtc?.stunServers,
    enableIpv6: webrtc?.enableIpv6 ?? true,
    enableStun: webrtc?.enableStun ?? true,
    stunTimeoutMs: webrtc?.stunTimeoutMs ?? 2000,
    handshakeTimeoutMs: webrtc?.handshakeTimeoutMs ?? 15_000,
    idleTimeoutMs: webrtc?.idleTimeoutMs ?? 90_000,
  });
  let lastUiHttpActivityAt = 0;
  const UI_HTTP_ACTIVE_WINDOW_MS = 60_000;
  const hasActiveUiConsumers = () =>
    sseClients.size > 0 ||
    wsClients.size > 0 ||
    webrtcMgr.getActiveCount() > 0 ||
    (lastUiHttpActivityAt > 0 && now() - lastUiHttpActivityAt < UI_HTTP_ACTIVE_WINDOW_MS);
  const sessionCtl = createSessionController({
    config,
    agentHub,
    homeDir,
    dbPath,
    hasActiveConsumers: hasActiveUiConsumers,
  });
  agentHub?.setSessionSearcher?.((opts) => sessionCtl.searchSessions(opts));
  const sessionStream = createSessionStreamManager({ sessionCtl });
  const shellMgr = createShellManager({ config });
  let mediaPreviewModPromise = null;
  let imgCacheInstance = null;
  async function getMediaPreview() {
    if (!mediaPreviewModPromise) {
      mediaPreviewModPromise = import("./media-preview.js");
    }
    const mod = await mediaPreviewModPromise;
    if (!imgCacheInstance) {
      imgCacheInstance = mod.createImagePreviewCache({ homeDir, cacheDir: imgCacheDir });
    }
    return { ...mod, imgCache: imgCacheInstance };
  }
  const resolvedDistDir =
    publicDistDir !== undefined
      ? publicDistDir
      : path.resolve(publicDir) === path.resolve(PUBLIC_DIR)
      ? PUBLIC_DIST_DIR
      : "";
  const staticAssets = createUiStaticAssets({ publicDir, publicDistDir: resolvedDistDir, uiDir });
  const attachmentStore = createAttachmentStore({
    homeDir,
    attachmentsDir,
    getWorkspaceDirs: () => {
      const dirs = new Set();
      for (const r of Array.isArray(config.state?.allowedRoots) ? config.state.allowedRoots : []) {
        const clean = String(r || "").trim();
        if (clean) dirs.add(path.resolve(clean));
      }
      for (const w of sessionCtl.getKnownWorkspaces?.() || []) {
        const clean = String(w || "").trim();
        if (clean) dirs.add(path.resolve(clean));
      }
      if (ROOMS_FEATURE_ENABLED) {
        try {
          for (const rm of roomService?.listRooms?.() || []) {
            const clean = String(rm?.cwd || "").trim();
            if (clean) dirs.add(path.resolve(clean));
          }
        } catch {}
      }
      return Array.from(dirs);
    },
    isWorkspaceAllowed: (wsDir) => {
      const roots = Array.isArray(config.state?.allowedRoots) ? config.state.allowedRoots : [];
      if (roots.length === 0) return true;
      const target = path.resolve(String(wsDir || ""));
      return roots.some((r) => isPathInside(path.resolve(r), target));
    },
  });
  const shareStore = providedShareStore || createShareStore({ config, rootDir: sharesDir, now });
  const fileShareStore =
    providedFileShareStore ||
    createFileShareStore({
      config,
      storeDir: sharesDir ? path.join(sharesDir, "files") : "",
      now,
    });

  async function loadSessionForShare(sessionId) {
    const cleanId = String(sessionId || "").trim();
    if (!cleanId) return null;
    const store = await getBotStore();
    if (store.hasPendingMemoryPrivacy()) {
      const error = new Error("Public sharing is paused until the private Bot memory session is identified. Open Bot privacy recovery to retry.");
      error.code = "BOT_PRIVACY_PENDING";
      throw error;
    }
    const chain = sessionCtl.sessionChains?.getChainForSession?.(cleanId);
    const keys = [cleanId, ...(chain?.allSessionKeys || [])];
    if (keys.some((key) => store.isPrivateSession(key))) throw new Error("Bot sessions cannot be publicly shared.");
    const res = sessionCtl.getSessionDetail(cleanId, { limit: 2000, forceFullParse: true });
    const detail = res?.session || null;
    if (detail && /\[Bot (?:CONTEXT|SOUL|MEMORY|AGENTS)\]/.test(JSON.stringify(detail))) {
      throw new Error("Bot sessions cannot be publicly shared.");
    }
    return detail;
  }

  async function authorizeSharedSession(sessionId) {
    try { return Boolean(await loadSessionForShare(sessionId)); } catch { return false; }
  }

  async function resolveUploadWorkspaceDir({ sessionId = "", clientCwd = "" } = {}) {
    const cleanSessionId = String(sessionId || "").trim();
    const cleanClientCwd = String(clientCwd || "").trim();
    let session = null;
    let roomCwd = "";
    let isValidRoomUpload = false;
    if (ROOMS_FEATURE_ENABLED && cleanSessionId.startsWith("room:")) {
      const roomId = cleanSessionId.slice(5).trim();
      if (roomId) {
        try {
          const roomObj = roomService?.repo?.getRoom?.(roomId) || roomService?.getRoomDetail?.(roomId, { limit: 1 })?.room || null;
          if (roomObj) {
            isValidRoomUpload = true;
            roomCwd = String(roomObj.cwd || "").trim();
          }
        } catch {}
      }
    } else if (cleanSessionId) {
      try {
        session = sessionCtl.resolveSessionTarget?.(cleanSessionId)?.session || null;
      } catch {
        session = null;
      }
    }
    const candidate =
      (session?.cwd ? String(session.cwd).trim() : "") ||
      roomCwd ||
      cleanClientCwd ||
      (isValidRoomUpload ? String(config.state?.allowedRoots?.[0] || "").trim() : "");
    if (!candidate) return "";
    try {
      const resolved = await config.resolveAllowedPath(candidate, { mustExist: true, accessMode: "write" });
      const resolvedReal = await realpath(resolved).catch(() => path.resolve(resolved));
      const roots = Array.isArray(config.state?.allowedRoots) ? config.state.allowedRoots : [];
      if (roots.length > 0) {
        const realRoots = await Promise.all(roots.map((r) => realpath(r).catch(() => path.resolve(r))));
        if (!realRoots.some((r) => isPathInside(r, resolvedReal))) {
          return "";
        }
      }
      const st = await stat(resolvedReal).catch(() => null);
      if (!st || !st.isDirectory()) return "";
      return resolvedReal;
    } catch {
      return "";
    }
  }
  let lastSeenSecretKey = String(config.state.secretKey || "");

  function normalizeLiveClientId(rawId) {
    const clean = String(rawId || "").trim();
    return /^[A-Za-z0-9_-]{8,96}$/.test(clean) ? clean : randomUUID();
  }

  function detachP2pFromMeta(meta, { closePeer = false, reason = "downgraded", notifyWs = false } = {}) {
    if (!meta) return;
    const oldPeer = meta.p2pPeer;
    const wasP2p = meta.activeTransport === "p2p" || Boolean(oldPeer);
    meta.activeTransport = meta.kind;
    meta.p2pPeer = null;
    meta.p2pRouteKind = "";
    if (closePeer && oldPeer) {
      try {
        oldPeer.close(reason);
      } catch {}
    }
    if (notifyWs && wasP2p && meta.kind === "ws" && meta.transport && !meta.transport.closed) {
      try {
        meta.transport.sendJson({
          type: "p2p_downgraded",
          reason,
          peerId: oldPeer?.peerId || "",
          time: new Date().toISOString(),
        });
      } catch {}
    }
  }

  function cleanupLiveClient(meta) {
    if (!meta) return;
    sessionStream.unsubscribe(meta);
    detachP2pFromMeta(meta, { closePeer: true, reason: "client_closed", notifyWs: false });
    if (meta.id) {
      webrtcMgr.closeClientPeers(meta.id, "client_closed");
    }
    if (meta.kind === "ws") {
      wsClients.delete(meta.transport);
      if (meta.id && wsClientsById.get(meta.id) === meta) {
        wsClientsById.delete(meta.id);
      }
      maybeStopPulseTimer();
      return;
    }
    sseClients.delete(meta.transport);
    if (meta.id && sseClientsById.get(meta.id) === meta) {
      sseClientsById.delete(meta.id);
    }
    maybeStopPulseTimer();
  }

  function sendToLiveClient(meta, eventObj, prebuiltSsePayload = "", prebuiltJson = "") {
    if (!meta) return false;
    if (meta.activeTransport === "p2p" && meta.p2pPeer) {
      if (meta.p2pPeer.isOpen()) {
        const text = prebuiltJson || JSON.stringify(eventObj);
        if (meta.p2pPeer.sendText(text)) {
          return true;
        }
      }
      // 0ms seamless downgrade to relay transport without dropping the event.
      detachP2pFromMeta(meta, { closePeer: true, reason: "p2p_send_failed", notifyWs: true });
    }
    if (meta.kind === "ws") {
      const ws = meta.transport;
      if (!ws || ws.closed) {
        cleanupLiveClient(meta);
        return false;
      }
      const ok = prebuiltJson ? ws.sendText(prebuiltJson) : ws.sendJson(eventObj);
      if (!ok) {
        cleanupLiveClient(meta);
        return false;
      }
      return true;
    }
    const res = meta.transport;
    if (!res || res.writableEnded || res.destroyed) {
      cleanupLiveClient(meta);
      return false;
    }
    try {
      const payload = prebuiltSsePayload || `data: ${prebuiltJson || JSON.stringify(eventObj)}\n\n`;
      res.write(payload);
      return true;
    } catch {
      cleanupLiveClient(meta);
      return false;
    }
  }

  function createLiveClientMeta({ kind, transport, clientId, sessionId = "", terminalId = "", workspaceCwd = "", isOwner = true }) {
    const meta = {
      id: clientId,
      kind,
      activeTransport: kind,
      transport,
      p2pPeer: null,
      p2pRouteKind: "",
      secretKey: String(config.state.secretKey || ""),
      connectionMode: config.state.connectionMode,
      isOwner: Boolean(isOwner),
      sessionId: String(sessionId || "").trim(),
      terminalId: String(terminalId || "").trim(),
      workspaceCwd: String(workspaceCwd || "").trim(),
      sendEvent(eventObj) {
        return sendToLiveClient(meta, eventObj);
      },
    };
    return meta;
  }

  function applyClientSubscription(meta, rawParams = {}) {
    if (!meta || !rawParams || typeof rawParams !== "object") {
      return { sessionId: "", terminalId: "", workspaceCwd: "" };
    }
    const prevSessionId = meta.sessionId;
    const hasSession = "sessionId" in rawParams;
    const hasTerminal = "terminalId" in rawParams;
    const hasWorkspace = "workspaceCwd" in rawParams;
    const sinceVersion = String(rawParams.sinceVersion ?? rawParams.version ?? "").trim();

    if (hasSession) {
      meta.sessionId = String(rawParams.sessionId || "").trim();
    }
    if (hasTerminal) {
      meta.terminalId = String(rawParams.terminalId || "").trim();
    }
    if (hasWorkspace) {
      meta.workspaceCwd = String(rawParams.workspaceCwd || "").trim();
    }

    if (hasSession && (meta.sessionId !== prevSessionId || rawParams.forceCatchup)) {
      if (meta.sessionId) {
        sessionStream.subscribe(meta, meta.sessionId, { sinceVersion });
      } else {
        sessionStream.unsubscribe(meta);
      }
    }

    if (hasTerminal && meta.terminalId && rawParams.sinceShellSeq !== undefined) {
      try {
        const shellData = shellMgr.readOutput(meta.terminalId, Number(rawParams.sinceShellSeq || 0));
        if (shellData && ((Array.isArray(shellData.chunks) && shellData.chunks.length > 0) || shellData.truncated)) {
          sendToLiveClient(meta, {
            type: "shell_output",
            shellId: meta.terminalId,
            seq: Number(shellData.latestSeq || 0),
            status: shellData.shell?.status || "running",
            chunks: shellData.chunks,
            shell: shellData.shell,
            truncated: Boolean(shellData.truncated),
          });
        }
      } catch {}
    }

    return {
      sessionId: meta.sessionId,
      terminalId: meta.terminalId,
      workspaceCwd: meta.workspaceCwd,
    };
  }

  function syncSecretRotationState() {
    const activeSecret = String(config.state.secretKey || "");
    if (activeSecret !== lastSeenSecretKey) {
      lastSeenSecretKey = activeSecret;
      loginFailures.clear();
      wsTickets.clear();
      revokeStaleLiveClients();
    }
  }

  function revokeStaleLiveClients() {
    if (sseClients.size === 0 && wsClients.size === 0 && webrtcMgr.getActiveCount() === 0) return;
    if (config.state.connectionMode === "local") return;
    const activeSecret = String(config.state.secretKey || "");
    const revokedPayload = { type: "auth_revoked", time: new Date().toISOString() };
    const revokedJson = JSON.stringify(revokedPayload);
    const revokedSse = `data: ${revokedJson}\n\n`;
    for (const [clientRes, meta] of Array.from(sseClients.entries())) {
      if (meta.secretKey !== activeSecret) {
        cleanupLiveClient(meta);
        try {
          clientRes.write(revokedSse);
        } catch {}
        try {
          clientRes.end();
        } catch {}
      }
    }
    for (const [ws, meta] of Array.from(wsClients.entries())) {
      if (meta.secretKey !== activeSecret) {
        if (meta.p2pPeer?.isOpen()) {
          try {
            meta.p2pPeer.sendText(revokedJson);
          } catch {}
        }
        cleanupLiveClient(meta);
        try {
          ws.sendText(revokedJson);
        } catch {}
        try {
          ws.close(1008, "auth_revoked");
        } catch {}
      }
    }
    for (const peer of Array.from(webrtcMgr.peers.values())) {
      if (peer._secretKey && peer._secretKey !== activeSecret) {
        try {
          if (peer.isOpen()) peer.sendText(revokedJson);
        } catch {}
        peer.close("auth_revoked");
      }
    }
  }

  config?.onSecretRotated?.(() => {
    lastSeenSecretKey = String(config.state.secretKey || "");
    loginFailures.clear();
    wsTickets.clear();
    revokeStaleLiveClients();
  });

  function requestCopy(req) {
    const acceptLang = String(req.headers["accept-language"] || "").split(",")[0].trim();
    return getUiCopy(config.state.uiLanguage || "auto", acceptLang);
  }

  function currentNowMs() {
    const val = Number(typeof now === "function" ? now() : Date.now());
    return Number.isFinite(val) ? val : Date.now();
  }

  function extractBearerHeaderToken(req) {
    if (typeof auth?.extractBearerToken === "function") {
      return auth.extractBearerToken(req);
    }
    const header = req?.headers?.authorization;
    if (typeof header !== "string") return "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : "";
  }

  function isMobileClientHeader(req) {
    const client = String(req?.headers?.["x-localmcp-client"] || "").trim().toLowerCase();
    return client === "mobile-app" || client.startsWith("mobile");
  }

  function isTrustedMobileOriginHeader(req) {
    return isTrustedMobileOrigin(req?.headers?.origin);
  }

  function signUiSession({ nowMs = currentNowMs(), peerToken = "", peerDeviceId = "", permission = "" } = {}) {
    return signUiSessionToken({
      secretKey: config.state.secretKey,
      peerToken,
      peerDeviceId,
      permission,
      nowMs,
      ttlMs: UI_SESSION_TTL_MS,
    });
  }

  function verifyUiToken(rawToken, nowMs = currentNowMs()) {
    return verifyUiSessionToken(rawToken, {
      secretKey: config.state.secretKey,
      resolvePeerCredential: (pid) => resolveEffectivePeerCredential(pid),
      nowMs,
      ttlMs: UI_SESSION_TTL_MS,
      renewIntervalMs: UI_SESSION_RENEW_INTERVAL_MS,
    });
  }

  function extractWsSubprotocolAuth(req) {
    const raw = String(req?.headers?.["sec-websocket-protocol"] || "").trim();
    if (!raw) return { token: "", selectedSubprotocol: "" };
    const tokens = raw.split(",").map((part) => part.trim()).filter(Boolean);
    let bearerToken = "";
    let hasUiProto = false;
    for (const item of tokens) {
      if (item === WS_SUBPROTOCOL_UI) {
        hasUiProto = true;
      } else if (!bearerToken && item.startsWith(WS_SUBPROTOCOL_BEARER_PREFIX)) {
        bearerToken = item.slice(WS_SUBPROTOCOL_BEARER_PREFIX.length).trim();
      } else if (!bearerToken && item.startsWith("lmcp-auth.")) {
        bearerToken = item.slice("lmcp-auth.".length).trim();
      }
    }
    return {
      token: bearerToken,
      selectedSubprotocol: hasUiProto ? WS_SUBPROTOCOL_UI : "",
    };
  }

  function pruneWsTickets(nowMs = currentNowMs()) {
    for (const [k, entry] of wsTickets.entries()) {
      if (!entry || entry.expiresAt <= nowMs) {
        wsTickets.delete(k);
      }
    }
    while (wsTickets.size >= MAX_WS_TICKETS) {
      const oldest = wsTickets.keys().next().value;
      if (!oldest) break;
      wsTickets.delete(oldest);
    }
  }

  function issueWsTicket(authState, nowMs = currentNowMs()) {
    pruneWsTickets(nowMs);
    const ticket = `lmcp_wst_${randomBytes(24).toString("base64url")}`;
    const expiresAt = nowMs + WS_TICKET_TTL_MS;
    wsTickets.set(ticket, {
      secretKey: String(config.state.secretKey || ""),
      session: authState?.session || null,
      token: authState?.token || "",
      expiresAt,
    });
    return { ticket, expiresAt };
  }

  function consumeWsTicket(rawTicket, nowMs = currentNowMs()) {
    const clean = String(rawTicket || "").trim();
    if (!clean) return null;
    pruneWsTickets(nowMs);
    const entry = wsTickets.get(clean);
    if (!entry) return null;
    wsTickets.delete(clean);
    if (entry.expiresAt <= nowMs) return null;
    if (entry.secretKey && entry.secretKey !== String(config.state.secretKey || "")) return null;
    if (entry.token) {
      const rechecked = verifyUiToken(entry.token, nowMs);
      if (!rechecked) return null;
      return { session: rechecked, token: entry.token };
    }
    return { session: entry.session || null, token: "" };
  }

  function resolveMediaTicketTarget(rawUrl) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || "").trim(), "http://127.0.0.1");
    } catch {
      return null;
    }
    const p = parsed.pathname;
    const isMediaPath =
      p === "/api/ui/workspace/file-raw" ||
      p === "/api/ui/workspace/download" ||
      p === "/api/ui/attachments/file" ||
      /^\/api\/peers\/[^/]+\/ui\/(?:workspace\/file-raw|workspace\/download|attachments\/file)$/.test(p);
    if (!isMediaPath) return null;
    const isAttachment = p.endsWith("/attachments/file");
    const targetKey = isAttachment
      ? String(parsed.searchParams.get("id") || "").trim()
      : String(parsed.searchParams.get("path") || "").trim();
    if (!targetKey) return null;
    const deviceKey = String(parsed.searchParams.get("device") || "").trim();
    const isCrossDevice = p.startsWith("/api/peers/") || Boolean(deviceKey);
    return { pathname: p, targetKey, deviceKey, isCrossDevice, parsed };
  }

  function isMediaTicketRoute(pathname) {
    const p = String(pathname || "");
    return (
      p === "/api/ui/workspace/file-raw" ||
      p === "/api/ui/workspace/download" ||
      p === "/api/ui/attachments/file" ||
      /^\/api\/peers\/[^/]+\/ui\/(?:workspace\/file-raw|workspace\/download|attachments\/file)$/.test(p)
    );
  }

  function computeMediaTicketSig(payloadB64) {
    const secret = String(config.state.secretKey || "");
    if (!secret) return "";
    return createHmac("sha256", `lmcp-media-ticket-v1:${secret}`)
      .update(payloadB64)
      .digest("base64url");
  }

  function issueMediaTicket(rawUrl, authState, nowMs = currentNowMs(), { isOwner = true, peerAuth = null } = {}) {
    const target = resolveMediaTicketTarget(rawUrl);
    if (!target) return null;
    if (!isOwner && target.isCrossDevice) return null;
    if (!String(config.state.secretKey || "")) return null;
    const expiresAt = nowMs + MEDIA_TICKET_TTL_MS;
    const payload = {
      v: 1,
      exp: expiresAt,
      p: target.pathname,
      k: target.targetKey,
      d: target.deviceKey,
    };
    const isPeerCaller = !isOwner || authState?.session?.kind === "peer";
    if (isPeerCaller) {
      const peerId = String(
        authState?.session?.peerDeviceId || peerAuth?.peerDeviceId || peerAuth?.deviceId || ""
      ).trim();
      if (!peerId) return null;
      const peerRec = peerAuth?.localRecord || peerAuth?.peer || peerStore?.getPeer?.(peerId);
      if (peerRec?.contactType === "contact") return null;
      payload.peer = peerId;
      payload.perm = String(authState?.session?.permission || peerAuth?.permission || "readonly");
    }
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = computeMediaTicketSig(payloadB64);
    if (!sig) return null;
    return {
      ticket: `${MEDIA_TICKET_PREFIX}${payloadB64}.${sig}`,
      expiresAt,
      pathname: target.pathname,
      targetKey: target.targetKey,
    };
  }

  function verifyMediaTicket(rawTicket, url, nowMs = currentNowMs()) {
    const clean = String(rawTicket || "").trim();
    if (!clean.startsWith(MEDIA_TICKET_PREFIX)) return null;
    const rest = clean.slice(MEDIA_TICKET_PREFIX.length);
    const dot = rest.indexOf(".");
    if (dot <= 0) return null;
    const payloadB64 = rest.slice(0, dot);
    const sig = rest.slice(dot + 1);
    if (!payloadB64 || !sig) return null;
    const expectedSig = computeMediaTicketSig(payloadB64);
    if (!expectedSig || expectedSig.length !== sig.length) return null;
    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expectedSig, "utf8");
    if (!timingSafeEqual(sigBuf, expBuf)) return null;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (!payload || payload.v !== 1) return null;
    const exp = Number(payload.exp || 0);
    if (!Number.isFinite(exp) || exp <= nowMs) return null;
    const reqPath = String(url?.pathname || "");
    const reqIsAttachment = reqPath.endsWith("/attachments/file");
    const reqTargetKey = reqIsAttachment
      ? String(url?.searchParams?.get("id") || "").trim()
      : String(url?.searchParams?.get("path") || "").trim();
    const reqDeviceKey = String(url?.searchParams?.get("device") || "").trim();
    const expectedDeviceKey = String(payload.d || "").trim();
    if (!reqTargetKey || payload.p !== reqPath || payload.k !== reqTargetKey || expectedDeviceKey !== reqDeviceKey) {
      return null;
    }
    if (payload.peer) {
      const peerId = String(payload.peer).trim();
      const cred = resolveEffectivePeerCredential(peerId);
      if (!cred) return null;
      const peerRec = peerStore?.getPeer?.(peerId);
      if (peerRec?.contactType === "contact") return null;
      if (reqPath.startsWith("/api/peers/") || Boolean(reqDeviceKey)) return null;
      return {
        session: {
          kind: "peer",
          peerDeviceId: peerId,
          permission: String(payload.perm || cred.permission || "readonly"),
          peerToken: cred.peerToken || "",
          needsRenewal: false,
        },
        expiresAt: exp,
      };
    }
    return {
      session: { kind: "owner", needsRenewal: false },
      expiresAt: exp,
    };
  }

  function buildSessionCookie(req, token) {
    const secureAttr = isSecureRequest(req, config, auth) ? "; Secure" : "";
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${COOKIE_TTL_SECONDS}; SameSite=Lax${secureAttr}`;
  }

  function buildClearSessionCookie(req) {
    const secureAttr = isSecureRequest(req, config, auth) ? "; Secure" : "";
    return `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secureAttr}`;
  }

  function resolveUiAuth(req, url, { allowWsSubprotocol = false, allowWsTicket = false, allowMediaTicket = false } = {}) {
    const nowMs = currentNowMs();
    const wsSub = allowWsSubprotocol ? extractWsSubprotocolAuth(req) : { token: "", selectedSubprotocol: "" };
    const bearer = extractBearerHeaderToken(req);
    if (bearer) {
      const verifiedBearer = verifyUiToken(bearer, nowMs);
      if (verifiedBearer) {
        return {
          authenticated: true,
          via: "bearer",
          session: verifiedBearer,
          token: bearer,
          isBearerLike: true,
          selectedSubprotocol: wsSub.selectedSubprotocol,
        };
      }
    }

    if (allowWsSubprotocol && wsSub.token) {
      const verifiedWsSub = verifyUiToken(wsSub.token, nowMs);
      if (verifiedWsSub) {
        return {
          authenticated: true,
          via: "ws-subprotocol",
          session: verifiedWsSub,
          token: wsSub.token,
          isBearerLike: true,
          selectedSubprotocol: wsSub.selectedSubprotocol,
        };
      }
    }

    if (allowWsTicket) {
      const rawTicket = String(url?.searchParams?.get("ticket") || "").trim();
      if (rawTicket) {
        const consumed = consumeWsTicket(rawTicket, nowMs);
        if (consumed) {
          return {
            authenticated: true,
            via: "ws-ticket",
            session: consumed.session,
            token: consumed.token,
            isBearerLike: true,
            selectedSubprotocol: wsSub.selectedSubprotocol,
          };
        }
      }
    }

    if (allowMediaTicket && (req?.method === "GET" || req?.method === "HEAD")) {
      const rawMediaTicket = String(url?.searchParams?.get("mt") || "").trim();
      if (rawMediaTicket) {
        const verifiedMedia = verifyMediaTicket(rawMediaTicket, url, nowMs);
        if (verifiedMedia) {
          return {
            authenticated: true,
            via: "media-ticket",
            session: verifiedMedia.session,
            token: "",
            isBearerLike: true,
            selectedSubprotocol: "",
          };
        }
      }
    }

    const cookies = parseCookies(req?.headers?.cookie);
    const cookieToken = cookies[COOKIE_NAME];
    if (cookieToken) {
      const verifiedCookie = verifyUiToken(cookieToken, nowMs);
      if (verifiedCookie) {
        return {
          authenticated: true,
          via: "cookie",
          session: verifiedCookie,
          token: cookieToken,
          isBearerLike: false,
          selectedSubprotocol: "",
        };
      }
    }

    if (auth.hasValidSecretKey(req, url)) {
      return {
        authenticated: true,
        via: "secret-key",
        session: null,
        token: "",
        isBearerLike: Boolean(bearer),
        selectedSubprotocol: "",
      };
    }

    if (config.state.connectionMode === "local" && auth.isDirectLoopback(req)) {
      return {
        authenticated: true,
        via: "local",
        session: null,
        token: "",
        isBearerLike: false,
        selectedSubprotocol: "",
      };
    }

    return {
      authenticated: false,
      via: "none",
      session: null,
      token: "",
      isBearerLike: false,
      selectedSubprotocol: "",
    };
  }

  function buildSlidingRenewal(req, authState, { forceSecretKeyCookie = false, includeBearerHeader = false } = {}) {
    if (!authState?.authenticated) {
      return { headers: {}, renewed: null };
    }
    const nowMs = currentNowMs();
    const session = authState.session;

    if (session) {
      if (!session.needsRenewal) {
        return { headers: {}, renewed: null };
      }
      const next = signUiSession({
        nowMs,
        peerToken: session.kind === "peer" ? session.peerToken : "",
        peerDeviceId: session.kind === "peer" ? session.peerDeviceId : "",
        permission: session.kind === "peer" ? session.permission : "",
      });
      if (!next) {
        return { headers: {}, renewed: null };
      }
      const headers = {};
      if (authState.via === "cookie") {
        headers["Set-Cookie"] = buildSessionCookie(req, next.token);
      }
      if (
        authState.isBearerLike ||
        includeBearerHeader ||
        isMobileClientHeader(req) ||
        isTrustedMobileOriginHeader(req)
      ) {
        headers[RENEWED_TOKEN_HEADER] = next.token;
        headers[TOKEN_EXPIRES_HEADER] = String(next.expiresAt);
      }
      return { headers, renewed: next };
    }

    if (forceSecretKeyCookie && authState.via === "secret-key" && config.state.secretKey) {
      const next = signUiSession({ nowMs });
      if (!next) return { headers: {}, renewed: null };
      const headers = { "Set-Cookie": buildSessionCookie(req, next.token) };
      if (includeBearerHeader || isMobileClientHeader(req) || isTrustedMobileOriginHeader(req)) {
        headers[RENEWED_TOKEN_HEADER] = next.token;
        headers[TOKEN_EXPIRES_HEADER] = String(next.expiresAt);
      }
      return { headers, renewed: next };
    }

    return { headers: {}, renewed: null };
  }

  function isOwnerUiAuthenticated(req, url) {
    const authState = resolveUiAuth(req, url);
    return Boolean(authState.authenticated && authState.session?.kind !== "peer");
  }

  function resolveUiPeerAuth(req, url) {
    const direct = auth.authenticatePeer?.(req, url) || null;
    if (direct) return direct;
    const authState = resolveUiAuth(req, url);
    if (authState.authenticated && authState.session?.kind === "peer") {
      return {
        deviceId: authState.session.peerDeviceId,
        alias: authState.session.peerAlias,
        permission: authState.session.permission,
      };
    }
    return null;
  }

  function isUiAuthenticated(req, url) {
    if (isOwnerUiAuthenticated(req, url)) return true;
    return Boolean(resolveUiPeerAuth(req, url));
  }

  function isAllowedOriginUrl(rawUrl, req) {
    const str = String(rawUrl || "").trim();
    if (!str || str.toLowerCase() === "null") return false;
    try {
      const parsed = new URL(str);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const originHost = parsed.host.toLowerCase();
      const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
      const reqHost = String(req.headers.host || "").trim().toLowerCase();
      const fwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
      if (config.state.publicMcpUrl) {
        try {
          if (new URL(config.state.publicMcpUrl).origin.toLowerCase() === parsed.origin.toLowerCase()) {
            return true;
          }
        } catch {}
      }
      if (originHost && fwdHost && originHost === fwdHost) {
        if (fwdProto === "https" && parsed.protocol !== "https:") return false;
        return true;
      }
      if (originHost && reqHost && originHost === reqHost) {
        if (!fwdHost && fwdProto === "https" && parsed.protocol !== "https:") return false;
        return true;
      }
    } catch {}
    return false;
  }

  function checkSameOriginRequest(req) {
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin") {
      return false;
    }
    if (req.headers.origin !== undefined) {
      return isAllowedOriginUrl(req.headers.origin, req);
    }
    if (req.headers.referer !== undefined && String(req.headers.referer || "").trim()) {
      return isAllowedOriginUrl(req.headers.referer, req);
    }
    return true;
  }

  function isAllowedCrossOriginUiRequest(req, authState = null, { isLogin = false, isLogout = false } = {}) {
    if (authState?.authenticated && authState.isBearerLike) {
      return true;
    }
    if (isTrustedMobileOriginHeader(req)) {
      if (isLogin || isLogout) return true;
      // Allow trusted Android WebViewAssetLoader origin unless attempting cookie-only state mutation.
      if (!authState || authState.via !== "cookie") return true;
    }
    return false;
  }

  function checkUiOriginForRequest(req, authState = null, { isLogin = false, isLogout = false } = {}) {
    if (isAllowedCrossOriginUiRequest(req, authState, { isLogin, isLogout })) {
      return true;
    }
    return checkSameOriginRequest(req);
  }

  function checkSameOriginMutation(req, authState = null, { isLogin = false, isLogout = false } = {}) {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
    return checkUiOriginForRequest(req, authState, { isLogin, isLogout });
  }

  function buildUiCorsHeaders(req, { allowOrigin = false, isPreflight = false } = {}) {
    const rawOrigin = String(req?.headers?.origin || "").trim();
    if (!allowOrigin || !rawOrigin || rawOrigin.toLowerCase() === "null") {
      return {};
    }
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return {};
    } catch {
      return {};
    }
    const headers = {
      "Access-Control-Allow-Origin": rawOrigin,
      "Access-Control-Allow-Methods": UI_CORS_ALLOW_METHODS,
      "Access-Control-Allow-Headers": UI_CORS_ALLOW_HEADERS,
      "Access-Control-Expose-Headers": UI_CORS_EXPOSE_HEADERS,
      Vary: isPreflight
        ? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
        : "Origin",
    };
    if (isPreflight) {
      headers["Access-Control-Max-Age"] = "86400";
      if (String(req?.headers?.["access-control-request-private-network"] || "").trim().toLowerCase() === "true") {
        headers["Access-Control-Allow-Private-Network"] = "true";
      }
    }
    return headers;
  }

  function shouldAllowUiCorsOrigin(req, authState = null) {
    const rawOrigin = String(req?.headers?.origin || "").trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === "null") return false;
    if (isTrustedMobileOrigin(rawOrigin)) return true;
    if (isAllowedOriginUrl(rawOrigin, req)) return true;
    if (authState?.authenticated && authState.isBearerLike) return true;
    return false;
  }

  function shouldIncludeSessionTokenInJson(req, authState = null) {
    if (authState?.isBearerLike) return true;
    if (isMobileClientHeader(req) || isTrustedMobileOriginHeader(req)) return true;
    return checkSameOriginRequest(req);
  }

  async function executeLiveRpc(method, rawParams = {}) {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    if (method === "ping") {
      return { status: 200, ok: true, data: { ok: true, t: Date.now() } };
    }
    if (method === "shell_list") {
      return { status: 200, ok: true, data: { ok: true, shells: shellMgr.listShells() } };
    }
    if (method === "shell_output") {
      try {
        const id = String(params.id || "").trim();
        const since = Number(params.since || 0);
        const data = shellMgr.readOutput(id, since);
        return { status: 200, ok: true, data: { ok: true, ...data } };
      } catch (err) {
        return { status: 404, ok: false, data: { ok: false, error: err.message || "Shell not found" } };
      }
    }
    if (method === "shell_input") {
      try {
        const shell = shellMgr.sendInput(params.id, params.data, {
          echo: params.echo !== false,
          signal: params.signal ? String(params.signal) : "",
        });
        return { status: 200, ok: true, data: { ok: true, shell } };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to send input" } };
      }
    }
    if (method === "shell_complete") {
      try {
        const result = await shellMgr.completeInput(params.id, params.line, params.cursor);
        return { status: 200, ok: true, data: result };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to complete shell input" } };
      }
    }
    if (method === "shell_interrupt") {
      try {
        const shell = shellMgr.interruptShell(params.id);
        return { status: 200, ok: true, data: { ok: true, shell } };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to interrupt shell" } };
      }
    }
    if (method === "shell_clear") {
      try {
        const shell = shellMgr.clearBuffer(params.id);
        return { status: 200, ok: true, data: { ok: true, shell } };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to clear shell" } };
      }
    }
    if (method === "sessions_list") {
      const qs = new URLSearchParams();
      if (typeof params.query === "string") {
        const parsedQs = new URLSearchParams(params.query.replace(/^\?/, ""));
        for (const [k, v] of parsedQs.entries()) qs.append(k, v);
      } else {
        for (const [k, v] of Object.entries(params)) {
          if (v === undefined || v === null || v === "") continue;
          if (Array.isArray(v)) {
            for (const item of v) qs.append(k, String(item));
          } else {
            qs.set(k, String(v));
          }
        }
      }
      const listing = sessionCtl.listSessions(buildSessionListQuery(qs));
      return { status: 200, ok: true, data: { ok: true, ...listing } };
    }
    if (method === "session_detail") {
      const detailId = String(params.detail || params.id || "").trim();
      if (!detailId) {
        return { status: 400, ok: false, data: { ok: false, error: "Missing detail id" } };
      }
      const stepId = String(params.step || "").trim();
      if (stepId) {
        const stepDetail = sessionCtl.getSessionStepDetail(detailId, stepId);
        if (!stepDetail) {
          return { status: 404, ok: false, data: { ok: false, error: "Step detail not found" } };
        }
        return { status: 200, ok: true, data: { ok: true, ...stepDetail } };
      }
      const before = Number(params.before || 0) || 0;
      const rawLimit = Number(params.limit || 0);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : DEFAULT_DETAIL_PAGE_LIMIT;
      const version = String(params.version || "");
      const includeStepDetails = params.includeStepDetails === true || params.includeStepDetails === "1";
      const detail = sessionCtl.getSessionDetail(detailId, { before, limit, version, includeStepDetails });
      return { status: 200, ok: true, data: { ok: true, ...detail } };
    }
    return { status: 404, ok: false, data: { ok: false, error: "Unsupported RPC method" } };
  }

  function handleLiveProtocolMessage(meta, msg, { via = "ws", peer = null } = {}) {
    if (!msg || typeof msg !== "object") return;
    syncSecretRotationState();
    const activeSecret = String(config.state.secretKey || "");
    if (config.state.connectionMode !== "local") {
      const boundSecret = meta ? meta.secretKey : peer?._secretKey || "";
      if (boundSecret && boundSecret !== activeSecret) {
        if (peer) peer.close("auth_revoked");
        if (meta) cleanupLiveClient(meta);
        return;
      }
    }

    const reply = (payload) => {
      if (via === "p2p" && peer) {
        return peer.sendJson(payload);
      }
      if (meta?.kind === "ws" && meta.transport && !meta.transport.closed) {
        return meta.transport.sendJson(payload);
      }
      return false;
    };

    if (msg.type === "ping") {
      if (via === "p2p" && peer && meta && peer.isOpen()) {
        if (meta.p2pPeer && meta.p2pPeer !== peer) {
          try {
            meta.p2pPeer.close("superseded");
          } catch {}
        }
        meta.p2pPeer = peer;
        meta.p2pRouteKind = peer.routeKind || "p2p";
        meta.activeTransport = "p2p";
      }
      reply({
        type: "pong",
        ts: msg.ts ?? null,
        serverTime: Date.now(),
        transport: via,
        ...(via === "p2p" && peer ? { routeKind: peer.routeKind, pair: peer.getPairSummary() } : {}),
      });
      return;
    }

    if (msg.type === "subscribe" && meta) {
      const nextSub = applyClientSubscription(meta, msg);
      reply({
        type: "subscribed",
        ...nextSub,
        transport: meta.activeTransport || via,
        time: new Date().toISOString(),
      });
      return;
    }

    if (msg.type === "unsubscribe" && meta) {
      const nextSub = applyClientSubscription(meta, { sessionId: "", terminalId: "", workspaceCwd: "" });
      reply({
        type: "subscribed",
        ...nextSub,
        transport: meta.activeTransport || via,
        time: new Date().toISOString(),
      });
      return;
    }

    if (msg.type === "p2p_http_req" && via === "p2p" && peer) {
      void handleP2pHttpRequest(peer, msg);
      return;
    }

    if (msg.type === "rpc") {
      const reqId = msg.reqId ?? null;
      const method = String(msg.method || "").trim();
      void executeLiveRpc(method, msg.params).then((rpcRes) => {
        reply({
          type: "rpc_res",
          reqId,
          status: rpcRes.status,
          ok: rpcRes.ok,
          data: rpcRes.data,
        });
      });
    }
  }

  function parseAllowedP2pHttpPath(rawPath) {
    const str = String(rawPath || "").trim();
    if (!str || !str.startsWith("/") || str.startsWith("//") || /[\r\n]/.test(str)) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(str, "http://127.0.0.1");
    } catch {
      return null;
    }
    if (parsed.origin !== "http://127.0.0.1") return null;
    const p = parsed.pathname;
    if (
      p === "/api/ui/workspace/file" ||
      p === "/api/ui/workspace/file-raw" ||
      p === "/api/ui/attachments/file" ||
      p.startsWith("/api/ui/media/") ||
      /^\/api\/peers\/[^/]+\/ui\/(?:workspace\/file|workspace\/file-raw|attachments\/file|media\/.*)$/.test(p)
    ) {
      return parsed;
    }
    return null;
  }

  function createInternalHttpCaptureResponse(maxBytes = MAX_P2P_HTTP_BODY_BYTES) {
    let statusCode = 200;
    const headers = Object.create(null);
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let resolveDone;
    let rejectDone;
    const done = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    done.catch(() => {});

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      rejectDone(err);
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      resolveDone({
        status: statusCode,
        headers,
        body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes),
      });
    };

    const res = new Writable({
      write(chunk, encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding || "utf8");
        if (totalBytes + buf.length > maxBytes) {
          const err = new Error("Payload exceeds P2P inline limit");
          err.code = "P2P_TOO_LARGE";
          err.status = 413;
          res.tooLarge = true;
          finishReject(err);
          callback(err);
          return;
        }
        if (buf.length > 0) {
          chunks.push(buf);
          totalBytes += buf.length;
        }
        callback();
      },
    });
    res.statusCode = 200;
    res.headersSent = false;
    res.tooLarge = false;
    res._lmcpUiHeaders = {};
    res.setHeader = (name, value) => {
      if (!name) return;
      headers[String(name).toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
    };
    res.getHeader = (name) => headers[String(name || "").toLowerCase()];
    res.removeHeader = (name) => {
      delete headers[String(name || "").toLowerCase()];
    };
    res.writeHead = (code, reasonOrHeaders, maybeHeaders) => {
      statusCode = Number(code) || 200;
      res.statusCode = statusCode;
      res.headersSent = true;
      const hdrObj =
        reasonOrHeaders && typeof reasonOrHeaders === "object"
          ? reasonOrHeaders
          : maybeHeaders && typeof maybeHeaders === "object"
            ? maybeHeaders
            : null;
      if (hdrObj) {
        for (const [k, v] of Object.entries(hdrObj)) {
          if (v !== undefined) res.setHeader(k, v);
        }
      }
      const cl = Number(headers["content-length"] || 0);
      if (Number.isFinite(cl) && cl > maxBytes) {
        const err = new Error("Payload exceeds P2P inline limit");
        err.code = "P2P_TOO_LARGE";
        err.status = 413;
        res.tooLarge = true;
        finishReject(err);
      }
      return res;
    };
    res.on("finish", finishResolve);
    res.on("error", (err) => finishReject(err));
    res.done = done;
    return res;
  }

  async function handleP2pHttpRequest(peer, msg) {
    const reqId = String(msg?.id || "").trim();
    if (!reqId || !peer || !peer.isOpen()) return;
    const parsed = parseAllowedP2pHttpPath(msg?.path);
    if (!parsed) {
      peer.sendJson({
        type: "p2p_http_err",
        id: reqId,
        status: 403,
        code: "P2P_PATH_FORBIDDEN",
        error: "Path not allowed over P2P DataChannel",
      });
      return;
    }

    const activeCount = Number(peer._activeP2pHttpCount || 0);
    if (activeCount >= MAX_CONCURRENT_P2P_HTTP_PER_PEER) {
      peer.sendJson({
        type: "p2p_http_err",
        id: reqId,
        status: 429,
        code: "P2P_BUSY",
        error: "Too many concurrent P2P transfers",
      });
      return;
    }
    peer._activeP2pHttpCount = activeCount + 1;

    try {
      const syntheticReq = {
        method: "GET",
        url: `${parsed.pathname}${parsed.search}`,
        headers: {
          host: "127.0.0.1",
        },
        socket: { remoteAddress: "127.0.0.1" },
        connection: { remoteAddress: "127.0.0.1" },
      };
      const captureRes = createInternalHttpCaptureResponse(MAX_P2P_HTTP_BODY_BYTES);
      const handled = await handle(syntheticReq, captureRes, parsed, {
        peerContext: null,
        internalP2pAuth: true,
      });
      if (!handled && !captureRes.writableEnded && !captureRes.tooLarge && !captureRes.destroyed) {
        sendJson(captureRes, 404, { ok: false, error: "Not found" }, SECURITY_HEADERS);
      }
      const result = await captureRes.done;
      if (!peer.isOpen()) return;

      const forwardedHeaders = {};
      for (const [k, v] of Object.entries(result.headers || {})) {
        if (P2P_HTTP_FORWARD_HEADERS.has(k)) {
          forwardedHeaders[k] = v;
        }
      }
      const contentType = String(forwardedHeaders["content-type"] || "application/octet-stream");
      const bodyBuf = result.body || Buffer.alloc(0);

      if (
        !peer.sendJson({
          type: "p2p_http_head",
          id: reqId,
          status: result.status,
          contentType,
          headers: forwardedHeaders,
          totalBytes: bodyBuf.length,
        })
      ) {
        return;
      }

      let seq = 0;
      for (let offset = 0; offset < bodyBuf.length; offset += P2P_HTTP_CHUNK_RAW_BYTES) {
        if (!peer.isOpen()) return;
        if (peer.getBufferedBytes() > P2P_HTTP_HIGH_WATER_BYTES) {
          const okDrain = await peer.waitForDrain(P2P_HTTP_LOW_WATER_BYTES, 4000);
          if (!okDrain || !peer.isOpen()) return;
        }
        const slice = bodyBuf.subarray(offset, Math.min(bodyBuf.length, offset + P2P_HTTP_CHUNK_RAW_BYTES));
        const sent = peer.sendJson({
          type: "p2p_http_chunk",
          id: reqId,
          seq,
          data: slice.toString("base64"),
        });
        if (!sent) return;
        seq += 1;
      }

      if (peer.isOpen()) {
        peer.sendJson({
          type: "p2p_http_end",
          id: reqId,
          totalChunks: seq,
          totalBytes: bodyBuf.length,
        });
      }
    } catch (err) {
      if (peer.isOpen()) {
        peer.sendJson({
          type: "p2p_http_err",
          id: reqId,
          status: Number(err?.status) || 500,
          code: String(err?.code || "P2P_HTTP_ERROR"),
          error: String(err?.message || "P2P HTTP transfer failed"),
        });
      }
    } finally {
      peer._activeP2pHttpCount = Math.max(0, Number(peer._activeP2pHttpCount || 1) - 1);
    }
  }

  function createBoundWebRtcPeer({ meta = null, clientId = "", secretKey = String(config.state.secretKey || "") }) {
    const resolvedClientId = meta?.id || normalizeLiveClientId(clientId);
    const peer = webrtcMgr.createPeer({
      clientId: resolvedClientId,
      replaceExisting: true,
      onLocalCandidate: ({ peerId, candidate }) => {
        if (meta?.kind === "ws" && meta.transport && !meta.transport.closed) {
          meta.transport.sendJson({ type: "webrtc_ice", peerId, candidate });
        }
      },
      onRouteChange: (pair) => {
        if (!meta || meta.p2pPeer !== peer) return;
        meta.p2pRouteKind = pair?.routeKind || "p2p";
        if (peer.isOpen()) {
          peer.sendJson({ type: "p2p_route", routeKind: meta.p2pRouteKind, pair });
        }
      },
      onMessage: ({ data, isBinary }) => {
        if (isBinary) return;
        let msg;
        try {
          msg = JSON.parse(String(data || ""));
        } catch {
          return;
        }
        handleLiveProtocolMessage(meta, msg, { via: "p2p", peer });
      },
      onClose: (reason) => {
        if (meta && meta.p2pPeer === peer) {
          detachP2pFromMeta(meta, { closePeer: false, reason: reason || "p2p_closed", notifyWs: true });
        }
      },
    });
    peer._secretKey = secretKey;
    return peer;
  }

  function broadcastLiveEvent(event) {
    if (
      event?.type === "peer_paired" ||
      event?.type === "peer_updated" ||
      event?.type === "peer_revoked"
    ) {
      peerGateway?.emitChange?.();
    }
    revokeStaleLiveClients();
    if (sseClients.size === 0 && wsClients.size === 0) return;
    const ownerOnly = Boolean(event?.ownerOnly);
    const outEvent = ownerOnly ? (() => { const { ownerOnly: _o, ...rest } = event; return rest; })() : event;
    const json = JSON.stringify(outEvent);
    const sseData = `data: ${json}\n\n`;
    const isShellTargetEvent =
      (outEvent?.type === "shell_output" || outEvent?.type === "shell_exit") && Boolean(outEvent?.shellId);

    for (const meta of Array.from(wsClients.values())) {
      if (ownerOnly && !meta.isOwner) continue;
      if (isShellTargetEvent && meta.terminalId && meta.terminalId !== outEvent.shellId) continue;
      sendToLiveClient(meta, outEvent, sseData, json);
    }
    for (const meta of Array.from(sseClients.values())) {
      if (ownerOnly && !meta.isOwner) continue;
      if (isShellTargetEvent && meta.terminalId && meta.terminalId !== outEvent.shellId) continue;
      sendToLiveClient(meta, outEvent, sseData, json);
    }
  }

  sessionCtl.events.on("change", (ev) => {
    if (ev?.type !== "task_output_chunk" && ev?.type !== "acp_update") {
      broadcastLiveEvent(ev);
    }
    sessionStream.notifyEvent(ev);
  });
  shellMgr.events.on("change", (ev) => broadcastLiveEvent(ev));

  const fallbackPeerDir =
    config?.state?.artifactDir ||
    (homeDir ? path.join(homeDir, ".local-mcp", ".mcp-artifacts") : "") ||
    (attachmentsDir ? path.dirname(attachmentsDir) : "");
  const peerStore =
    providedPeerStore ||
    createPeerStore({
      config,
      artifactDir: fallbackPeerDir,
      allowMemoryFallback: true,
    });
  if (!auth.hasValidPeerToken && typeof auth.setPeerStore !== "function") {
    // No-op fallback if custom auth mock is passed in isolated unit tests
  } else if (!providedPeerStore) {
    auth.setPeerStore?.(peerStore);
  }
  const lanDiscovery =
    providedLanDiscovery ||
    createLanDiscovery({
      config,
      peerStore,
      onEvent: (ev) => broadcastLiveEvent(ev),
    });
  const peersRouter =
    providedPeersRouter ||
    createPeersRouter({
      config,
      auth,
      audit,
      peerStore,
      lanDiscovery,
      isOwnerAuthenticated: isOwnerUiAuthenticated,
      broadcastUiEvent: (ev) => broadcastLiveEvent(ev),
      getPeerPresence,
      pingPeer,
    });

  const roomService =
    providedRoomService ||
    createRoomService({
      uiDb: sessionCtl.uiDb || null,
      localWorkrooms: enableLocalWorkrooms,
      config,
      agentHub,
      peerGateway,
      peerStore,
      sessionCtl,
      attachmentStore,
      buildEnhancedPrompt,
      resolveInlineSkills: (text) => extractInlineSkillNames(text, listEnabledSkills()),
      audit,
      getBotStore: () => getBotStore(),
      getExternalBotAdapter: () => getExternalBotAdapter(),
      getExternalAuthority,
      onEvent: (ev) => {
        if (enableLocalWorkrooms && ev.type?.startsWith("room_")) {
          // Clients reload through the authenticated loopback route. Never
          // broadcast the room ledger, member IDs or task contents to peers.
          broadcastLiveEvent({ type: "room_updated", ownerOnly: true });
        } else {
          broadcastLiveEvent(ev);
        }
      },
      enableScheduleTimer: ROOMS_FEATURE_ENABLED && enableRoomScheduleTimer,
    });
  if (ROOMS_FEATURE_ENABLED && agentHub && typeof agentHub.setRoomService === "function" && !agentHub.roomService) {
    agentHub.setRoomService(roomService);
  }
  const handleRoomsRoute = createRoomsHttpHandler({
    roomService,
    localWorkrooms: enableLocalWorkrooms,
    sendJson: (res, status, payload) => sendJson(res, status, payload, SECURITY_HEADERS),
    readJsonBody,
  });
  let botStore = null;
  let botStorePromise = null;
  let externalBotAdapter = null;
  let externalBotHandler = null;
  let externalBotPromise = null;
  let unsubExternalInbox = null;
  async function getExternalBotAdapter() {
    if (externalBotAdapter) return externalBotAdapter;
    if (typeof getExternalAuthority !== "function") throw new Error("External bot authority is unavailable");
    if (!externalBotPromise) {
      externalBotPromise = Promise.all([getExternalAuthority(), import("../bots/private-external-adapter.js"), import("../bots/external-router.js")]).then(([authority, adapterModule, routerModule]) => {
        authority.bindRoomDb?.(roomService.uiDb);
        unsubExternalInbox?.();
        unsubExternalInbox = typeof authority.onInboxEvent === "function"
          ? authority.onInboxEvent((ev) => {
              broadcastLiveEvent(ev);
              if (["claimed", "running", "done", "failed", "timed_out"].includes(String(ev?.status || ""))) {
                broadcastLiveEvent({ type: "bots_updated" });
              }
            })
          : null;
        const adapter = adapterModule.createPrivateExternalBotAdapter({ authority, config,
          getOwnerId: () => roomService.getOwnerProfile()?.ownerId || "", getDeviceId: () => String(config?.state?.deviceId || ""),
          getBotStore, isCurrentMember: (input) => {
            if (String(input?.roomId || "").startsWith("direct_")) return Boolean(authority.member(input.roomId, input.botId)?.member_id === input.memberId);
            return roomService.isExternalBotMember(input);
          }, post: externalBotPost, sendMail: externalBotSendMail,
          projectMessage: async () => { throw new Error("Legacy external projection is unavailable"); } });
        externalBotHandler = routerModule.createExternalBotHttpHandler({ adapter, readJsonBody,
          sendJson: (res, status, payload) => sendJson(res, status, payload, SECURITY_HEADERS), allowLegacyEvents: false });
        externalBotAdapter = adapter;
        return adapter;
      }).catch((error) => { externalBotPromise = null; throw error; });
    }
    return externalBotPromise;
  }
  function reconcilePrivateMemory(store) {
    const pending = store.listPendingPrivateTasks();
    for (const item of pending) {
      const task = item.task_id && agentHub?.store?.getTask?.(item.task_id);
      if (task) { try { store.resolvePrivateTask(task); } catch {} }
    }
    if (pending.some((item) => !item.task_id)) {
      for (const task of agentHub?.store?.listTasks?.({ limit: 1000 }) || []) {
        try { store.resolvePrivateTask(task); } catch {}
      }
    }
  }
  async function recoverPrivateMemory(store, { pendingId = "", sessionKey = "" } = {}) {
    reconcilePrivateMemory(store);
    const id = String(pendingId || "").trim();
    const key = String(sessionKey || "").trim();
    if (key && !id) throw new Error("A pending privacy record is required.");
    if (id && key) {
      const pending = store.listPendingPrivateTasks().find((item) => item.id === id);
      if (!pending) throw new Error("Pending privacy record not found.");
      const session = sessionCtl.resolveSessionTarget(key)?.session;
      if (!session || session.engine !== "codex" || key !== `codex:${session.sessionId}`) throw new Error("The Codex session could not be verified.");
      const detail = sessionCtl.getSessionDetail(key, { rawSegment: true, limit: 2000, forceFullParse: true });
      if (!detail?.session || !JSON.stringify(detail.session).includes(`[Bot MEMORY JOB ${id}]`)) throw new Error("This session does not contain the matching memory task marker.");
      store.recordPrivateSession(pending.bot_id, "codex", String(session.sessionId), id);
    }
    const pending = store.listPendingPrivateTasks().map((item) => ({ pendingId: item.id, botId: item.bot_id, taskId: item.task_id || "", createdAt: item.created_at }));
    return { publicSharingBlocked: pending.length > 0, pending };
  }
  async function getBotStore() {
    if (botStore) return botStore;
    if (!botStorePromise) {
      botStorePromise = import("../bots/store.js").then(({ createBotStore }) => {
        const dataDir = resolveBotDataDir({ botDataDir, config, homeDir });
        botStore = createBotStore({ dataDir, deviceId: String(config?.state?.deviceId || "local"), now });
        reconcilePrivateMemory(botStore);
        for (const bot of botStore.list()) {
          botStore.reconcileOpenDeliveries(bot.botId, {
            getTask: (taskId) => agentHub?.store?.getTask?.(taskId) || null,
            peekTask: (taskId) => agentHub?.store?.peekTask?.(taskId) || null,
            getSession: (key) => sessionCtl?.resolveSessionTarget?.(key)?.session || null,
          });
        }
        return botStore;
      }).catch((error) => { botStorePromise = null; throw error; });
    }
    return botStorePromise;
  }
  const handleBotsRoute = createBotsHttpHandler({
    getStore: getBotStore,
    getExternalBotAdapter,
    getOwnerId: () => roomService.getOwnerProfile()?.ownerId || "",
    sessionCtl,
    config,
    getTask: (taskId) => agentHub?.store?.getTask?.(taskId) || null,
    peekTask: (taskId) => agentHub?.store?.peekTask?.(taskId) || null,
    recoverPrivateMemory,
    summarizeMemory: botMemorySummarize || createCodexMemorySummarizer({ agentHub, sessionCtl, getBotStore }),
    resolveAllowedPath: async (candidate, opts = {}) => config.resolveAllowedPath(candidate, { mustExist: opts.mustExist !== false }),
    listLocalSkills: () => listEnabledSkills(),
    removeBotFromRooms: (botId) => {
      let removed = 0;
      const rooms = roomService.listRooms?.() || [];
      for (const room of rooms) {
        const members = roomService.repo?.listMembers?.(room.id) || [];
        const targets = members.filter((m) => m && m.botId === botId);
        if (!targets.length) continue;
        const manager = members.find((m) => m && m.kind === "human" && (m.role === "owner" || m.role === "admin"));
        const actorMemberId = manager?.id || "";
        for (const target of targets) {
          try {
            if (roomService.removeMember(room.id, target.id, { actorMemberId })) removed += 1;
          } catch {}
        }
      }
      return removed;
    },
    broadcastBotUpdate: () => broadcastLiveEvent({ type: "bots_updated" }),
    readJsonBody,
    sendJson: (res, status, payload) => sendJson(res, status, payload, SECURITY_HEADERS),
  });
  const unsubBotTask = agentHub?.store?.onTaskUpdate?.(({ task }) => {
    if (botStore && task?.taskId) {
      try { botStore.resolvePrivateTask(task); } catch {}
      try { botStore.bindCreatedTask(task); } catch {}
      const terminalDeliveryStatus = resolveTerminalDeliveryStatusFromTask(task);
      if (terminalDeliveryStatus) {
        try { botStore.completeDeliveryByTask(task.taskId, terminalDeliveryStatus); } catch {}
      }
      try { broadcastLiveEvent({ type: "bots_updated" }); } catch {}
    }
  });

  function resolveEffectivePeerCredential(peerDeviceId = "", rawPeerToken = "") {
    if (typeof resolvePeerCredential === "function") {
      return resolvePeerCredential(peerDeviceId, rawPeerToken);
    }
    if (rawPeerToken && typeof peerStore?.verifyPeerToken === "function") {
      const verified = peerStore.verifyPeerToken(rawPeerToken);
      if (!verified?.deviceId) return null;
      const rawPeer = peerStore.getPeer?.(verified.deviceId, { sanitize: false });
      const bindingSecret = String(rawPeer?.peerTokenHash || "").trim();
      if (!bindingSecret) return null;
      return {
        deviceId: verified.deviceId,
        alias: verified.alias || "",
        permission: verified.permission || "readonly",
        peerToken: bindingSecret,
        verifiedInputToken: true,
      };
    }
    if (peerDeviceId && typeof peerStore?.getPeer === "function") {
      const rawPeer = peerStore.getPeer(peerDeviceId, { sanitize: false });
      const bindingSecret = String(rawPeer?.peerTokenHash || "").trim();
      if (!bindingSecret) return null;
      return {
        deviceId: rawPeer.deviceId,
        alias: rawPeer.alias || "",
        permission: rawPeer.permission || "readonly",
        peerToken: bindingSecret,
      };
    }
    return null;
  }

  function listEnabledSkills() {
    const res = discoverLocalSkills({
      homedir: homeDir || os.homedir(),
      primarySkillDir: config.state.primarySkillDir || "",
      disabledSkills: config.state.disabledSkills || [],
      pinnedSkills: config.state.pinnedSkills || [],
      maxSkillsPreview: 200,
      useCache: true,
    });
    const list = Array.isArray(res?.skills) ? res.skills : [];
    const seen = new Set();
    const out = [];
    for (const s of list) {
      if (!s?.name || seen.has(s.name)) continue;
      seen.add(s.name);
      out.push({
        name: s.name,
        description: s.description || "",
        path: s.path || "",
        sourceLabel: s.sourceLabel || "",
        pinned: Boolean(s.pinned),
      });
    }
    return out;
  }

  const QUICK_CAPABILITY_PROMPTS = {
    web_search: "Web Search: Use built-in web search / online lookup to verify up-to-date information before answering.",
    image_gen: "Image Generation: Use your built-in image generation / visual creation capability to produce the requested image.",
    code_review: "Code Review: Perform a thorough review focusing on correctness, edge cases, regressions, and security.",
    plan_mode: "Deep Plan: Analyze requirements and outline a clear, step-by-step execution plan before making changes.",
    browser_task: "Browser Automation: Use the browser capability to inspect or interact with the live web page directly.",
  };

  function buildEnhancedPrompt({
    prompt,
    skills,
    capabilities,
    presets = [],
    profileArg = "",
    forwardedSkills = [],
    goalMode,
    attachments = [],
    snippets = [],
  }) {
    const parsedSlash = parseSlashPresetCommand(prompt);
    const basePrompt = parsedSlash.matched ? parsedSlash.remainingPrompt : String(prompt || "").trim();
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
    const combinedPresets = [
      ...(Array.isArray(presets) ? presets : []),
      ...(parsedSlash.matched && parsedSlash.presetId ? [parsedSlash.presetId] : []),
    ];
    if (!basePrompt && combinedPresets.length === 0 && cleanAttachments.length === 0 && cleanSnippets.length === 0) return "";
    const parts = [];
    const presetBlock = buildWorkflowPresetInstruction({
      presets: combinedPresets,
      profileArg: profileArg || parsedSlash.profileArg,
      forwardedSkills:
        Array.isArray(forwardedSkills) && forwardedSkills.length > 0
          ? forwardedSkills
          : parsedSlash.forwardedSkills,
    });
    if (presetBlock) {
      parts.push(presetBlock);
    }
    if (goalMode) {
      parts.push(
        "[GOAL MODE]\nWork continuously toward the user's goal: plan, implement, verify with real checks, fix blockers on your own, and summarize concrete verified results before stopping."
      );
    }
    if (Array.isArray(capabilities) && capabilities.length > 0) {
      const capLines = [];
      const seenCap = new Set();
      for (const rawCap of capabilities.slice(0, 6)) {
        const key = String(rawCap || "").trim().toLowerCase();
        if (!key || seenCap.has(key)) continue;
        seenCap.add(key);
        const line = QUICK_CAPABILITY_PROMPTS[key];
        if (line) capLines.push(`- ${line}`);
      }
      if (capLines.length > 0) {
        parts.push(`[QUICK CAPABILITIES]\nPrioritize the following requested platform capabilities:\n${capLines.join("\n")}`);
      }
    }
    if ((Array.isArray(skills) && skills.length > 0) || basePrompt.includes("/")) {
      const available = listEnabledSkills();
      const byName = new Map(available.map((s) => [s.name.toLowerCase(), s]));
      const inlineSkillNames = basePrompt.includes("/") ? extractInlineSkillNames(basePrompt, available) : [];
      const combinedSkills = [...(Array.isArray(skills) ? skills : []), ...inlineSkillNames];
      const refs = [];
      const seenSkillKeys = new Set();
      for (const rawName of combinedSkills) {
        const key = String(rawName || "").trim().toLowerCase();
        if (!key || seenSkillKeys.has(key)) continue;
        const found = byName.get(key);
        if (found) {
          seenSkillKeys.add(key);
          refs.push(`- ${found.name} (${found.path})${found.description ? `: ${found.description}` : ""}`);
          if (refs.length >= 8) break;
        }
      }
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
    if (cleanSnippets.length > 0) {
      for (const sn of cleanSnippets) {
        parts.push(`[PASTED SNIPPET: ${sn.title}]\n${sn.content}`);
      }
    }
    if (basePrompt) parts.push(basePrompt);
    return parts.join("\n\n");
  }

  // Adaptive lightweight pulse: 1.5s while any session is active, 6s when all sessions are idle.
  // Also emit SSE comment keepalive ticks so reverse proxies / tunnels never drop quiet connections.
  let idlePulseTicks = 0;
  let keepaliveTicks = 0;
  let pulseTimer = null;
  function maybeStopPulseTimer() {
    if (pulseTimer && sseClients.size === 0 && wsClients.size === 0) {
      clearInterval(pulseTimer);
      pulseTimer = null;
      idlePulseTicks = 0;
      keepaliveTicks = 0;
    }
  }
  function ensurePulseTimer() {
    if (pulseTimer || (sseClients.size === 0 && wsClients.size === 0)) return;
    pulseTimer = setInterval(() => {
      if (sseClients.size === 0 && wsClients.size === 0) {
        maybeStopPulseTimer();
        return;
      }
      const active = Boolean(sessionCtl.hasActiveSessions?.());
      keepaliveTicks += 1;
      if (!active) {
        idlePulseTicks += 1;
        if (idlePulseTicks < 4) {
          if (keepaliveTicks >= 10) {
            keepaliveTicks = 0;
            for (const [res, meta] of Array.from(sseClients.entries())) {
              try {
                res.write(": keepalive\n\n");
              } catch {
                cleanupLiveClient(meta);
              }
            }
          }
          return;
        }
      }
      idlePulseTicks = 0;
      keepaliveTicks = 0;
      broadcastLiveEvent({
        type: "pulse",
        active,
        uiVersion: staticAssets.getVersion(),
        time: new Date().toISOString(),
      });
    }, 1500);
    pulseTimer.unref?.();
  }

  const STATIC_ROUTE_FILES = new Map(
    UI_STATIC_ASSET_DEFS.filter((def) => def.kind !== "html").map((def) => [def.routePath, def.relFile])
  );

  function isDirectLoopbackDesktopEmbed(req, url) {
    if (String(url?.searchParams?.get("embed") || "").trim() !== "desktop") {
      return false;
    }
    if (!auth.isDirectLoopback(req)) return false;
    if (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["x-real-ip"]) {
      return false;
    }
    const rawHost = String(req.headers.host || "").split(",")[0].trim().toLowerCase();
    const hostOnly = rawHost.startsWith("[")
      ? rawHost.slice(0, rawHost.indexOf("]") + 1)
      : rawHost.split(":")[0];
    return hostOnly === "127.0.0.1" || hostOnly === "localhost" || hostOnly === "::1" || hostOnly === "[::1]";
  }

  function buildDesktopEmbedSafeHeaders() {
    const { "X-Frame-Options": _omitFrameDeny, ...rest } = SECURITY_HEADERS;
    return rest;
  }
  function sendSsrHtml(req, res, html, extraHeaders = null, statusCode = 200, baseSecurityHeaders = SECURITY_HEADERS) {
    const buf = Buffer.from(html, "utf8");
    res.writeHead(statusCode, {
      ...baseSecurityHeaders,
      ...(extraHeaders || {}),
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(buf.length),
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "CDN-Cache-Control": "no-store",
      "Cloudflare-CDN-Cache-Control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return true;
    }
    res.end(buf);
    return true;
  }

  function renderUnauthPage(req, url) {
    const explicitLang = url?.searchParams?.get("lang") || "";
    const { lang, hasExplicit } = detectAuthPageLanguage(
      req,
      explicitLang,
      config.state.uiLanguage || "auto"
    );
    let hostDisplay = "";
    try {
      hostDisplay = new URL(auth.publicOrigin(req)).host;
    } catch {}
    return renderAuthPageHtml({
      mode: "ui",
      lang,
      langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
      hasExplicitLang: hasExplicit,
      usePin: false,
      hasError: false,
      serverName: config.state.serverName || "LocalMCP",
      hostDisplay: config.state.serverName || hostDisplay || "LocalMCP",
      deviceId: config.state.deviceId || "",
    });
  }

  async function handle(req, res, url, { peerContext = null, internalP2pAuth = false, skipPeerProxy = false } = {}) {
    if (res && !res.req) {
      try { res.req = req; } catch {}
    }
    syncSecretRotationState();
    const pathname = url.pathname;
    if (pathname.startsWith("/api/external-bots/")) {
      try { await getExternalBotAdapter(); return await externalBotHandler.handleExternal(req, res, url); }
      catch { sendJson(res, 503, { ok: false, error: "External bot authority is unavailable" }, SECURITY_HEADERS); return true; }
    }
    if (pathname.startsWith("/api/ui/")) {
      lastUiHttpActivityAt = now();
    }
    const isEarlyPeerReadonly = Boolean(peerContext && peerContext.permission === "readonly");

    if (!peerContext && !skipPeerProxy && peerGateway && pathname !== "/api/peers") {
      const isPeerUiPath =
        /^\/api\/peers\/[^/]+\/ui(?:\/.*)?$/.test(pathname) ||
        pathname === "/api/ui/peers" ||
        (pathname.startsWith("/api/ui/") &&
          (Boolean(String(req.headers["x-localmcp-device"] || "").trim()) ||
            Boolean(String(url.searchParams.get("device") || "").trim())));
      if (isPeerUiPath && req.method === "OPTIONS") {
        const origin = String(req.headers.origin || "").trim();
        const requestedHeaders = String(req.headers["access-control-request-headers"] || "")
          .toLowerCase()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const allowsPreflight =
          !origin ||
          isTrustedMobileOrigin(origin) ||
          isAllowedOriginUrl(origin, req) ||
          requestedHeaders.includes("authorization") ||
          requestedHeaders.includes("x-localmcp-device");
        if (!allowsPreflight) {
          sendJson(res, 403, { ok: false, error: "Invalid origin" }, SECURITY_HEADERS);
          return true;
        }
        const preflightCors = buildUiCorsHeaders(req, { allowOrigin: Boolean(origin), isPreflight: true });
        res.writeHead(204, {
          ...SECURITY_HEADERS,
          ...preflightCors,
        });
        res.end();
        return true;
      }
      const allowProxyTicket = pathname === "/api/ui/stream" || /\/ui\/stream$/.test(pathname);
      const allowProxyMediaTicket =
        (req.method === "GET" || req.method === "HEAD") && isMediaTicketRoute(pathname);
      const proxyAuth = isPeerUiPath
        ? resolveUiAuth(req, url, { allowWsTicket: allowProxyTicket, allowMediaTicket: allowProxyMediaTicket })
        : null;
      const isConnectionInfoProxy = /^\/api\/peers\/[^/]+\/ui\/connection-info\/?$/.test(pathname) ||
        (pathname === "/api/ui/connection-info" && isPeerUiPath);
      if (isConnectionInfoProxy && (internalP2pAuth || !proxyAuth?.authenticated || proxyAuth.session?.kind === "peer")) {
        sendJson(res, 403, { ok: false, code: "OWNER_REQUIRED", error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      if (isPeerUiPath) {
        res._lmcpUiCorsManaged = true;
        const proxyRenewal = proxyAuth?.authenticated
          ? buildSlidingRenewal(req, proxyAuth, {
              includeBearerHeader:
                proxyAuth.isBearerLike || isMobileClientHeader(req) || isTrustedMobileOriginHeader(req),
            })
          : { headers: {} };
        res._lmcpUiHeaders = {
          ...(res._lmcpUiHeaders || {}),
          ...buildUiCorsHeaders(req, { allowOrigin: shouldAllowUiCorsOrigin(req, proxyAuth) }),
          ...proxyRenewal.headers,
        };
      }
      const proxied = await peerGateway.handleUiProxyRequest(req, res, url, {
        checkSameOriginPost: (r) => checkSameOriginMutation(r, proxyAuth || resolveUiAuth(r, url)),
        isUiAuthenticated: (r, u) =>
          Boolean(internalP2pAuth) || Boolean(proxyAuth?.authenticated) || isUiAuthenticated(r, u),
        handleLocalUi: (localReq, localRes, localUrl) =>
          handle(localReq, localRes, localUrl, { peerContext: null, internalP2pAuth, skipPeerProxy: true }),
      });
      if (proxied) return true;
    }

    // 1. Root portal (GET /), Remote Chat shell (/remote/chat), and static assets (/assets/*)
    if (req.method === "GET" || req.method === "HEAD") {
      if (pathname === "/") {
        const accept = String(req.headers.accept || "");
        if (!/(?:text\/html|application\/xhtml\+xml)/i.test(accept)) {
          return false;
        }
        const topAuth = resolveUiAuth(req, url);
        if (!topAuth.authenticated) {
          return sendSsrHtml(req, res, renderUnauthPage(req, url));
        }
        const explicitLang = url?.searchParams?.get("lang") || "";
        const { lang, hasExplicit } = detectAuthPageLanguage(
          req,
          explicitLang,
          config.state.uiLanguage || "auto"
        );
        recordUiActivityForMcp({ config, consumeJustUpdated: true });
        const renewal =
          req.method === "GET"
            ? buildSlidingRenewal(req, topAuth, { forceSecretKeyCookie: true })
            : { headers: {} };
        const extraHeaders = Object.keys(renewal.headers).length > 0 ? renewal.headers : null;
        return sendSsrHtml(
          req,
          res,
          renderPortalPageHtml({
            lang,
            langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
            hasExplicitLang: hasExplicit,
            serverName: config.state.serverName || "LocalMCP",
            deviceId: config.state.deviceId || "",
            platform: config.state.platform || process.platform,
            version: config.state.version || "",
            connectionMode: config.state.connectionMode || "tunnel",
            assetVersion: staticAssets.getVersion(),
          }),
          extraHeaders
        );
      }
      if (pathname === "/assets/version.json") {
        staticAssets.serveVersionManifest(req, res, { securityHeaders: SECURITY_HEADERS });
        return true;
      }
      if (pathname === "/sw.js") {
        staticAssets.serveAsset(req, res, url, "sw.js", {
          securityHeaders: SECURITY_HEADERS,
          extraHeaders: { "Service-Worker-Allowed": "/" },
        });
        return true;
      }
      const mappedRelFile = STATIC_ROUTE_FILES.get(pathname) || staticAssets.resolveRoute?.(pathname);
      if (mappedRelFile) {
        staticAssets.serveAsset(req, res, url, mappedRelFile, { securityHeaders: SECURITY_HEADERS });
        return true;
      }
      if (pathname === "/join" || pathname.startsWith("/join/")) {
        const explicitLang = url?.searchParams?.get("lang") || "";
        const { lang, hasExplicit } = detectAuthPageLanguage(
          req,
          explicitLang,
          config.state.uiLanguage || "auto"
        );
        let joinOrigin = extractRequestOrigin(req, config.state.port, config);
        if (config.state.publicMcpUrl) {
          try {
            const reqHost = new URL(joinOrigin).hostname.toLowerCase();
            const isLoopbackReqHost = reqHost === "127.0.0.1" || reqHost === "localhost" || reqHost === "::1" || reqHost === "[::1]";
            if (isLoopbackReqHost && (!auth.isDirectLoopback(req) || req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"])) {
              joinOrigin = new URL(config.state.publicMcpUrl).origin;
            }
          } catch {}
        }
        const rendered = renderJoinPageHtml({
          lang,
          langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
          hasExplicitLang: hasExplicit,
          serverName: config.state.serverName || "LocalMCP",
          assetVersion: staticAssets.getVersion(),
          requestOrigin: joinOrigin,
          pathname,
          searchParams: url.searchParams,
        });
        const buf = Buffer.from(rendered.html, "utf8");
        res.writeHead(rendered.statusCode || 200, {
          ...SECURITY_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(buf.length),
          "Cache-Control": "no-store",
          Pragma: "no-cache",
          "CDN-Cache-Control": "no-store",
          "Cloudflare-CDN-Cache-Control": "no-store",
        });
        if (req.method === "HEAD") {
          res.end();
          return true;
        }
        res.end(buf);
        return true;
      }
      const isRemoteChatHtmlRoute =
        pathname === "/remote/chat" ||
        pathname === "/remote/chat/" ||
        (pathname.startsWith("/remote/chat/") && !/\.(?:js|css|map|svg|png|ico|json|woff2)$/i.test(pathname));
      if (isRemoteChatHtmlRoute) {
        const allowLoopbackEmbed = isDirectLoopbackDesktopEmbed(req, url);
        const routeSecurityHeaders = allowLoopbackEmbed ? buildDesktopEmbedSafeHeaders() : SECURITY_HEADERS;
        const topAuth = resolveUiAuth(req, url);
        if (!topAuth.authenticated) {
          return sendSsrHtml(req, res, renderUnauthPage(req, url), null, 200, routeSecurityHeaders);
        }
        recordUiActivityForMcp({ config, consumeJustUpdated: true });
        const renewal =
          req.method === "GET"
            ? buildSlidingRenewal(req, topAuth, { forceSecretKeyCookie: true })
            : { headers: {} };
        const extraHeaders = Object.keys(renewal.headers).length > 0 ? renewal.headers : null;
        staticAssets.serveAsset(req, res, url, "index.html", {
          securityHeaders: routeSecurityHeaders,
          extraHeaders,
        });
        return true;
      }

      if (pathname.startsWith("/s/")) {
        const shareToken = decodeURIComponent(pathname.slice(3).replace(/\/+$/, "")).trim();
        if (!shareToken || shareToken.includes("/")) return false;
        const explicitLang = url?.searchParams?.get("lang") || "";
        const { lang } = detectAuthPageLanguage(req, explicitLang, config.state.uiLanguage || "auto");
        const shareHeaders = {
          "Content-Security-Policy": SHARE_PAGE_CSP,
          "X-Robots-Tag": "noindex, nofollow",
        };
        if (config.state.allowPublicShare === false) {
          return sendSsrHtml(
            req,
            res,
            renderShareUnavailableHtml({ reason: "disabled", lang, assetVersion: staticAssets.getVersion() }),
            shareHeaders,
            403
          );
        }
        const publicShare = await shareStore.getPublicShare(shareToken, {
          liveDetailLoader: loadSessionForShare,
          attachmentStore,
          authorizeSession: authorizeSharedSession,
        });
        if (!publicShare) {
          return sendSsrHtml(
            req,
            res,
            renderShareUnavailableHtml({ reason: "not_found", lang, assetVersion: staticAssets.getVersion() }),
            shareHeaders,
            404
          );
        }
        return sendSsrHtml(
          req,
          res,
          renderShareShellHtml({
            token: shareToken,
            lang,
            serverName: config.state.serverName || "LocalMCP",
            assetVersion: staticAssets.getVersion(),
          }),
          shareHeaders,
          200
        );
      }

      if (pathname.startsWith("/f/")) {
        const rawRest = pathname.slice(3).replace(/\/+$/, "");
        let fileToken = "";
        try {
          fileToken = decodeURIComponent(rawRest).trim();
        } catch {
          fileToken = "";
        }
        const explicitLang = url?.searchParams?.get("lang") || "";
        const { lang } = detectAuthPageLanguage(req, explicitLang, config.state.uiLanguage || "auto");
        const fileShareHeaders = {
          "Content-Security-Policy": FILE_SHARE_PAGE_CSP,
          "X-Robots-Tag": "noindex, nofollow",
        };
        // Reject any subpath or path-traversal attempt immediately.
        if (!fileToken || fileToken.includes("/") || fileToken.includes("\\") || fileToken.includes("..")) {
          return sendSsrHtml(
            req,
            res,
            renderFileShareUnavailableHtml({ reason: "not_found", lang, assetVersion: staticAssets.getVersion() }),
            fileShareHeaders,
            404
          );
        }
        if (config.state.allowPublicShare === false) {
          return sendSsrHtml(
            req,
            res,
            renderFileShareUnavailableHtml({ reason: "disabled", lang, assetVersion: staticAssets.getVersion() }),
            fileShareHeaders,
            403
          );
        }
        const resolved = await fileShareStore.resolvePublicMeta(fileToken);
        if (!resolved.ok) {
          return sendSsrHtml(
            req,
            res,
            renderFileShareUnavailableHtml({
              reason: resolved.reason || "not_found",
              lang,
              assetVersion: staticAssets.getVersion(),
            }),
            fileShareHeaders,
            resolved.statusCode || 404
          );
        }
        return sendSsrHtml(
          req,
          res,
          renderFileSharePageHtml({
            token: fileToken,
            meta: resolved.meta,
            iceServers: browserIceServers,
            lang,
            serverName: config.state.serverName || "LocalMCP",
            assetVersion: staticAssets.getVersion(),
          }),
          fileShareHeaders,
          200
        );
      }
    }

    if (pathname.startsWith("/api/file-share/")) {
      const fileShareApiHeaders = {
        ...SECURITY_HEADERS,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Range, X-File-Share-Download-Id",
        "Access-Control-Expose-Headers":
          "Accept-Ranges, Content-Range, Content-Length, X-File-Share-Transport, X-File-Share-Sha256",
      };
      if (req.method === "OPTIONS") {
        res.writeHead(204, fileShareApiHeaders);
        res.end();
        return true;
      }
      if (config.state.allowPublicShare === false) {
        sendJson(
          res,
          403,
          { ok: false, code: "PUBLIC_SHARE_DISABLED", error: "Public sharing is disabled." },
          fileShareApiHeaders
        );
        return true;
      }
      const rest = pathname.slice("/api/file-share/".length);
      const parts = rest.split("/").filter(Boolean);
      let fileToken = "";
      try {
        fileToken = parts.length >= 1 ? decodeURIComponent(parts[0]).trim() : "";
      } catch {
        fileToken = "";
      }
      if (!fileToken || fileToken.includes("/") || fileToken.includes("\\") || fileToken.includes("..")) {
        sendJson(res, 404, { ok: false, code: "FILE_SHARE_NOT_FOUND", error: "Invalid file share token." }, fileShareApiHeaders);
        return true;
      }

      if ((req.method === "GET" || req.method === "HEAD") && parts.length === 2 && parts[1] === "meta") {
        const resolved = await fileShareStore.resolvePublicMeta(fileToken);
        if (!resolved.ok) {
          sendJson(
            res,
            resolved.statusCode || 404,
            {
              ok: false,
              code: resolved.reason === "exhausted" ? "FILE_SHARE_EXHAUSTED" : "FILE_SHARE_UNAVAILABLE",
              error: "File share not found, expired, or exhausted.",
            },
            fileShareApiHeaders
          );
          return true;
        }
        if (req.method === "HEAD") {
          res.writeHead(200, { ...fileShareApiHeaders, "Content-Type": "application/json; charset=utf-8" });
          res.end();
          return true;
        }
        sendJson(
          res,
          200,
          { ok: true, meta: { ...resolved.meta, iceServers: browserIceServers } },
          fileShareApiHeaders
        );
        return true;
      }

      if ((req.method === "GET" || req.method === "HEAD") && parts.length === 2 && parts[1] === "download") {
        const viaParam = String(url.searchParams.get("via") || "").trim().toLowerCase();
        const isHead = req.method === "HEAD";
        const dlId = String(req.headers["x-file-share-download-id"] || url.searchParams.get("dlId") || "").trim();
        const remoteAddr = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
        const inferredTransport =
          viaParam === "lan" || viaParam === "tunnel"
            ? viaParam
            : auth.isDirectLoopback(req) || /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(remoteAddr)
              ? "lan"
              : "tunnel";

        const opened = await fileShareStore.openForTransfer(fileToken, {
          transport: isHead ? "" : inferredTransport,
          dlId,
          countDownload: !isHead,
        });
        if (!opened.ok) {
          sendJson(
            res,
            opened.statusCode || 404,
            {
              ok: false,
              code: opened.reason === "exhausted" ? "FILE_SHARE_EXHAUSTED" : "FILE_SHARE_UNAVAILABLE",
              error: "File share not found, expired, or reached max downloads.",
            },
            fileShareApiHeaders
          );
          return true;
        }

        const totalSize = opened.meta.size;
        const rangeHeader = req.headers.range;
        const parsedRange = parseByteRange(rangeHeader, totalSize);
        if (parsedRange.kind === "unsatisfiable") {
          res.writeHead(416, {
            ...fileShareApiHeaders,
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${totalSize}`,
          });
          res.end();
          return true;
        }

        const isPartial = parsedRange.kind === "range";
        const start = isPartial ? parsedRange.start : 0;
        const end = isPartial ? parsedRange.end : Math.max(0, totalSize - 1);
        const contentLength = totalSize === 0 ? 0 : end - start + 1;

        const respHeaders = {
          ...fileShareApiHeaders,
          "Content-Type": opened.meta.mime || "application/octet-stream",
          "Content-Disposition": buildFileContentDisposition(opened.meta.name, false),
          "Accept-Ranges": "bytes",
          "Content-Length": String(contentLength),
          "X-File-Share-Transport": inferredTransport,
          ...(opened.meta.sha256 ? { "X-File-Share-Sha256": opened.meta.sha256 } : {}),
          ...(isPartial ? { "Content-Range": `bytes ${start}-${end}/${totalSize}` } : {}),
        };

        res.writeHead(isPartial ? 206 : 200, respHeaders);
        if (isHead || contentLength === 0) {
          res.end();
          return true;
        }
        const rs = createReadStream(opened.filePath, { start, end, highWaterMark: 65536 });
        rs.on("error", () => {
          try {
            if (!res.writableEnded) res.destroy();
          } catch {}
        });
        res.on("close", () => {
          try {
            rs.destroy();
          } catch {}
        });
        rs.pipe(res);
        return true;
      }

      if (req.method === "POST" && parts.length === 3 && parts[1] === "webrtc" && parts[2] === "signal") {
        let body;
        try {
          body = await readJsonBody(req, 128 * 1024);
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid signaling payload" }, fileShareApiHeaders);
          return true;
        }
        const action = String(body.action || "offer").trim().toLowerCase();
        const scopePrefix = `fsh:${fileToken}:`;

        if (action === "offer") {
          const check = await fileShareStore.resolvePublicMeta(fileToken);
          if (!check.ok) {
            sendJson(
              res,
              check.statusCode || 404,
              {
                ok: false,
                code: check.reason === "exhausted" ? "FILE_SHARE_EXHAUSTED" : "FILE_SHARE_UNAVAILABLE",
                error: "File share not found, expired, or exhausted.",
              },
              fileShareApiHeaders
            );
            return true;
          }
          const sdp = String(body.sdp || "");
          if (!sdp.trim()) {
            sendJson(res, 400, { ok: false, error: "Missing SDP offer" }, fileShareApiHeaders);
            return true;
          }
          let peer = null;
          try {
            const p2pHandler = createScopedFileShareP2pHandler({
              token: fileToken,
              fileShareStore,
            });
            peer = webrtcMgr.createPeer({
              clientId: `${scopePrefix}${randomUUID()}`,
              replaceExisting: false,
              onMessage: (ev) => {
                void p2pHandler.handleMessage(peer, ev);
              },
              onClose: () => {
                p2pHandler.abortActive();
              },
            });
            const ans = await peer.acceptOffer(sdp);
            sendJson(
              res,
              200,
              {
                ok: true,
                peerId: ans.peerId,
                sdp: ans.sdp,
                candidates: ans.candidates,
                iceServers: browserIceServers,
              },
              fileShareApiHeaders
            );
          } catch (err) {
            if (peer) {
              try {
                peer.close("file_share_offer_failed");
              } catch {}
            }
            const code = Number(err?.statusCode) === 429 ? 429 : 400;
            sendJson(res, code, { ok: false, error: err?.message || "Failed to negotiate WebRTC offer" }, fileShareApiHeaders);
          }
          return true;
        }

        if (action === "candidate") {
          const peerId = String(body.peerId || "").trim();
          const candidate = String(body.candidate || "").trim();
          const peer = peerId ? webrtcMgr.getPeer(peerId) : null;
          if (!peer || !String(peer.clientId || "").startsWith(scopePrefix)) {
            sendJson(res, 404, { ok: false, error: "WebRTC peer not found" }, fileShareApiHeaders);
            return true;
          }
          if (candidate) peer.addRemoteCandidate(candidate);
          sendJson(res, 200, { ok: true }, fileShareApiHeaders);
          return true;
        }

        if (action === "close") {
          const peerId = String(body.peerId || "").trim();
          const peer = peerId ? webrtcMgr.getPeer(peerId) : null;
          if (peer && String(peer.clientId || "").startsWith(scopePrefix)) {
            peer.close("client_signal_close");
          }
          sendJson(res, 200, { ok: true }, fileShareApiHeaders);
          return true;
        }

        sendJson(res, 400, { ok: false, error: "Unsupported signaling action" }, fileShareApiHeaders);
        return true;
      }

      sendJson(res, 404, { ok: false, error: "Not found" }, fileShareApiHeaders);
      return true;
    }

    if (pathname.startsWith("/api/share/")) {
      const shareApiHeaders = {
        ...SECURITY_HEADERS,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      };
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" }, shareApiHeaders);
        return true;
      }
      if (config.state.allowPublicShare === false) {
        sendJson(
          res,
          403,
          { ok: false, code: "PUBLIC_SHARE_DISABLED", error: "Public sharing is disabled." },
          shareApiHeaders
        );
        return true;
      }
      const rest = pathname.slice("/api/share/".length);
      const parts = rest.split("/").filter(Boolean);
      if (parts.length === 1) {
        const shareToken = decodeURIComponent(parts[0]);
        const payload = await shareStore.getPublicShare(shareToken, {
          liveDetailLoader: loadSessionForShare,
          attachmentStore,
          authorizeSession: authorizeSharedSession,
        });
        if (!payload) {
          sendJson(res, 404, { ok: false, code: "SHARE_NOT_FOUND", error: "Share link not found or expired." }, shareApiHeaders);
          return true;
        }
        sendJson(res, 200, { ok: true, share: payload }, shareApiHeaders);
        return true;
      }
      if (parts.length === 3 && parts[1] === "artifact") {
        const shareToken = decodeURIComponent(parts[0]);
        const artifactId = decodeURIComponent(parts[2]);
        const resolved = await shareStore.resolvePublicArtifact(shareToken, artifactId, { authorizeSession: authorizeSharedSession });
        if (!resolved.found) {
          sendJson(res, 404, { ok: false, code: "ARTIFACT_NOT_FOUND", error: "Artifact not found." }, shareApiHeaders);
          return true;
        }
        if (!resolved.available) {
          sendJson(
            res,
            410,
            {
              ok: false,
              code: "ARTIFACT_UNAVAILABLE",
              name: resolved.artifact?.name || "",
              error: "Original artifact is no longer available.",
            },
            shareApiHeaders
          );
          return true;
        }
        const descriptor = await inspectArtifactDescriptorForShare({
          filePath: resolved.filePath,
          artifact: resolved.artifact,
          allowDownload: resolved.allowDownload,
          rawBaseUrl: `/api/share/${encodeURIComponent(shareToken)}/artifact/${encodeURIComponent(artifactId)}/raw`,
          maxTextPreviewBytes: MAX_TEXT_PREVIEW_BYTES,
        });
        sendJson(res, 200, descriptor, shareApiHeaders);
        return true;
      }
      if (parts.length === 4 && parts[1] === "artifact" && parts[3] === "raw") {
        const shareToken = decodeURIComponent(parts[0]);
        const artifactId = decodeURIComponent(parts[2]);
        const resolved = await shareStore.resolvePublicArtifact(shareToken, artifactId, { authorizeSession: authorizeSharedSession });
        if (!resolved.found) {
          sendJson(res, 404, { ok: false, code: "ARTIFACT_NOT_FOUND", error: "Artifact not found." }, shareApiHeaders);
          return true;
        }
        if (!resolved.available) {
          sendJson(
            res,
            410,
            {
              ok: false,
              code: "ARTIFACT_UNAVAILABLE",
              name: resolved.artifact?.name || "",
              error: "Original artifact is no longer available.",
            },
            shareApiHeaders
          );
          return true;
        }
        const { serveResolvedMediaFile, imgCache } = await getMediaPreview();
        return serveResolvedMediaFile(req, res, url, {
          realPath: resolved.filePath,
          displayName: resolved.artifact.name,
          cache: imgCache,
          securityHeaders: shareApiHeaders,
          sendJson,
          allowDownload: resolved.allowDownload,
          allowInlinePdf: true,
          sandboxHtml: true,
        });
      }
      sendJson(res, 404, { ok: false, error: "Not found" }, shareApiHeaders);
      return true;
    }

    if (pathname === "/api/peers" || pathname.startsWith("/api/peers/")) {
      return peersRouter.handle(req, res, url);
    }

    if (!pathname.startsWith("/api/ui/") && !pathname.startsWith("/api/mobile/")) return false;

    res._lmcpUiCorsManaged = true;
    res._lmcpUiHeaders = res._lmcpUiHeaders || {};

    // CORS preflight handling for trusted mobile containers (`appassets.androidplatform.net`), same-origin, or Bearer-auth preflights
    if (req.method === "OPTIONS") {
      const origin = String(req.headers.origin || "").trim();
      const requestedHeaders = String(req.headers["access-control-request-headers"] || "")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const allowsPreflight =
        !origin ||
        isTrustedMobileOrigin(origin) ||
        isAllowedOriginUrl(origin, req) ||
        requestedHeaders.includes("authorization");
      if (!allowsPreflight) {
        sendJson(res, 403, { ok: false, error: "Invalid origin" }, SECURITY_HEADERS);
        return true;
      }
      const preflightCors = buildUiCorsHeaders(req, { allowOrigin: Boolean(origin), isPreflight: true });
      res.writeHead(204, {
        ...SECURITY_HEADERS,
        ...preflightCors,
      });
      res.end();
      return true;
    }

    const isLoginRoute = req.method === "POST" && pathname === "/api/ui/login";
    const isLogoutRoute = req.method === "POST" && pathname === "/api/ui/logout";
    const isInboundRoomWebhook =
      ROOMS_FEATURE_ENABLED &&
      req.method === "POST" && /^\/api\/ui\/rooms\/[^/]+\/webhooks\/[^/]+$/.test(pathname);
    if (isInboundRoomWebhook) {
      return handleRoomsRoute(req, res, url, { isAuthenticated: false });
    }
    const authState = resolveUiAuth(req, url, {
      allowWsTicket: pathname === "/api/ui/stream",
      allowMediaTicket: (req.method === "GET" || req.method === "HEAD") && isMediaTicketRoute(pathname),
    });
    const uiCorsHeaders = buildUiCorsHeaders(req, { allowOrigin: shouldAllowUiCorsOrigin(req, authState) });
    res._lmcpUiHeaders = { ...uiCorsHeaders };

    if (!peerContext && !checkSameOriginMutation(req, authState, { isLogin: isLoginRoute, isLogout: isLogoutRoute })) {
      sendJson(res, 403, { ok: false, error: "Invalid origin" }, SECURITY_HEADERS);
      return true;
    }

    if (isEarlyPeerReadonly) {
      const cleanMethod = String(req.method || "GET").toUpperCase();
      const earlyPeerId = String(peerContext?.peerDeviceId || peerContext?.deviceId || "").trim();
      const earlyPeerRec = peerContext?.localRecord || peerContext?.peer || (earlyPeerId ? peerStore?.getPeer?.(earlyPeerId) : null);
      const isEarlyContact = earlyPeerRec?.contactType === "contact";
      if (isEarlyContact && cleanMethod === "POST" && pathname === "/api/ui/media-ticket") {
        sendJson(
          res,
          403,
          { ok: false, code: "CONTACT_SCOPE_DENIED", error: "This endpoint is unavailable to external contacts." },
          SECURITY_HEADERS
        );
        return true;
      }
      const isExtContactRoomPost =
        isEarlyContact &&
        cleanMethod === "POST" &&
        /^\/api\/ui\/rooms\/[^/]+\/messages$/.test(pathname);
      const isReadonlySafePost =
        cleanMethod === "POST" &&
        (pathname === "/api/ui/stream/subscribe" ||
          (pathname === "/api/ui/media-ticket" && !isEarlyContact));
      if (
        cleanMethod !== "GET" &&
        cleanMethod !== "HEAD" &&
        !isReadonlySafePost &&
        !isExtContactRoomPost
      ) {
        sendJson(
          res,
          403,
          { ok: false, code: "PEER_PERMISSION_DENIED", permission: "readonly", error: "Peer connection is restricted to readonly permissions." },
          SECURITY_HEADERS
        );
        return true;
      }
    }

    // 2. Auth endpoints
    if (isLoginRoute) {
      const copy = requestCopy(req);
      const ip = clientIp(req);
      const nowMs = currentNowMs();
      const bucket = loginFailures.get(ip);
      if (bucket && bucket.resetAt > nowMs && bucket.count >= LOGIN_MAX_FAILURES) {
        sendJson(
          res,
          429,
          { ok: false, error: copy.auth.rateLimited, retryAfterSec: Math.ceil((bucket.resetAt - nowMs) / 1000) },
          SECURITY_HEADERS
        );
        return true;
      }

      let body;
      try {
        body = await readJsonBody(req, 8192);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request payload" }, SECURITY_HEADERS);
        return true;
      }

      const analyzedInput = analyzeAuthInput(body.key || body.url || "");
      const providedKey = analyzedInput.key;
      let peerLoginMatch = null;
      const rawPeerToken = String(body.peerToken || "").trim();
      if (rawPeerToken) {
        const candidate = resolveEffectivePeerCredential(String(body.peerDeviceId || "").trim(), rawPeerToken);
        const activePeerToken = String(candidate?.peerToken || candidate?.token || "").trim();
        if (activePeerToken && (candidate?.verifiedInputToken || safeEqualStr(activePeerToken, rawPeerToken))) {
          peerLoginMatch = {
            peerToken: activePeerToken,
            peerDeviceId: String(candidate.deviceId || body.peerDeviceId || "").trim(),
            permission: String(candidate.permission || "readonly").trim() || "readonly",
          };
        }
      }
      const valid =
        Boolean(peerLoginMatch) ||
        (config.state.connectionMode === "local" && auth.isDirectLoopback(req)) ||
        (Boolean(providedKey) && Boolean(config.state.secretKey) && safeEqualStr(providedKey, config.state.secretKey));

      if (!valid) {
        if (analyzedInput.kind === "session_link_without_key") {
          const { lang } = detectAuthPageLanguage(req, "", config.state.uiLanguage || "auto");
          sendJson(
            res,
            401,
            {
              ok: false,
              code: "SESSION_LINK_WITHOUT_KEY",
              redirectPath: analyzedInput.targetPath,
              error: getAuthSessionLinkHint(lang),
            },
            SECURITY_HEADERS
          );
          return true;
        }
        const nextCount = bucket && bucket.resetAt > nowMs ? bucket.count + 1 : 1;
        if (loginFailures.size >= 500) {
          for (const [k, v] of loginFailures) {
            if (!v || v.resetAt <= nowMs) loginFailures.delete(k);
          }
          while (loginFailures.size >= 500) {
            const oldest = loginFailures.keys().next().value;
            if (oldest === undefined) break;
            loginFailures.delete(oldest);
          }
        }
        loginFailures.set(ip, { count: nextCount, resetAt: nowMs + LOGIN_WINDOW_MS });
        sendJson(res, 401, { ok: false, error: copy.auth.invalidKey }, SECURITY_HEADERS);
        return true;
      }

      loginFailures.delete(ip);
      const issued = signUiSession({
        nowMs,
        peerToken: peerLoginMatch?.peerToken || "",
        peerDeviceId: peerLoginMatch?.peerDeviceId || "",
        permission: peerLoginMatch?.permission || "",
      });
      const responseHeaders = { ...SECURITY_HEADERS };
      if (issued?.token) {
        responseHeaders["Set-Cookie"] = buildSessionCookie(req, issued.token);
      }
      const includeTokenPayload = Boolean(issued?.token) && shouldIncludeSessionTokenInJson(req, authState);
      sendJson(
        res,
        200,
        {
          ok: true,
          ...(includeTokenPayload
            ? {
                token: issued.token,
                expiresAt: issued.expiresAt,
                issuedAt: issued.issuedAt,
                ttlSeconds: issued.ttlSeconds,
              }
            : {}),
          serverName: config.state.serverName,
          deviceId: config.state.deviceId || "",
        },
        responseHeaders
      );
      return true;
    }

    if (isLogoutRoute) {
      const cookie = buildClearSessionCookie(req);
      sendJson(res, 200, { ok: true }, { ...SECURITY_HEADERS, "Set-Cookie": cookie });
      return true;
    }

    const renewal = authState.authenticated
      ? buildSlidingRenewal(req, authState, {
          includeBearerHeader:
            authState.isBearerLike || isMobileClientHeader(req) || isTrustedMobileOriginHeader(req),
        })
      : { headers: {}, renewed: null };
    if (Object.keys(renewal.headers).length > 0) {
      res._lmcpUiHeaders = { ...res._lmcpUiHeaders, ...renewal.headers };
    }

    if (req.method === "GET" && pathname === "/api/ui/session-check") {
      let tokenInfo = null;
      if (authState.authenticated && shouldIncludeSessionTokenInJson(req, authState)) {
        if (renewal.renewed) {
          tokenInfo = {
            token: renewal.renewed.token,
            expiresAt: renewal.renewed.expiresAt,
            issuedAt: renewal.renewed.issuedAt,
            renewed: true,
            ttlSeconds: renewal.renewed.ttlSeconds,
          };
        } else if (authState.session) {
          tokenInfo = {
            token: authState.token,
            expiresAt: authState.session.expiresAt,
            issuedAt: authState.session.issuedAt,
            renewed: false,
            ttlSeconds: COOKIE_TTL_SECONDS,
          };
        }
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          authenticated: authState.authenticated,
          ...(authState.authenticated ? { authMode: authState.via } : {}),
          ...(tokenInfo || {}),
          connectionMode: config.state.connectionMode,
          serverName: config.state.serverName,
          deviceId: config.state.deviceId || "",
          language: config.state.uiLanguage || "auto",
        },
        SECURITY_HEADERS
      );
      return true;
    }

    // All endpoints below require authenticated UI session
    const isOwner = internalP2pAuth
      ? true
      : peerContext
        ? false
        : Boolean(authState.authenticated && authState.session?.kind !== "peer");
    const peerAuth =
      peerContext ||
      (isOwner
        ? null
        : authState.authenticated && authState.session?.kind === "peer"
        ? {
            deviceId: authState.session.peerDeviceId,
            alias: authState.session.peerAlias,
            permission: authState.session.permission,
          }
        : resolveUiPeerAuth(req, url));
    if (!isOwner && !peerAuth) {
      sendJson(
        res,
        401,
        { ok: false, authenticated: false, error: requestCopy(req).auth.sessionExpired },
        SECURITY_HEADERS
      );
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/session") {
      let tokenInfo = null;
      if (shouldIncludeSessionTokenInJson(req, authState)) {
        if (renewal.renewed) {
          tokenInfo = {
            token: renewal.renewed.token,
            expiresAt: renewal.renewed.expiresAt,
            issuedAt: renewal.renewed.issuedAt,
            renewed: true,
            ttlSeconds: renewal.renewed.ttlSeconds,
          };
        } else if (authState.session) {
          tokenInfo = {
            token: authState.token,
            expiresAt: authState.session.expiresAt,
            issuedAt: authState.session.issuedAt,
            renewed: false,
            ttlSeconds: COOKIE_TTL_SECONDS,
          };
        } else if (config.state.secretKey && isOwner) {
          const fresh = signUiSession({ nowMs: currentNowMs() });
          if (fresh) {
            tokenInfo = {
              token: fresh.token,
              expiresAt: fresh.expiresAt,
              issuedAt: fresh.issuedAt,
              renewed: false,
              ttlSeconds: fresh.ttlSeconds,
            };
          }
        }
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          authenticated: true,
          authMode: authState.authenticated ? authState.via : "peer",
          ...(tokenInfo || {}),
          connectionMode: config.state.connectionMode,
          serverName: config.state.serverName,
          deviceId: config.state.deviceId || "",
          language: config.state.uiLanguage || "auto",
        },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
      );
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/ws-ticket") {
      const issuedTicket = issueWsTicket(authState, currentNowMs());
      sendJson(
        res,
        200,
        { ok: true, ticket: issuedTicket.ticket, expiresAt: issuedTicket.expiresAt },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
      );
      return true;
    }
    const externalRoomMessageMatch = ROOMS_FEATURE_ENABLED && !isOwner && req.method === "POST" &&
      pathname.match(/^\/api\/ui\/rooms\/([^/]+)\/messages$/);
    const peerIdForRoom = String(peerAuth?.peerDeviceId || peerAuth?.deviceId || "").trim();
    const peerRecordForRoom = peerContext?.localRecord || (peerIdForRoom ? peerStore?.getPeer?.(peerIdForRoom) : null);
    if (externalRoomMessageMatch && peerAuth?.permission === "readonly" && peerRecordForRoom?.contactType === "contact") {
      try {
        const roomId = decodeURIComponent(externalRoomMessageMatch[1]);
        const body = await readJsonBody(req, 512 * 1024);
        const member = roomService.resolveExternalRoomMember(roomId, peerIdForRoom, body?.senderAlias || "");
        const content = String(body?.content || "").trim();
        if (!content) throw new Error("Message content is required.");
        const result = await roomService.postAgentMessage(roomId, {
          memberId: member.id,
          alias: member.alias,
          content,
          source: "room_post",
          peerDeviceId: peerIdForRoom,
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (error) {
        sendJson(res, 403, { ok: false, error: error?.message || "Room membership required." }, SECURITY_HEADERS);
      }
      return true;
    }
    // External contacts have room membership, not access to the owner's UI,
    // native session history, files, task streams, or share administration.
    if (!isOwner && peerRecordForRoom?.contactType === "contact" && pathname !== "/api/ui/ping") {
      sendJson(res, 403, { ok: false, code: "CONTACT_SCOPE_DENIED", error: "This endpoint is unavailable to external contacts." }, SECURITY_HEADERS);
      return true;
    }
    if (
      peerAuth &&
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      peerAuth.permission !== "full" &&
      peerAuth.permission !== "readwrite" &&
      !(req.method === "POST" && (pathname === "/api/ui/stream/subscribe" || pathname === "/api/ui/media-ticket"))
    ) {
      sendJson(
        res,
        403,
        { ok: false, code: "PEER_PERMISSION_DENIED", permission: "readonly", error: "Peer permission is readonly." },
        SECURITY_HEADERS
      );
      return true;
    }
    if (req.method === "POST" && pathname === "/api/ui/media-ticket") {
      let body = {};
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request body" }, SECURITY_HEADERS);
        return true;
      }
      const rawUrl = String(body?.url || "").trim();
      const issued = issueMediaTicket(rawUrl, authState, currentNowMs(), { isOwner, peerAuth });
      if (!issued) {
        sendJson(res, 400, { ok: false, error: "Invalid media URL or media ticket unavailable" }, SECURITY_HEADERS);
        return true;
      }
      sendJson(
        res,
        200,
        { ok: true, ticket: issued.ticket, expiresAt: issued.expiresAt },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
      );
      return true;
    }
    const isPeerReadonly = Boolean(peerAuth && peerAuth.permission === "readonly");
    const effectiveCapabilities = isPeerReadonly
      ? {
          ...config.getCapabilities(),
          writes: false,
          shell: false,
          unsafeShell: false,
          screenshot: config.getCapabilities().screenshot,
          open: false,
          appleScript: false,
          gui: false,
          agents: false,
        }
      : config.getCapabilities();

    if (pathname.startsWith("/api/ui/bots/external/") || /^\/api\/ui\/bots\/[a-zA-Z0-9_-]{1,100}\/external(?:\/(?:revoke|reset|challenge))?$/.test(pathname)) {
      if (!isOwner || peerContext || peerAuth) { sendJson(res, 403, { ok: false, error: "Owner authorization required" }, SECURITY_HEADERS); return true; }
      try { await getExternalBotAdapter(); if (await externalBotHandler.handleOwner(req, res, url, isOwner && !peerContext && !peerAuth)) return true; }
      catch { sendJson(res, 503, { ok: false, error: "External bot authority is unavailable" }, SECURITY_HEADERS); return true; }
    }
    if (pathname === "/api/ui/bots" || pathname.startsWith("/api/ui/bots/")) {
      return handleBotsRoute(req, res, url, { isOwner: isOwner && !peerContext && !peerAuth });
    }

    if (pathname === "/api/ui/reply-tickets" || pathname.startsWith("/api/ui/reply-tickets/")) {
      if (!isOwner || peerContext || peerAuth) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required" }, SECURITY_HEADERS);
        return true;
      }
      if (req.method === "GET" && pathname === "/api/ui/reply-tickets") {
        const sessionKey = String(url.searchParams.get("sessionKey") || "").trim();
        const engine = String(url.searchParams.get("engine") || "").trim();
        const ticketId = String(url.searchParams.get("ticketId") || "").trim();
        const tickets = replyTicketStore.listTickets({
          sessionKey,
          engine,
          ticketId,
          includeMessages: true,
        });
        sendJson(
          res,
          200,
          { ok: true, count: tickets.length, tickets },
          { ...SECURITY_HEADERS, "Cache-Control": "no-store" },
          req
        );
        return true;
      }
      const sendMatch = pathname.match(/^\/api\/ui\/reply-tickets\/([A-Za-z0-9_-]{4,64})\/send$/);
      if (sendMatch) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "Method Not Allowed" }, { ...SECURITY_HEADERS, Allow: "POST" });
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req, 32 * 1024);
        } catch (err) {
          const status = err?.statusCode === 413 ? 413 : 400;
          sendJson(res, status, { ok: false, error: err?.message || "Invalid request body" }, SECURITY_HEADERS);
          return true;
        }
        const ticketId = sendMatch[1];
        const message = String(body?.message || "").trim();
        const ownerName = String(roomService?.getOwnerProfile?.()?.displayName || config.state.serverName || "owner").trim();
        try {
          const sent = await replyTicketStore.sendOwnerOutbound(ticketId, {
            message,
            senderName: ownerName || "owner",
          });
          try {
            audit?.record?.({
              tool: "reply_ticket_outbound",
              ok: true,
              authKind: "ui-owner",
              ticketId: sent.ticket.ticketId,
              label: sent.ticket.label,
              reqBytes: Buffer.byteLength(message, "utf8"),
              statusCode: sent.peerStatus,
            });
          } catch {}
          broadcastLiveEvent({
            type: "reply_ticket_updated",
            action: "outbound",
            ticketId: sent.ticket.ticketId,
            sessionKey: sent.ticket.targetSession.sessionKey,
            messageId: sent.message.id,
            time: sent.message.receivedAt,
          });
          sendJson(
            res,
            200,
            { ok: true, message: sent.message, peerStatus: sent.peerStatus, ticket: sent.ticket },
            { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
          );
        } catch (err) {
          const status = Number(err?.statusCode) || (/HTTPS|public|DNS/i.test(String(err?.message || "")) ? 400 : 502);
          sendJson(res, status, { ok: false, error: err?.message || "Failed to send message to peer" }, SECURITY_HEADERS);
        }
        return true;
      }
      const idMatch = pathname.match(/^\/api\/ui\/reply-tickets\/([A-Za-z0-9_-]{4,64})$/);
      if (idMatch) {
        const ticketId = idMatch[1];
        if (req.method === "DELETE") {
          const revoked = replyTicketStore.revokeTicket(ticketId);
          if (!revoked) {
            sendJson(res, 404, { ok: false, error: "Reply ticket not found" }, SECURITY_HEADERS);
            return true;
          }
          try {
            audit?.record?.({
              tool: "reply_ticket_revoke",
              ok: true,
              authKind: "ui-owner",
              ticketId: revoked.ticketId,
              label: revoked.label,
            });
          } catch {}
          broadcastLiveEvent({
            type: "reply_ticket_updated",
            action: "revoked",
            ticketId: revoked.ticketId,
            sessionKey: revoked.targetSession.sessionKey,
            time: revoked.revokedAt || new Date(currentNowMs()).toISOString(),
          });
          sendJson(
            res,
            200,
            { ok: true, ticket: revoked },
            { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
          );
          return true;
        }
        if (req.method === "PATCH") {
          let body = {};
          try {
            body = await readJsonBody(req, 8 * 1024);
          } catch {
            sendJson(res, 400, { ok: false, error: "Invalid request body" }, SECURITY_HEADERS);
            return true;
          }
          const rawPeerUrl = body?.peerReplyUrl ?? body?.peer_reply_url ?? "";
          try {
            const updated = replyTicketStore.setPeerReplyUrl(ticketId, rawPeerUrl);
            if (!updated) {
              sendJson(res, 404, { ok: false, error: "Reply ticket not found" }, SECURITY_HEADERS);
              return true;
            }
            broadcastLiveEvent({
              type: "reply_ticket_updated",
              action: "peer_url_updated",
              ticketId: updated.ticketId,
              sessionKey: updated.targetSession.sessionKey,
              time: new Date(currentNowMs()).toISOString(),
            });
            sendJson(
              res,
              200,
              { ok: true, ticket: updated },
              { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
            );
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err?.message || "Invalid peer reply URL" }, SECURITY_HEADERS);
          }
          return true;
        }
        sendJson(res, 405, { ok: false, error: "Method Not Allowed" }, { ...SECURITY_HEADERS, Allow: "DELETE, PATCH" });
        return true;
      }
      sendJson(res, 404, { ok: false, error: "Not Found" }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/ping") {
      sendJson(
        res,
        200,
        { ok: true, t: Date.now() },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" },
        req
      );
      return true;
    }

    const localWorkrooms = enableLocalWorkrooms && isOwner && !internalP2pAuth &&
      !peerContext && !peerAuth && auth.isDirectLoopback(req) && config.state.allowAgents === true;
    if (!ROOMS_FEATURE_ENABLED && !localWorkrooms && pathname.startsWith("/api/ui/rooms")) {
      sendJson(res, 404, { ok: false, error: "Not Found" }, SECURITY_HEADERS);
      return true;
    }
    if (localWorkrooms && pathname === "/api/ui/rooms/originals" && req.method === "GET") {
      sendJson(res, 200, { ok: true, sessions: sessionCtl.listWorkroomSessions() }, {
        ...SECURITY_HEADERS, "Cache-Control": "no-store",
      });
      return true;
    }

    if (
      ((ROOMS_FEATURE_ENABLED || localWorkrooms) && pathname.startsWith("/api/ui/rooms")) ||
      pathname.startsWith("/api/ui/bot-templates") ||
      pathname.startsWith("/api/ui/questions") ||
      pathname.startsWith("/api/ui/policy")
    ) {
      if (await handleRoomsRoute(req, res, url, { isAuthenticated: true })) return true;
    }

    if (pathname === "/api/mobile/update-manifest" || pathname === "/api/mobile/update-apk") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(
          res,
          405,
          { ok: false, error: "Method Not Allowed" },
          { ...SECURITY_HEADERS, Allow: "GET, HEAD, OPTIONS" }
        );
        return true;
      }
      const channel = normalizeAndroidUpdateChannel(url.searchParams.get("channel"));
      if (!channel) {
        sendJson(
          res,
          400,
          { ok: false, code: "INVALID_CHANNEL", error: "Invalid update channel; expected preview or stable." },
          { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
        );
        return true;
      }
      if (pathname === "/api/mobile/update-manifest") {
        try {
          const bypassCache = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
          const selected = await androidUpdateProxy.fetchManifest(channel, { bypassCache });
          // Legacy Android clients require the response channel to equal their requested preference.
          // Preserve the selected release's URL, size and digest together; newer clients opt in to the source channel.
          const manifest = channel === "preview" && selected.channel === "stable" && url.searchParams.get("sourceChannel") !== "1"
            ? { ...selected, channel: "preview", sourceChannel: "stable" }
            : selected;
          if (req.method === "HEAD") {
            const payload = Buffer.from(JSON.stringify(manifest), "utf8");
            res.writeHead(200, {
              ...(res._lmcpUiHeaders || {}),
              ...SECURITY_HEADERS,
              "Content-Type": "application/json; charset=utf-8",
              "Content-Length": String(payload.length),
              "Cache-Control": "no-store",
            });
            res.end();
            return true;
          }
          sendJson(res, 200, manifest, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
        } catch (err) {
          const status = Number(err?.statusCode) || 502;
          sendJson(
            res,
            status,
            { ok: false, code: err?.code || "UPSTREAM_ERROR", error: err?.message || "Failed to fetch update manifest" },
            { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
          );
        }
        return true;
      }
      try {
        const apk = await androidUpdateProxy.fetchApk(channel);
        const headers = {
          ...(res._lmcpUiHeaders || {}),
          ...SECURITY_HEADERS,
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": `attachment; filename="${apk.apkName}"`,
          "Content-Length": String(apk.buffer.length),
          "Cache-Control": "no-store",
          "X-LocalMCP-Apk-Sha256": apk.sha256,
        };
        res.writeHead(200, headers);
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(apk.buffer);
        }
      } catch (err) {
        const status = Number(err?.statusCode) || 502;
        sendJson(
          res,
          status,
          { ok: false, code: err?.code || "UPSTREAM_ERROR", error: err?.message || "Failed to fetch update APK" },
          { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
        );
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/bootstrap") {
      await sessionCtl.ensureFreshLiveStatuses?.({ maxWaitMs: 400 });
      const listQuery = buildSessionListQuery(url.searchParams);
      const listing = sessionCtl.listSessions({ ...listQuery, detailId: "", includeEngineCatalog: true });
      const updateStatus = await resolveUiUpdateStatus({ live: false, req });
      const explicitDetailId = String(url.searchParams.get("detailId") || "").trim();
      const autoDetail = url.searchParams.get("autoDetail") === "1";
      const detailLimit = Math.max(1, Math.min(200, Number(url.searchParams.get("detailLimit") || 30) || 30));
      let initialDetail = null;
      const targetDetailId = explicitDetailId || (autoDetail ? listing.sessions?.[0]?.id || "" : "");
      if (targetDetailId) {
        try {
          const dRes = sessionCtl.getSessionDetail(targetDetailId, { limit: detailLimit });
          if (dRes?.session) initialDetail = dRes.session;
        } catch {}
      }
      const uiVersion = staticAssets.getVersion();
      const quota = sessionCtl.getQuotaCached?.() || null;
      const rooms = ROOMS_FEATURE_ENABLED || localWorkrooms ? roomService.listRooms() : [];
      const pendingQuestions = roomService.listPendingQuestions({ limit: 40 });
      const pendingQuestionCount = roomService.countPendingQuestions();
      const globalPolicy = roomService.getGlobalPolicy();
      const listEtag = computeSessionsListEtag(listing, listQuery, {
        serverName: config.state.serverName,
        capabilities: effectiveCapabilities,
      });
      const roomsSig = rooms.map((r) => `${r.id}:${r.updatedAt || ""}:${r.lastMessage?.id || ""}:${r.memberCount || 0}`).join(",");
      const isDirectLoopbackReq = auth.isDirectLoopback(req);
      const bootSig = [
        uiVersion,
        config.state.configGeneration || 0,
        isDirectLoopbackReq ? "1" : "0",
        localWorkrooms ? "workrooms" : "",
        listEtag,
        roomsSig,
        pendingQuestionCount,
        pendingQuestions[0]?.id || "",
        initialDetail?.id || "",
        initialDetail?.version || "",
        quota?.generatedAt || "",
        updateStatus?.currentVersion || "",
        updateStatus?.updateInfo?.latestVersion || updateStatus?.latestVersion || "",
        updateStatus?.state || "",
        updateStatus?.applying ? "1" : "0",
        updateStatus?.applyStage || "",
        globalPolicy?.updatedAt || "",
        peerContext?.permission || "",
      ].join("|");
      const bootEtag = `W/"boot-${Buffer.from(bootSig).length}-${(() => {
        let h = 2166136261;
        for (let i = 0; i < bootSig.length; i += 1) {
          h ^= bootSig.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36);
      })()}"`;
      if (etagMatchesHeader(req.headers["if-none-match"], bootEtag)) {
        sendNotModified(res, bootEtag, { ...SECURITY_HEADERS, "Cache-Control": "no-cache" });
        return true;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          serverName: config.state.serverName,
          deviceId: config.state.deviceId || "",
          version: updateStatus?.currentVersion || config.state.version,
          uiVersion,
          connectionMode: config.state.connectionMode,
          language: config.state.uiLanguage || "auto",
          runningSendMode: sessionCtl.getRunningSendMode?.() || config.state.runningSendMode || "steer",
          agentIdleStopMinutes: Number(sessionCtl.getAgentIdleStopMinutes?.() ?? config.state.agentIdleStopMinutes ?? 0) || 0,
          isLoopback: isDirectLoopbackReq,
          localWorkrooms,
          allowedRoots: config.state.allowedRoots,
          capabilities: effectiveCapabilities,
          ...(peerContext ? { peerPermission: peerContext.permission } : {}),
          updateStatus,
          engines: listing.engines,
          modelsByEngine: sessionCtl.getModelsCatalogSync(),
          quota,
          projects: listing.projects || [],
          sessions: listing.sessions,
          rooms,
          botTemplates: roomService.listTemplates(),
          pendingQuestions,
          pendingQuestionCount,
          globalPolicy,
          ...(initialDetail ? { initialDetail } : {}),
          stats: listing.stats || null,
          totalMatching: listing.totalMatching ?? listing.sessions.length,
          offset: listing.offset ?? 0,
          hasMore: Boolean(listing.hasMore),
          nextOffset: listing.nextOffset ?? listing.sessions.length,
        },
        { ...SECURITY_HEADERS, ETag: bootEtag, "Cache-Control": "no-cache" }
      );
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/peers") {
      sendJson(
        res,
        200,
        {
          ok: true,
          self: {
            deviceId: config.state.deviceId || "",
            alias: config.state.serverName || "",
            name: config.state.serverName || "",
            hostname: os.hostname(),
            platform: config.state.platform || process.platform,
            online: true,
            status: "online",
            transportMode: "local",
            isSelf: true,
          },
          count: 0,
          devices: [],
        },
        SECURITY_HEADERS
      );
      return true;
    }

    const runUiUpdateCheck = async ({ force = false, silent = false } = {}) => {
      try {
        let checkRes;
        if (updateController && typeof updateController.checkUpdate === "function") {
          checkRes = await updateController.checkUpdate({
            config,
            agentHub,
            req,
            force: Boolean(force),
            silent: Boolean(silent),
          });
        } else if (
          Boolean(silent) &&
          typeof process.send !== "function" &&
          (process.env.NODE_TEST_CONTEXT || process.env.LOCAL_MCP_DISABLE_AUTO_UPDATE_CHECK === "1")
        ) {
          const cached = await resolveUiUpdateStatus({ live: false, req });
          return { ...cached, ok: true, checked: false, skippedInTest: true };
        } else {
          checkRes = await invokeSelfUpdate("check", {
            config,
            agentHub,
            force: Boolean(force),
            timeoutMs: 25000,
          });
        }
        const normalized = normalizeUiUpdatePayload(
          checkRes,
          updateController ? typeof updateController.applyUpdate === "function" : typeof process.send === "function"
        );
        return {
          ...normalized,
          ok: checkRes?.ok !== false && !checkRes?.error,
          checked: true,
          ...(checkRes?.error ? { error: String(checkRes.error) } : {}),
        };
      } catch (err) {
        const fallbackStatus = await resolveUiUpdateStatus({ live: false, req });
        return {
          ...fallbackStatus,
          ok: false,
          checked: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    if (req.method === "GET" && pathname === "/api/ui/update-status") {
      const checkParam = String(url.searchParams.get("check") || "").trim().toLowerCase();
      if (checkParam === "1" || checkParam === "true") {
        const checkedPayload = await runUiUpdateCheck({ force: false, silent: true });
        sendJson(res, 200, checkedPayload, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
        return true;
      }
      const updateStatus = await resolveUiUpdateStatus({ live: true, req });
      sendJson(
        res,
        200,
        { ok: true, ...updateStatus },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
      );
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/update/check") {
      let body = {};
      try {
        body = await readJsonBody(req, 8192);
      } catch {
        body = {};
      }
      const checkedPayload = await runUiUpdateCheck({
        force: Boolean(body?.force),
        silent: Boolean(body?.silent),
      });
      sendJson(res, 200, checkedPayload, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/update/apply") {
      let body = {};
      try {
        body = await readJsonBody(req, 8192);
      } catch {
        body = {};
      }
      try {
        let applyRes;
        if (updateController && typeof updateController.applyUpdate === "function") {
          applyRes = await updateController.applyUpdate({
            config,
            agentHub,
            req,
            force: body?.force !== false,
            forceFull: Boolean(body?.forceFull),
            rotateSource: Boolean(body?.rotateSource),
            recheck: Boolean(body?.recheck),
          });
        } else {
          applyRes = await invokeSelfUpdate("apply", {
            config,
            agentHub,
            force: body?.force !== false,
            forceFull: Boolean(body?.forceFull),
            rotateSource: Boolean(body?.rotateSource),
            recheck: Boolean(body?.recheck),
            asyncStart: true,
            timeoutMs: 30000,
          });
        }
        const normalized = normalizeUiUpdatePayload(
          applyRes,
          updateController ? typeof updateController.applyUpdate === "function" : typeof process.send === "function"
        );
        const ok = Boolean(applyRes?.ok);
        const errorText = !ok
          ? String(applyRes?.error || applyRes?.message || "Failed to start update")
          : "";
        sendJson(
          res,
          200,
          {
            ...normalized,
            ok,
            started: Boolean(applyRes?.started ?? (ok && !applyRes?.alreadyLatest)),
            alreadyLatest: Boolean(applyRes?.alreadyLatest),
            alreadyInProgress: Boolean(applyRes?.alreadyInProgress),
            ...(applyRes?.stage ? { stage: String(applyRes.stage) } : {}),
            ...(applyRes?.previousVersion ? { previousVersion: String(applyRes.previousVersion) } : {}),
            ...(applyRes?.targetVersion ? { targetVersion: String(applyRes.targetVersion) } : {}),
            ...(applyRes?.code ? { code: String(applyRes.code) } : {}),
            ...(applyRes?.reason ? { reason: String(applyRes.reason) } : {}),
            ...(typeof applyRes?.retryable === "boolean" ? { retryable: applyRes.retryable } : {}),
            ...(applyRes?.upgradeCommand ? { upgradeCommand: String(applyRes.upgradeCommand) } : {}),
            ...(applyRes?.manualFallbackUrl ? { manualFallbackUrl: String(applyRes.manualFallbackUrl) } : {}),
            ...(errorText ? { error: errorText } : {}),
          },
          { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
        );
      } catch (err) {
        sendJson(
          res,
          200,
          {
            ok: false,
            started: false,
            retryable: true,
            error: err instanceof Error ? err.message : String(err),
          },
          { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
        );
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/models") {
      try {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const modelsByEngine = await sessionCtl.getModelsCatalog({ refresh });
        sendJson(res, 200, { ok: true, modelsByEngine }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || "Failed to load models" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/engines/prewarm") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(res, 200, { ok: true, queued: false }, SECURITY_HEADERS);
          return true;
        }
        const body = await readJsonBody(req, 16 * 1024);
        const engine = String(body?.engine || "").trim().toLowerCase();
        const cwd = String(body?.cwd || "").trim();
        if (engine && typeof sessionCtl.prewarmEngine === "function") {
          void Promise.resolve(sessionCtl.prewarmEngine({ engine, cwd })).catch(() => {});
        }
        sendJson(res, 200, { ok: true, queued: Boolean(engine) }, SECURITY_HEADERS);
      } catch {
        sendJson(res, 200, { ok: true, queued: false }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/engines/launch") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(
            res,
            403,
            { ok: false, error: "Agent dispatch is disabled in LocalMCP permissions." },
            SECURITY_HEADERS
          );
          return true;
        }
        const body = await readJsonBody(req, 16 * 1024);
        const engine = String(body?.engine || "").trim().toLowerCase();
        const cwd = String(body?.cwd || "").trim();
        const rawWait = Number(body?.waitReadyMs);
        const waitReadyMs = Number.isFinite(rawWait) ? Math.max(0, Math.min(rawWait, 15000)) : 7000;
        if (!engine) {
          sendJson(res, 400, { ok: false, error: "engine is required" }, SECURITY_HEADERS);
          return true;
        }
        if (typeof sessionCtl.launchEngine !== "function") {
          sendJson(res, 501, { ok: false, error: "Engine launch is not supported on this host." }, SECURITY_HEADERS);
          return true;
        }
        const result = await sessionCtl.launchEngine({ engine, cwd, waitReadyMs });
        await audit.record({
          tool: "ui_engine_launch",
          engine: result.engine || engine,
          launched: Boolean(result.launched),
          ready: Boolean(result.ready),
          ok: true,
          authKind: "ui-session",
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(
          res,
          400,
          {
            ok: false,
            error: err?.message || "启动失败",
            ...(err?.issue ? { issue: err.issue } : {}),
            ...(err?.engine ? { engine: err.engine } : {}),
            ...(err?.nextStep ? { nextStep: err.nextStep } : {}),
          },
          SECURITY_HEADERS
        );
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/engines/stop") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(
            res,
            403,
            { ok: false, error: "Agent dispatch is disabled in LocalMCP permissions." },
            SECURITY_HEADERS
          );
          return true;
        }
        const body = await readJsonBody(req, 16 * 1024);
        const engine = String(body?.engine || "").trim().toLowerCase();
        const rawWait = Number(body?.waitStopMs);
        const waitStopMs = Number.isFinite(rawWait) ? Math.max(0, Math.min(rawWait, 12000)) : 4000;
        if (!engine) {
          sendJson(res, 400, { ok: false, error: "engine is required" }, SECURITY_HEADERS);
          return true;
        }
        if (typeof sessionCtl.stopEngine !== "function") {
          sendJson(res, 501, { ok: false, error: "Engine stop is not supported on this host." }, SECURITY_HEADERS);
          return true;
        }
        const result = await sessionCtl.stopEngine({ engine, waitStopMs });
        await audit.record({
          tool: "ui_engine_stop",
          engine: result.engine || engine,
          stopped: Boolean(result.stopped || result.alreadyStopped),
          ok: true,
          authKind: "ui-session",
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(
          res,
          400,
          {
            ok: false,
            error: err?.message || "关闭失败",
            ...(err?.issue ? { issue: err.issue } : {}),
            ...(err?.engine ? { engine: err.engine } : {}),
          },
          SECURITY_HEADERS
        );
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/quota") {
      try {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const quota = await sessionCtl.getQuotaOverview({ refresh });
        sendJson(res, 200, { ok: true, ...quota }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || "Failed to load quota" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/sessions") {
      const ifNoneMatch = String(req.headers["if-none-match"] || "").trim();
      const detailId = String(url.searchParams.get("detail") || "").trim();
      if (detailId) {
        const stepId = String(url.searchParams.get("step") || "").trim();
        if (stepId) {
          const stepDetail = sessionCtl.getSessionStepDetail(detailId, stepId);
          if (!stepDetail) {
            sendJson(res, 404, { ok: false, error: "Step detail not found" }, SECURITY_HEADERS);
            return true;
          }
          sendJson(res, 200, { ok: true, ...stepDetail }, SECURITY_HEADERS);
          return true;
        }
        const before = Number(url.searchParams.get("before") || 0) || 0;
        const rawLimit = Number(url.searchParams.get("limit") || 0);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : DEFAULT_DETAIL_PAGE_LIMIT;
        const queryVersion = String(url.searchParams.get("version") || url.searchParams.get("sinceFingerprint") || "").trim();
        const version = queryVersion || (!before && ifNoneMatch ? normalizeEtagValue(ifNoneMatch.split(",")[0]) : "");
        const includeStepDetails = url.searchParams.get("includeStepDetails") === "1";
        const rawSegment = url.searchParams.get("rawSegment") === "1";
        const isPrefetch = url.searchParams.get("prefetch") === "1";
        if (
          !isPrefetch &&
          detailId.startsWith("antigravity:") &&
          typeof sessionCtl.refreshAntigravityInteraction === "function" &&
          (typeof sessionCtl.shouldAwaitAntigravityInteraction !== "function" ||
            sessionCtl.shouldAwaitAntigravityInteraction(detailId))
        ) {
          await Promise.race([
            sessionCtl.refreshAntigravityInteraction(detailId),
            new Promise((resolve) => setTimeout(resolve, 250)),
          ]).catch(() => {});
        }
        const detail = sessionCtl.getSessionDetail(detailId, { before, limit, version, includeStepDetails, rawSegment });
        const detailVer = String(detail?.version || detail?.session?.version || "").trim();
        const etag = detailVer ? `"${detailVer}"` : "";
        if (ifNoneMatch && !before && !includeStepDetails && (detail?.unchanged || (etag && etagMatchesHeader(ifNoneMatch, etag)))) {
          sendNotModified(res, etag || ifNoneMatch, SECURITY_HEADERS);
          return true;
        }
        const respHeaders = etag ? { ...SECURITY_HEADERS, ETag: etag, "Cache-Control": "no-cache" } : SECURITY_HEADERS;
        sendJson(res, 200, { ok: true, ...detail }, respHeaders);
        return true;
      }
      await sessionCtl.ensureFreshLiveStatuses?.({ maxWaitMs: 400 });
      const listing = sessionCtl.listSessions(buildSessionListQuery(url.searchParams));
      const listEtag = computeSessionsListEtag(listing, effectiveCapabilities, config.state.serverName);
      if (ifNoneMatch && etagMatchesHeader(ifNoneMatch, listEtag)) {
        sendNotModified(res, listEtag, SECURITY_HEADERS);
        return true;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          serverName: config.state.serverName,
          capabilities: effectiveCapabilities,
          ...listing,
        },
        { ...SECURITY_HEADERS, ETag: listEtag, "Cache-Control": "no-cache" }
      );
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/projects") {
      const engineFilters = parseSessionFilterValues(url.searchParams.getAll("engine"), { splitComma: true });
      const listing = sessionCtl.listSessions({
        view: "recent",
        limit: 1,
        engineFilter: engineFilters[0] || "all",
        engineFilters,
      });
      const projects = listing.projects || [];
      sendJson(res, 200, { ok: true, count: projects.length, projects }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/projects/create") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.createProject({
          project: body.project || body.name || "",
          name: body.name || "",
          path: body.path || "",
          parent_dir: body.parent_dir || body.parentDir || "",
          git_init: body.git_init !== undefined ? Boolean(body.git_init) : body.gitInit !== false,
          engines: Array.isArray(body.engines) ? body.engines : undefined,
        });
        await audit.record({ tool: "ui_project_create", project: result.project?.name || "", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "创建失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/attachments/upload") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(res, 403, { ok: false, error: "Agent dispatch is disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        const ctype = String(req.headers["content-type"] || "").toLowerCase();
        let sessionId = String(url.searchParams.get("sessionId") || req.headers["x-session-id"] || "").trim();
        let clientCwd = String(url.searchParams.get("cwd") || "").trim();
        if (!clientCwd && req.headers["x-workspace-cwd"]) {
          try {
            clientCwd = decodeURIComponent(String(req.headers["x-workspace-cwd"])).trim();
          } catch {
            clientCwd = String(req.headers["x-workspace-cwd"]).trim();
          }
        }
        let fileName = String(url.searchParams.get("name") || "").trim();
        if (!fileName && req.headers["x-attachment-name"]) {
          try {
            fileName = decodeURIComponent(String(req.headers["x-attachment-name"]));
          } catch {
            fileName = String(req.headers["x-attachment-name"]);
          }
        }
        let mimeType = String(url.searchParams.get("mime") || ctype || "application/octet-stream").split(";")[0].trim();
        let saved;
        if (ctype.includes("application/json")) {
          const body = await readJsonBody(req, Math.ceil(MAX_JSON_ATTACHMENT_BYTES * 1.4) + 8192);
          sessionId = String(body.sessionId || sessionId || "").trim();
          clientCwd = String(body.cwd || clientCwd || "").trim();
          fileName = String(body.name || fileName || "").trim();
          mimeType = String(body.mimeType || mimeType || "application/octet-stream").trim();
          const b64 = String(body.dataBase64 || "").replace(/^data:[^;]+;base64,/, "");
          if (!b64) {
            sendJson(res, 400, { ok: false, error: "Missing attachment content" }, SECURITY_HEADERS);
            return true;
          }
          const workspaceDir = await resolveUploadWorkspaceDir({ sessionId, clientCwd });
          saved = await attachmentStore.saveAttachment({
            sessionId,
            workspaceDir,
            name: fileName,
            mimeType,
            buffer: Buffer.from(b64, "base64"),
          });
        } else {
          const workspaceDir = await resolveUploadWorkspaceDir({ sessionId, clientCwd });
          const contentLength = Number(req.headers["content-length"] || 0);
          saved = await attachmentStore.saveAttachmentStream({
            sessionId,
            workspaceDir,
            name: fileName,
            mimeType,
            stream: req,
            contentLength,
          });
        }
        await audit.record({
          tool: "ui_attachment_upload",
          name: saved.name,
          size: saved.size,
          workspaceDir: saved.workspaceDir || undefined,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(res, 200, { ok: true, attachment: saved }, SECURITY_HEADERS);
      } catch (err) {
        const status = err?.statusCode === 413 || err instanceof RangeError ? 413 : err?.statusCode === 403 ? 403 : 400;
        if (status === 413) {
          try { req.resume(); } catch {}
        }
        sendJson(res, status, { ok: false, error: err?.message || "Attachment upload failed" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/attachments/upload/init") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(res, 403, { ok: false, error: "Agent dispatch is disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        const body = await readJsonBody(req, 64 * 1024);
        const sessionId = String(body.sessionId || url.searchParams.get("sessionId") || "").trim();
        const clientCwd = String(body.cwd || url.searchParams.get("cwd") || "").trim();
        const workspaceDir = await resolveUploadWorkspaceDir({ sessionId, clientCwd });
        const initRes = await attachmentStore.initChunkUpload({
          sessionId,
          workspaceDir,
          name: String(body.name || "").trim(),
          mimeType: String(body.mimeType || "application/octet-stream").trim(),
          totalSize: Number(body.totalSize || 0),
          chunkSize: Number(body.chunkSize || 2 * 1024 * 1024),
          fingerprint: String(body.fingerprint || "").trim(),
        });
        sendJson(res, 200, { ok: true, ...initRes }, SECURITY_HEADERS);
      } catch (err) {
        const status = err?.statusCode === 413 || err instanceof RangeError ? 413 : err?.statusCode === 403 ? 403 : 400;
        sendJson(res, status, { ok: false, error: err?.message || "Chunk upload init failed" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/attachments/upload/chunk") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(res, 403, { ok: false, error: "Agent dispatch is disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        const uploadId = String(url.searchParams.get("uploadId") || req.headers["x-upload-id"] || "").trim();
        const chunkIndex = Number(url.searchParams.get("chunkIndex") ?? req.headers["x-chunk-index"] ?? -1);
        const contentLength = Number(req.headers["content-length"] || 0);
        const savedChunk = await attachmentStore.saveUploadChunk({
          uploadId,
          chunkIndex,
          stream: req,
          contentLength,
        });
        sendJson(res, 200, savedChunk, SECURITY_HEADERS);
      } catch (err) {
        const status =
          err?.statusCode === 413 || err instanceof RangeError
            ? 413
            : err?.statusCode === 404
              ? 404
              : err?.statusCode === 403
                ? 403
                : 400;
        if (status === 413) {
          try { req.resume(); } catch {}
        }
        sendJson(res, status, { ok: false, error: err?.message || "Chunk upload failed" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/attachments/upload/complete") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(res, 403, { ok: false, error: "Agent dispatch is disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        const body = await readJsonBody(req, 64 * 1024);
        const uploadId = String(body.uploadId || "").trim();
        const sessionId = String(body.sessionId || "").trim();
        const clientCwd = String(body.cwd || "").trim();
        const workspaceDir = clientCwd ? await resolveUploadWorkspaceDir({ sessionId, clientCwd }) : "";
        const saved = await attachmentStore.completeChunkUpload({
          uploadId,
          sessionId,
          workspaceDir,
        });
        await audit.record({
          tool: "ui_attachment_upload",
          name: saved.name,
          size: saved.size,
          workspaceDir: saved.workspaceDir || undefined,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(res, 200, { ok: true, attachment: saved }, SECURITY_HEADERS);
      } catch (err) {
        const status =
          err?.statusCode === 413 || err instanceof RangeError
            ? 413
            : err?.statusCode === 404
              ? 404
              : err?.statusCode === 403
                ? 403
                : 400;
        sendJson(res, status, { ok: false, error: err?.message || "Chunk upload complete failed" }, SECURITY_HEADERS);
      }
      return true;
    }

    if ((req.method === "GET" || req.method === "HEAD") && pathname === "/api/ui/attachments/file") {
      try {
        const id = String(url.searchParams.get("id") || "").trim();
        const extraWorkspaceDirs = [];
        const rawCwdHint = String(url.searchParams.get("cwd") || "").trim();
        if (rawCwdHint) {
          const resolvedHint = await config.resolveAllowedPath(rawCwdHint, { mustExist: true, accessMode: "read" }).catch(() => "");
          if (resolvedHint) extraWorkspaceDirs.push(resolvedHint);
        }
        const rec = await attachmentStore.getAttachment(id, { extraWorkspaceDirs });
        if (!rec) {
          sendJson(res, 404, { ok: false, error: "Attachment not found" }, SECURITY_HEADERS);
          return true;
        }
        const st = await stat(rec.path);
        let effectiveMime = String(rec.mimeType || "").split(";")[0].trim().toLowerCase();
        if (!isSafeInlinePreviewMime(effectiveMime) && (!effectiveMime || effectiveMime === "application/octet-stream")) {
          const head = await readFileHead(rec.path, 64).catch(() => Buffer.alloc(0));
          const magic = detectMagicBytes(head, path.extname(rec.name || rec.path));
          if (magic?.mime && isSafeInlinePreviewMime(magic.mime)) {
            effectiveMime = magic.mime;
          }
        }
        const wantDownload = url.searchParams.get("download") === "1";
        const inlineSafe = !wantDownload && isSafeInlinePreviewMime(effectiveMime);
        const baseHeaders = {
          ...SECURITY_HEADERS,
          ...(res._lmcpUiHeaders || {}),
          "Cache-Control": wantDownload ? "no-cache" : "private, max-age=3600",
          "Accept-Ranges": "bytes",
          "Content-Type": inlineSafe ? effectiveMime : "application/octet-stream",
          "Content-Disposition": buildFileContentDisposition(rec.name, inlineSafe),
        };
        const parsedRange = !wantDownload
          ? parseByteRange(req.headers.range, st.size)
          : { kind: "full" };
        if (parsedRange.kind === "unsatisfiable") {
          res.writeHead(416, {
            ...baseHeaders,
            "Content-Range": `bytes */${st.size}`,
            "Content-Length": "0",
          });
          res.end();
          return true;
        }
        const isPartial = parsedRange.kind === "range";
        const start = isPartial ? parsedRange.start : 0;
        const end = isPartial ? parsedRange.end : Math.max(0, st.size - 1);
        const respLen = isPartial ? Math.max(0, end - start + 1) : st.size;
        res.writeHead(isPartial ? 206 : 200, {
          ...baseHeaders,
          "Content-Length": String(respLen),
          ...(isPartial ? { "Content-Range": `bytes ${start}-${end}/${st.size}` } : {}),
        });
        if (req.method === "HEAD" || st.size === 0 || respLen === 0) {
          res.end();
          return true;
        }
        const stream = isPartial
          ? createReadStream(rec.path, { start, end, highWaterMark: 256 * 1024 })
          : createReadStream(rec.path, { highWaterMark: 256 * 1024 });
        const cleanup = () => {
          if (!stream.destroyed) stream.destroy();
        };
        res.once("close", cleanup);
        stream.once("error", () => {
          res.removeListener("close", cleanup);
          try {
            if (!res.headersSent) res.writeHead(500);
            if (!res.writableEnded) res.end();
          } catch {}
        });
        stream.once("end", () => {
          res.removeListener("close", cleanup);
        });
        stream.pipe(res);
      } catch (err) {
        sendJson(res, 404, { ok: false, error: err?.message || "Attachment unavailable" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/create") {
      let dedupKey = "";
      let resolveInflightDedup = null;
      try {
        const body = await readJsonBody(req, 512 * 1024);
        const clientMsgId = extractRequestClientMsgId(body, req);
        if (clientMsgId) {
          const tsNow = now();
          pruneSendIdempotencyCache(tsNow);
          dedupKey = `create::${clientMsgId}`;
          const existing = sendIdempotencyCache.get(dedupKey);
          if (existing && (existing.pending || existing.expiresAt > tsNow)) {
            existing.expiresAt = tsNow + SEND_IDEMPOTENCY_WINDOW_MS;
            if (existing.pending && existing.promise) {
              const awaited = await existing.promise;
              if (awaited && awaited.ok !== false) {
                existing.expiresAt = now() + SEND_IDEMPOTENCY_WINDOW_MS;
                sendJson(res, awaited.statusCode || 200, { ...(awaited.result || {}), deduplicated: true }, SECURITY_HEADERS);
                return true;
              }
            } else if (existing.result) {
              sendJson(res, existing.statusCode || 200, { ...existing.result, deduplicated: true }, SECURITY_HEADERS);
              return true;
            }
          } else {
            const persisted = readPersistedIdempotency(dedupKey, tsNow);
            if (persisted?.result) {
              sendIdempotencyCache.set(dedupKey, {
                pending: false,
                promise: null,
                result: persisted.result,
                statusCode: persisted.statusCode || 200,
                expiresAt: persisted.expiresAt || tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
              });
              sendJson(res, persisted.statusCode || 200, { ...persisted.result, deduplicated: true }, SECURITY_HEADERS);
              return true;
            }
          }
          const inflightPromise = new Promise((resolveFn) => {
            resolveInflightDedup = resolveFn;
          });
          sendIdempotencyCache.set(dedupKey, {
            pending: true,
            promise: inflightPromise,
            result: null,
            statusCode: 200,
            expiresAt: tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
          });
        }
        const verifiedAttachments = await attachmentStore.resolveAttachments(body.attachments);
        const prompt = buildEnhancedPrompt({
          prompt: body.prompt,
          skills: body.skills,
          capabilities: body.capabilities,
          presets: body.presets,
          goalMode: Boolean(body.goalMode),
          attachments: verifiedAttachments,
          snippets: body.snippets,
        });
        const created = await sessionCtl.createNewSession({
          engine: body.engine,
          project: body.project,
          cwd: body.cwd,
          createProject: Boolean(body.createProject ?? body.create_project),
          gitInit: body.gitInit !== false && body.git_init !== false,
          newSession: body.newSession,
          model: body.model ? String(body.model).trim() : "",
          effort: body.effort ? String(body.effort).trim() : "",
          mode: body.mode ? String(body.mode).trim() : "",
          profile: body.profile ? String(body.profile).trim() : "",
          prompt,
        });
        if (dedupKey) {
          const tsDone = now();
          sendIdempotencyCache.set(dedupKey, {
            pending: false,
            promise: null,
            result: created,
            statusCode: 200,
            expiresAt: tsDone + SEND_IDEMPOTENCY_WINDOW_MS,
          });
          persistIdempotency(dedupKey, { statusCode: 200, result: created, tsNow: tsDone });
          resolveInflightDedup?.({ ok: true, statusCode: 200, result: created });
        }
        await audit.record({ tool: "ui_session_create", engine: body.engine || "auto", ok: true, authKind: "ui-session" });
        sendJson(res, 200, created, SECURITY_HEADERS);
      } catch (err) {
        if (dedupKey) {
          sendIdempotencyCache.delete(dedupKey);
          resolveInflightDedup?.({ ok: false, statusCode: 400, result: null });
        }
        sendJson(
          res,
          400,
          {
            ok: false,
            error: err.message || "创建失败",
            ...(err?.issue ? { issue: err.issue } : {}),
            ...(err?.engine ? { engine: err.engine } : {}),
            ...(err?.nextStep ? { nextStep: err.nextStep } : {}),
            ...(err?.quota ? { quota: err.quota } : {}),
          },
          SECURITY_HEADERS
        );
      }
      return true;
    }

    if (req.method === "GET" && pathname.startsWith("/api/ui/handoffs/")) {
      const ref = decodeURIComponent(pathname.slice("/api/ui/handoffs/".length));
      const snap = sessionCtl.readHandoffSnapshot?.(ref) || null;
      if (!snap) {
        sendJson(res, 404, { ok: false, error: "Handoff snapshot not found." }, SECURITY_HEADERS);
        return true;
      }
      sendJson(res, 200, { ok: true, handoff: snap }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/handoff") {
      let dedupKey = "";
      let resolveInflightDedup = null;
      try {
        const body = await readJsonBody(req, 512 * 1024);
        const fromSessionId = String(body.fromSessionId || body.id || "").trim();
        const clientMsgId = extractRequestClientMsgId(body, req);
        if (clientMsgId) {
          const tsNow = now();
          pruneSendIdempotencyCache(tsNow);
          dedupKey = `handoff::${fromSessionId}::${clientMsgId}`;
          const existing = sendIdempotencyCache.get(dedupKey);
          if (existing && (existing.pending || existing.expiresAt > tsNow)) {
            existing.expiresAt = tsNow + SEND_IDEMPOTENCY_WINDOW_MS;
            if (existing.pending && existing.promise) {
              const awaited = await existing.promise;
              if (awaited && awaited.ok !== false) {
                existing.expiresAt = now() + SEND_IDEMPOTENCY_WINDOW_MS;
                sendJson(
                  res,
                  awaited.statusCode || 200,
                  { ...(awaited.result || {}), deduplicated: true },
                  SECURITY_HEADERS
                );
                return true;
              }
            } else if (existing.result) {
              sendJson(
                res,
                existing.statusCode || 200,
                { ...existing.result, deduplicated: true },
                SECURITY_HEADERS
              );
              return true;
            }
          } else {
            const persisted = readPersistedIdempotency(dedupKey, tsNow);
            if (persisted?.result) {
              sendIdempotencyCache.set(dedupKey, {
                pending: false,
                promise: null,
                result: persisted.result,
                statusCode: persisted.statusCode || 200,
                expiresAt: persisted.expiresAt || tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
              });
              sendJson(
                res,
                persisted.statusCode || 200,
                { ...persisted.result, deduplicated: true },
                SECURITY_HEADERS
              );
              return true;
            }
          }
          const inflightPromise = new Promise((resolveFn) => {
            resolveInflightDedup = resolveFn;
          });
          sendIdempotencyCache.set(dedupKey, {
            pending: true,
            promise: inflightPromise,
            result: null,
            statusCode: 200,
            expiresAt: tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
          });
        }
        const verifiedAttachments = await attachmentStore.resolveAttachments(body.attachments);
        const prompt = buildEnhancedPrompt({
          prompt: body.prompt,
          skills: body.skills,
          capabilities: body.capabilities,
          presets: body.presets,
          goalMode: Boolean(body.goalMode),
          attachments: verifiedAttachments,
          snippets: body.snippets,
        });
        const result = await sessionCtl.handoffSession({
          fromSessionId,
          requestId: clientMsgId,
          targetEngine: String(body.targetEngine || body.engine || ""),
          targetModel: body.targetModel || body.model ? String(body.targetModel || body.model).trim() : "",
          targetEffort: body.targetEffort || body.effort ? String(body.targetEffort || body.effort).trim() : "",
          mode: body.mode ? String(body.mode).trim() : "",
          prompt,
        });
        if (dedupKey) {
          const tsDone = now();
          sendIdempotencyCache.set(dedupKey, {
            pending: false,
            promise: null,
            result,
            statusCode: 200,
            expiresAt: tsDone + SEND_IDEMPOTENCY_WINDOW_MS,
          });
          persistIdempotency(dedupKey, { statusCode: 200, result, tsNow: tsDone });
          resolveInflightDedup?.({ ok: true, statusCode: 200, result });
        }
        sendJson(res, 200, result, SECURITY_HEADERS);
        broadcastLiveEvent({
          type: "session_chain_updated",
          chainId: result.chain?.chainId || "",
          prevSessionKey: result.link?.prevSessionKey || fromSessionId,
          nextSessionKey: result.nextSessionKey || "",
          handoffId: result.handoff?.handoffId || "",
          shortId: result.handoff?.shortId || "",
        });
        void Promise.resolve(
          audit.record({
            tool: "ui_session_handoff",
            ok: true,
            targetEngine: result.nextEngine,
            handoffId: result.handoff?.handoffId || "",
            authKind: "ui-session",
          })
        ).catch(() => {});
      } catch (err) {
        if (dedupKey) {
          sendIdempotencyCache.delete(dedupKey);
          resolveInflightDedup?.({ ok: false, statusCode: 400, result: null });
        }
        sendJson(res, 400, { ok: false, error: err.message || "跨引擎交接失败", ...(String(err?.code || "").startsWith("HANDOFF_") ? { code: err.code } : {}) }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/send") {
      let dedupKey = "";
      let resolveInflightDedup = null;
      let rejectInflightDedup = null;
      try {
        const body = await readJsonBody(req, 512 * 1024);
        const sessionId = String(body.id || "").trim();
        const clientMsgId = extractRequestClientMsgId(body, req);
        if (clientMsgId) {
          const tsNow = now();
          pruneSendIdempotencyCache(tsNow);
          dedupKey = `${sessionId}::${clientMsgId}`;
          const existing = sendIdempotencyCache.get(dedupKey);
          if (existing && (existing.pending || existing.expiresAt > tsNow)) {
            existing.expiresAt = tsNow + SEND_IDEMPOTENCY_WINDOW_MS;
            if (existing.pending && existing.promise) {
              const awaited = await existing.promise;
              if (awaited && awaited.ok !== false) {
                existing.expiresAt = now() + SEND_IDEMPOTENCY_WINDOW_MS;
                sendJson(
                  res,
                  awaited.statusCode || 200,
                  { ...(awaited.result || {}), deduplicated: true },
                  SECURITY_HEADERS
                );
                return true;
              }
            } else if (existing.result) {
              sendJson(
                res,
                existing.statusCode || 200,
                { ...existing.result, deduplicated: true },
                SECURITY_HEADERS
              );
              return true;
            }
          } else {
            const persisted = readPersistedIdempotency(dedupKey, tsNow);
            if (persisted?.result) {
              sendIdempotencyCache.set(dedupKey, {
                pending: false,
                promise: null,
                result: persisted.result,
                statusCode: persisted.statusCode || 200,
                expiresAt: persisted.expiresAt || tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
              });
              sendJson(
                res,
                persisted.statusCode || 200,
                { ...persisted.result, deduplicated: true },
                SECURITY_HEADERS
              );
              return true;
            }
          }
          const inflightPromise = new Promise((resolveFn, rejectFn) => {
            resolveInflightDedup = resolveFn;
            rejectInflightDedup = rejectFn;
          });
          // Avoid unhandled rejection if no duplicate waiter attaches.
          inflightPromise.catch(() => {});
          sendIdempotencyCache.set(dedupKey, {
            pending: true,
            promise: inflightPromise,
            result: null,
            statusCode: 200,
            expiresAt: tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
          });
        }

        const verifiedAttachments = await attachmentStore.resolveAttachments(body.attachments);
        const prompt = buildEnhancedPrompt({
          prompt: body.prompt,
          skills: body.skills,
          capabilities: body.capabilities,
          presets: body.presets,
          goalMode: Boolean(body.goalMode),
          attachments: verifiedAttachments,
          snippets: body.snippets,
        });
        const requestedTargetEngine = String(body.targetEngine || "").trim().toLowerCase();
        if (requestedTargetEngine) {
          const curTarget = sessionCtl.resolveSessionTarget(sessionId);
          const curEngine = String(curTarget?.session?.engine || "").trim().toLowerCase();
          if (curEngine && requestedTargetEngine !== curEngine) {
            const hRes = await sessionCtl.handoffSession({
              fromSessionId: sessionId,
              requestId: clientMsgId,
              targetEngine: requestedTargetEngine,
              targetModel: body.model ? String(body.model).trim() : "",
              targetEffort: body.effort ? String(body.effort).trim() : "",
              mode: body.mode ? String(body.mode).trim() : "",
              prompt,
            });
            if (dedupKey) {
              const tsDone = now();
              sendIdempotencyCache.set(dedupKey, {
                pending: false,
                promise: null,
                result: hRes,
                statusCode: 200,
                expiresAt: tsDone + SEND_IDEMPOTENCY_WINDOW_MS,
              });
              persistIdempotency(dedupKey, { statusCode: 200, result: hRes, tsNow: tsDone });
              resolveInflightDedup?.({ ok: true, statusCode: 200, result: hRes });
            }
            sendJson(res, 200, hRes, SECURITY_HEADERS);
            return true;
          }
        }
        const result = await sessionCtl.sendToSession({
          id: sessionId,
          prompt,
          model: body.model ? String(body.model).trim() : "",
          effort: body.effort ? String(body.effort).trim() : "",
          mode: body.mode ? String(body.mode).trim() : "",
          deliveryMode: body.deliveryMode ? String(body.deliveryMode).trim() : body.delivery_mode ? String(body.delivery_mode).trim() : "",
          steer: Boolean(body.steer),
          interrupt: Boolean(body.interrupt),
          forceQueue: Boolean(body.queue),
          rawSegment: Boolean(body.rawSegment),
          clientMsgId,
        });
        if (dedupKey) {
          if (result && result.ok !== false) {
            const tsDone = now();
            sendIdempotencyCache.set(dedupKey, {
              pending: false,
              promise: null,
              result,
              statusCode: 200,
              expiresAt: tsDone + SEND_IDEMPOTENCY_WINDOW_MS,
            });
            persistIdempotency(dedupKey, { statusCode: 200, result, tsNow: tsDone });
            resolveInflightDedup?.({ ok: true, statusCode: 200, result });
          } else {
            sendIdempotencyCache.delete(dedupKey);
            resolveInflightDedup?.({ ok: false, statusCode: 200, result });
          }
        }
        sendJson(res, 200, result, SECURITY_HEADERS);
        void Promise.resolve(
          audit.record({ tool: "ui_session_send", ok: true, queued: Boolean(result.queued), authKind: "ui-session" })
        ).catch(() => {});
        setImmediate(() => {
          try {
            sessionStream.refreshSession?.(sessionId, {
              reason: result?.queued ? "session_queued" : "session_dispatched",
            });
          } catch {}
        });
      } catch (err) {
        if (dedupKey) {
          sendIdempotencyCache.delete(dedupKey);
          rejectInflightDedup?.(err);
        }
        sendJson(
          res,
          400,
          {
            ok: false,
            error: err.message || "发送失败",
            ...(String(err?.code || "").startsWith("HANDOFF_") ? { code: err.code } : {}),
            ...(err?.issue ? { issue: err.issue } : {}),
            ...(err?.engine ? { engine: err.engine } : {}),
            ...(err?.nextStep ? { nextStep: err.nextStep } : {}),
            ...(err?.quota ? { quota: err.quota } : {}),
          },
          SECURITY_HEADERS
        );
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/verify-result") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.reportVerifiedTaskResult({ id: String(body.id || ""), taskId: String(body.taskId || ""), requestId: String(body.requestId || ""), resultText: String(body.resultText || "") });
        let auditFailed = false;
        try {
          await audit.record({ tool: "ui_session_verify_result", ok: true, authKind: "ui-session" });
        } catch {
          auditFailed = true;
        }
        sendJson(res, 200, { ...result, ...(auditFailed ? { auditWarning: true } : {}) }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "结果回报失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/stop") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.stopSession({ id: String(body.id || "") });
        await audit.record({ tool: "ui_session_stop", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "停止失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/permission") {
      let dedupKey = "";
      let resolveInflightDedup = null;
      try {
        const body = await readJsonBody(req);
        const clientMsgId = extractRequestClientMsgId(body, req);
        if (clientMsgId) {
          const tsNow = now();
          pruneSendIdempotencyCache(tsNow);
          dedupKey = `permission::${String(body.id || "").trim()}::${clientMsgId}`;
          const existing = sendIdempotencyCache.get(dedupKey);
          if (existing && (existing.pending || existing.expiresAt > tsNow)) {
            existing.expiresAt = tsNow + SEND_IDEMPOTENCY_WINDOW_MS;
            if (existing.pending && existing.promise) {
              const awaited = await existing.promise;
              if (awaited && awaited.ok !== false) {
                existing.expiresAt = now() + SEND_IDEMPOTENCY_WINDOW_MS;
                sendJson(res, awaited.statusCode || 200, { ...(awaited.result || {}), deduplicated: true }, SECURITY_HEADERS);
                return true;
              }
            } else if (existing.result) {
              sendJson(res, existing.statusCode || 200, { ...existing.result, deduplicated: true }, SECURITY_HEADERS);
              return true;
            }
          } else {
            const persisted = readPersistedIdempotency(dedupKey, tsNow);
            if (persisted?.result) {
              sendIdempotencyCache.set(dedupKey, {
                pending: false,
                promise: null,
                result: persisted.result,
                statusCode: persisted.statusCode || 200,
                expiresAt: persisted.expiresAt || tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
              });
              sendJson(res, persisted.statusCode || 200, { ...persisted.result, deduplicated: true }, SECURITY_HEADERS);
              return true;
            }
          }
          const inflightPromise = new Promise((resolveFn) => {
            resolveInflightDedup = resolveFn;
          });
          sendIdempotencyCache.set(dedupKey, {
            pending: true,
            promise: inflightPromise,
            result: null,
            statusCode: 200,
            expiresAt: tsNow + SEND_IDEMPOTENCY_WINDOW_MS,
          });
        }
        const result = await sessionCtl.respondToPermission({
          id: String(body.id || ""),
          taskId: String(body.taskId || ""),
          requestId: String(body.requestId || ""),
          optionId: String(body.optionId || ""),
          allow: typeof body.allow === "boolean" ? body.allow : undefined,
          cancelled: Boolean(body.cancelled),
          interactionType: String(body.interactionType || ""),
          trajectoryId: String(body.trajectoryId || ""),
          stepIndex: body.stepIndex !== undefined ? Number(body.stepIndex) : undefined,
          scope: String(body.scope || ""),
          userDenyInstruction: String(body.userDenyInstruction || ""),
          absolutePathUri: String(body.absolutePathUri || ""),
          proposedCommandLine: String(body.proposedCommandLine || ""),
          responses: Array.isArray(body.responses) ? body.responses : null,
        });
        if (dedupKey) {
          const tsDone = now();
          sendIdempotencyCache.set(dedupKey, {
            pending: false,
            promise: null,
            result,
            statusCode: 200,
            expiresAt: tsDone + SEND_IDEMPOTENCY_WINDOW_MS,
          });
          persistIdempotency(dedupKey, { statusCode: 200, result, tsNow: tsDone });
          resolveInflightDedup?.({ ok: true, statusCode: 200, result });
        }
        await audit.record({ tool: "ui_session_permission", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        if (dedupKey) {
          sendIdempotencyCache.delete(dedupKey);
          resolveInflightDedup?.({ ok: false, statusCode: 400, result: null });
        }
        sendJson(res, 400, { ok: false, error: err.message || "审批失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/antigravity/permissions") {
      try {
        const result = await sessionCtl.getAntigravityPermissionSettings();
        sendJson(res, 200, { ok: true, ...result }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || "读取权限档位失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/antigravity/permissions") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.updateAntigravityPermissionSettings({
          preset: String(body.preset || ""),
        });
        await audit.record({ tool: "ui_antigravity_permission_preset", preset: result.preset || "", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "更新权限档位失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/sessions/bg-task-log") {
      try {
        const sessionId = String(url.searchParams.get("sessionId") || "").trim();
        const taskId = String(url.searchParams.get("taskId") || "").trim();
        const lines = Number(url.searchParams.get("lines") || 80);
        const result = readAntigravityBgTaskLogTail(sessionId, taskId, {
          homeDir: homeDir || os.homedir(),
          lines,
        });
        if (!result.ok) {
          sendJson(res, result.status || 400, { ok: false, error: result.error || "Invalid request" }, SECURITY_HEADERS);
          return true;
        }
        sendJson(res, 200, result, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || "Failed to read background task log" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/sessions/permission-mode") {
      try {
        const id = String(url.searchParams.get("id") || "").trim();
        const engine = String(url.searchParams.get("engine") || "").trim();
        const result = await sessionCtl.getPermissionMode({ id, engine });
        sendJson(res, 200, { ok: true, ...result }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || "读取权限模式失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/permission-mode") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.setPermissionMode({
          id: String(body.id || ""),
          engine: String(body.engine || ""),
          mode: String(body.mode || ""),
        });
        await audit.record({
          tool: "ui_session_permission_mode",
          engine: result.engine || "",
          mode: result.mode || "",
          ok: true,
          authKind: "ui-session",
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "更新权限模式失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/preferences") {
      sendJson(
        res,
        200,
        {
          ok: true,
          runningSendMode: sessionCtl.getRunningSendMode?.() || config.state.runningSendMode || "steer",
          agentIdleStopMinutes: Number(sessionCtl.getAgentIdleStopMinutes?.() ?? config.state.agentIdleStopMinutes ?? 0) || 0,
        },
        SECURITY_HEADERS
      );
      return true;
    }

    if ((req.method === "POST" || req.method === "PUT") && pathname === "/api/ui/preferences") {
      try {
        const body = await readJsonBody(req);
        let result = {
          ok: true,
          runningSendMode: sessionCtl.getRunningSendMode?.() || config.state.runningSendMode || "steer",
          agentIdleStopMinutes: Number(sessionCtl.getAgentIdleStopMinutes?.() ?? config.state.agentIdleStopMinutes ?? 0) || 0,
        };
        if (body.runningSendMode !== undefined) {
          sessionCtl.setRunningSendMode(body.runningSendMode);
        }
        if (body.agentIdleStopMinutes !== undefined && typeof sessionCtl.setAgentIdleStopMinutes === "function") {
          sessionCtl.setAgentIdleStopMinutes(body.agentIdleStopMinutes);
        }
        result = {
          ok: true,
          runningSendMode: sessionCtl.getRunningSendMode?.() || config.state.runningSendMode || "steer",
          agentIdleStopMinutes: Number(sessionCtl.getAgentIdleStopMinutes?.() ?? config.state.agentIdleStopMinutes ?? 0) || 0,
        };
        await audit.record({
          tool: "ui_preferences_update",
          runningSendMode: result.runningSendMode,
          agentIdleStopMinutes: result.agentIdleStopMinutes,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "保存偏好失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/queue/steer") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.steerQueuedItem({
          id: String(body.id || ""),
          entryId: String(body.entryId || ""),
        });
        await audit.record({
          tool: "ui_session_queue_steer",
          ok: Boolean(result?.ok),
          restored: Boolean(result?.restored),
          authKind: "ui-session",
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "引导排队消息失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/queue/remove") {
      try {
        const body = await readJsonBody(req);
        const result = sessionCtl.removeQueuedItem({
          id: String(body.id || ""),
          entryId: String(body.entryId || ""),
        });
        await audit.record({
          tool: "ui_session_queue_remove",
          ok: Boolean(result?.ok),
          authKind: "ui-session",
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "撤回排队消息失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/clear-queue") {
      try {
        const body = await readJsonBody(req);
        const result = sessionCtl.clearQueue(String(body.id || ""));
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "清空失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/rename") {
      try {
        const body = await readJsonBody(req);
        const result = sessionCtl.renameSession(String(body.id || ""), body.title);
        await audit.record({ tool: "ui_session_rename", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "重命名失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/pin") {
      try {
        const body = await readJsonBody(req);
        const rawScope = body.scope ?? body.pinScope ?? "";
        const hasPinned = Object.prototype.hasOwnProperty.call(body, "pinned");
        const result = sessionCtl.setSessionPinned(
          String(body.id || ""),
          hasPinned ? body.pinned : rawScope,
          rawScope
        );
        await audit.record({ tool: "ui_session_pin", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "置顶操作失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/archive") {
      try {
        const body = await readJsonBody(req);
        const result = sessionCtl.setSessionArchived(String(body.id || ""), body.archived);
        await audit.record({ tool: "ui_session_archive", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "归档操作失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/shares") {
      const filterSessionId = String(url.searchParams.get("sessionId") || "").trim();
      const privacyBlocked = (await getBotStore()).hasPendingMemoryPrivacy();
      const publicOrigin = auth.publicOrigin(req);
      const shares = shareStore.listShares({ sessionId: filterSessionId }).map((item) => ({
        ...item,
        url: `${publicOrigin}${item.path}`,
      }));
      const stats = shareStore.getStats();
      sendJson(
        res,
        200,
        {
          ok: true,
          enabled: config.state.allowPublicShare !== false,
          publicSharingBlocked: privacyBlocked,
          ...(privacyBlocked ? { code: "BOT_PRIVACY_PENDING", recoveryPath: "/api/ui/bots/privacy" } : {}),
          activeCount: stats.activeCount,
          totalBlobBytes: stats.totalBlobBytes,
          maxSnapshotBytes: stats.maxSnapshotBytes,
          shares,
        },
        SECURITY_HEADERS
      );
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shares") {
      if (config.state.allowPublicShare === false) {
        sendJson(
          res,
          403,
          { ok: false, code: "PUBLIC_SHARE_DISABLED", error: "Public sharing is disabled in desktop settings." },
          SECURITY_HEADERS
        );
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const sid = String(body.sessionId || "").trim();
        const detail = await loadSessionForShare(sid);
        if (!detail) {
          sendJson(res, 404, { ok: false, error: "Session not found" }, SECURITY_HEADERS);
          return true;
        }
        const meta = await shareStore.createShare({
          sessionId: sid,
          mode: body.mode,
          ttlKey: body.ttlKey,
          allowDownload: body.allowDownload !== false,
          detail,
          attachmentStore,
        });
        const publicOrigin = auth.publicOrigin(req);
        await audit.record({
          tool: "ui_share_create",
          shareId: meta.shareId,
          mode: meta.mode,
          ttlKey: meta.ttlKey,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(
          res,
          200,
          { ok: true, share: { ...meta, url: `${publicOrigin}${meta.path}` } },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, err?.code === "BOT_PRIVACY_PENDING" ? 409 : 400, { ok: false, ...(err?.code ? { code: err.code } : {}), error: err?.message || "Failed to create share", ...(err?.code === "BOT_PRIVACY_PENDING" ? { recoveryPath: "/api/ui/bots/privacy" } : {}) }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shares/refresh") {
      if (config.state.allowPublicShare === false) {
        sendJson(
          res,
          403,
          { ok: false, code: "PUBLIC_SHARE_DISABLED", error: "Public sharing is disabled in desktop settings." },
          SECURITY_HEADERS
        );
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const shareId = String(body.shareId || "").trim();
        const existing = shareStore.listShares().find((s) => s.shareId === shareId);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: "Share not found" }, SECURITY_HEADERS);
          return true;
        }
        const shareDetail = await loadSessionForShare(existing.sessionId);
        if (!shareDetail) throw new Error("Session not found.");
        const detail = body.refreshSnapshot === false ? null : shareDetail;
        const meta = await shareStore.refreshShare(shareId, {
          detail,
          mode: body.mode,
          ttlKey: body.ttlKey,
          allowDownload: body.allowDownload,
          attachmentStore,
        });
        const publicOrigin = auth.publicOrigin(req);
        await audit.record({ tool: "ui_share_refresh", shareId: meta.shareId, ok: true, authKind: "ui-session" });
        sendJson(
          res,
          200,
          { ok: true, share: { ...meta, url: `${publicOrigin}${meta.path}` } },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, err?.code === "BOT_PRIVACY_PENDING" ? 409 : 400, { ok: false, ...(err?.code ? { code: err.code } : {}), error: err?.message || "Failed to refresh share", ...(err?.code === "BOT_PRIVACY_PENDING" ? { recoveryPath: "/api/ui/bots/privacy" } : {}) }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shares/settings") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      try {
        const body = await readJsonBody(req);
        if (typeof body?.allowPublicShare !== "boolean") {
          sendJson(res, 400, { ok: false, error: "allowPublicShare must be a boolean." }, SECURITY_HEADERS);
          return true;
        }
        const enabled = body.allowPublicShare;
        config.state.allowPublicShare = enabled;

        // Persist ALLOW_PUBLIC_SHARE=1|0 to env file when present
        const envFile = String(config.state.envFilePath || "").trim();
        if (envFile) {
          try {
            const existingEnv = await readFile(envFile, "utf8");
            const eol = existingEnv.includes("\r\n") ? "\r\n" : "\n";
            const lines = existingEnv.split(/\r?\n/);
            let replaced = false;
            const nextLines = lines.map((line) => {
              if (/^\s*ALLOW_PUBLIC_SHARE\s*=/.test(line)) {
                replaced = true;
                return `ALLOW_PUBLIC_SHARE=${enabled ? "1" : "0"}`;
              }
              return line;
            });
            if (!replaced) {
              if (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
                nextLines.splice(nextLines.length - 1, 0, `ALLOW_PUBLIC_SHARE=${enabled ? "1" : "0"}`);
              } else {
                nextLines.push(`ALLOW_PUBLIC_SHARE=${enabled ? "1" : "0"}`);
              }
            }
            const tmpEnv = `${envFile}.${process.pid}.${randomUUID()}.tmp`;
            await writeFile(tmpEnv, nextLines.join(eol), { encoding: "utf8", mode: 0o600 });
            await rename(tmpEnv, envFile);
            await chmod(envFile, 0o600).catch(() => {});
          } catch (err) {
            if (err?.code !== "ENOENT") throw err;
          }
        }

        // Sync existing desktop-settings.json so Desktop picks up changes immediately via mtime
        const artifactDir = String(config.state.artifactDir || "").trim();
        if (artifactDir) {
          const settingsFile = path.join(artifactDir, "desktop-settings.json");
          try {
            const rawSettings = await readFile(settingsFile, "utf8");
            const parsed = JSON.parse(rawSettings);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsed.allowPublicShare = enabled;
              const tmpSettings = `${settingsFile}.${process.pid}.${randomUUID()}.tmp`;
              await writeFile(tmpSettings, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
              await rename(tmpSettings, settingsFile);
            }
          } catch (err) {
            if (err?.code !== "ENOENT") throw err;
          }
        }

        const stats = shareStore.getStats();
        await audit.record({ tool: "ui_share_settings", enabled, ok: true, authKind: "ui-session" });
        sendJson(res, 200, { ok: true, enabled, activeCount: stats.activeCount }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || "Failed to update share settings" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (
      pathname === "/api/ui/remote-desktop/status" ||
      pathname === "/api/ui/remote-desktop/enable" ||
      pathname === "/api/ui/remote-desktop/disable" ||
      pathname === "/api/ui/remote-desktop/uninstall"
    ) {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      if (req.method === "GET" && pathname === "/api/ui/remote-desktop/status") {
        sendJson(res, 200, { ok: true, remoteDesktop: tailremoteManager.getStatus() }, SECURITY_HEADERS);
        return true;
      }
      if (req.method === "POST" && pathname === "/api/ui/remote-desktop/enable") {
        try {
          const status = await tailremoteManager.enable();
          await audit.record({ tool: "ui_remote_desktop_enable", ok: true, authKind: "ui-session" });
          sendJson(res, 200, { ok: true, remoteDesktop: status }, SECURITY_HEADERS);
        } catch (err) {
          const msg = redactSensitiveText(err?.message || "Failed to enable TailRemote.");
          await audit.record({ tool: "ui_remote_desktop_enable", ok: false, errorCode: err?.code || "ENABLE_FAILED", authKind: "ui-session" });
          const httpCode = err?.code === "UNSUPPORTED_PLATFORM" || err?.code === "LINUX_WAYLAND_REQUIRED" ? 400 : 500;
          sendJson(
            res,
            httpCode,
            { ok: false, code: err?.code || "ENABLE_FAILED", error: msg, remoteDesktop: tailremoteManager.getStatus() },
            SECURITY_HEADERS
          );
        }
        return true;
      }
      if (req.method === "POST" && pathname === "/api/ui/remote-desktop/disable") {
        try {
          const status = await tailremoteManager.disable();
          await audit.record({ tool: "ui_remote_desktop_disable", ok: true, authKind: "ui-session" });
          sendJson(res, 200, { ok: true, remoteDesktop: status }, SECURITY_HEADERS);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: redactSensitiveText(err?.message || "Failed to disable TailRemote.") }, SECURITY_HEADERS);
        }
        return true;
      }
      if (req.method === "POST" && pathname === "/api/ui/remote-desktop/uninstall") {
        try {
          const status = await tailremoteManager.uninstall();
          await audit.record({ tool: "ui_remote_desktop_uninstall", ok: true, authKind: "ui-session" });
          sendJson(res, 200, { ok: true, remoteDesktop: status }, SECURITY_HEADERS);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: redactSensitiveText(err?.message || "Failed to remove TailRemote.") }, SECURITY_HEADERS);
        }
        return true;
      }
      sendJson(res, 405, { ok: false, error: "Method not allowed." }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shares/revoke") {
      try {
        const body = await readJsonBody(req);
        if (body.all === true) {
          if (!isOwner) {
            sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
            return true;
          }
          const result = shareStore.revokeAllShares();
          await audit.record({ tool: "ui_share_revoke_all", ...result, ok: true, authKind: "ui-session" });
          sendJson(res, 200, { ok: true, ...result }, SECURITY_HEADERS);
        } else {
          const result = shareStore.revokeShare(String(body.shareId || ""));
          await audit.record({ tool: "ui_share_revoke", ...result, ok: true, authKind: "ui-session" });
          sendJson(res, 200, { ok: true, ...result }, SECURITY_HEADERS);
        }
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || "Failed to revoke share" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/file-shares") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      const publicOrigin = auth.publicOrigin(req);
      const shares = fileShareStore.listShares().map((item) => ({
        ...item,
        url: `${publicOrigin}${item.path}`,
      }));
      const stats = fileShareStore.getStats();
      sendJson(
        res,
        200,
        {
          ok: true,
          enabled: config.state.allowPublicShare !== false,
          activeCount: stats.activeCount,
          maxActive: stats.maxActive,
          shares,
        },
        SECURITY_HEADERS
      );
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/file-shares") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      if (config.state.allowPublicShare === false) {
        sendJson(
          res,
          403,
          { ok: false, code: "PUBLIC_SHARE_DISABLED", error: "Public sharing is disabled in desktop settings." },
          SECURITY_HEADERS
        );
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const item = await fileShareStore.createShare({
          filePath: body.filePath,
          ttlMinutes: body.ttlMinutes,
          ttlKey: body.ttlKey,
          maxDownloads: body.maxDownloads,
        });
        const publicOrigin = auth.publicOrigin(req);
        const shareUrl = `${publicOrigin}${item.path}`;
        await audit.record({
          tool: "ui_file_share_create",
          shareId: item.shareId,
          name: item.name,
          size: item.size,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(
          res,
          200,
          {
            ok: true,
            share: { ...item, url: shareUrl },
            url: shareUrl,
            qrSvg: renderQrSvg(shareUrl, { size: 160 }),
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || "Failed to create temporary file share" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/file-shares/extend") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const idOrToken = String(body.shareId || body.token || "").trim();
        const updated = fileShareStore.extendShare(idOrToken, {
          addMinutes: body.addMinutes,
          ttlMinutes: body.ttlMinutes,
          ttlKey: body.ttlKey,
        });
        if (!updated) {
          sendJson(res, 404, { ok: false, error: "Temporary file share not found" }, SECURITY_HEADERS);
          return true;
        }
        const publicOrigin = auth.publicOrigin(req);
        await audit.record({ tool: "ui_file_share_extend", shareId: updated.shareId, ok: true, authKind: "ui-session" });
        sendJson(
          res,
          200,
          { ok: true, share: { ...updated, url: `${publicOrigin}${updated.path}` } },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || "Failed to extend TTL" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/file-shares/revoke") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      try {
        const body = await readJsonBody(req);
        if (body.all === true) {
          const result = fileShareStore.revokeAllShares();
          await audit.record({ tool: "ui_file_share_revoke_all", ...result, ok: true, authKind: "ui-session" });
          sendJson(res, 200, { ok: true, ...result }, SECURITY_HEADERS);
        } else {
          const result = fileShareStore.revokeShare(String(body.shareId || body.token || ""));
          await audit.record({ tool: "ui_file_share_revoke", ...result, ok: true, authKind: "ui-session" });
          sendJson(res, 200, { ok: true, ...result }, SECURITY_HEADERS);
        }
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || "Failed to revoke temporary file share" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/oauth/grants") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      const includeRevoked = url.searchParams.get("includeRevoked") !== "0";
      const grants = typeof auth.listOAuthGrants === "function" ? auth.listOAuthGrants({ includeRevoked }) : [];
      const activeCount = grants.filter((item) => item.status === "active").length;
      sendJson(res, 200, { ok: true, activeCount, grants }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/oauth/grants/revoke") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      try {
        const body = await readJsonBody(req);
        if (body.all === true) {
          const result = auth.revokeAllOAuthGrants();
          await audit.record({ tool: "ui_oauth_grant_revoke_all", ...result, ok: true, authKind: "ui-session" });
          sendJson(res, 200, result, SECURITY_HEADERS);
        } else if (body.clientId) {
          const result = auth.revokeOAuthClient(String(body.clientId));
          await audit.record({ tool: "ui_oauth_grant_revoke_client", ...result, ok: true, authKind: "ui-session" });
          sendJson(res, 200, result, SECURITY_HEADERS);
        } else if (body.grantId) {
          const result = auth.revokeOAuthGrant(String(body.grantId));
          await audit.record({ tool: "ui_oauth_grant_revoke", ...result, ok: true, authKind: "ui-session" });
          sendJson(res, 200, result, SECURITY_HEADERS);
        } else {
          sendJson(res, 400, { ok: false, error: "grantId, clientId, or all=true is required." }, SECURITY_HEADERS);
        }
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || "Failed to revoke OAuth grant" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/file-shares/qr") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      const shareId = String(url.searchParams.get("shareId") || url.searchParams.get("token") || "").trim();
      const item = fileShareStore.getOwnerShare(shareId);
      if (!item) {
        sendJson(res, 404, { ok: false, error: "Temporary file share not found" }, SECURITY_HEADERS);
        return true;
      }
      const publicOrigin = auth.publicOrigin(req);
      const shareUrl = `${publicOrigin}${item.path}`;
      sendJson(
        res,
        200,
        { ok: true, shareId: item.shareId, url: shareUrl, svg: renderQrSvg(shareUrl, { size: 160 }) },
        SECURITY_HEADERS
      );
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/shares/export") {
      try {
        if ((await getBotStore()).hasPendingMemoryPrivacy()) {
          const error = new Error("Public sharing is paused until the private Bot memory session is identified. Open Bot privacy recovery to retry.");
          error.code = "BOT_PRIVACY_PENDING";
          throw error;
        }
        const shareId = String(url.searchParams.get("shareId") || "").trim();
        const sid = String(url.searchParams.get("sessionId") || "").trim();
        const explicitLang = url.searchParams.get("lang") || "";
        const { lang } = detectAuthPageLanguage(req, explicitLang, config.state.uiLanguage || "auto");
        let exported = null;
        if (shareId) {
          exported = await shareStore.exportOfflineHtmlByShareId(shareId, { lang, authorizeSession: authorizeSharedSession });
        } else if (sid) {
          const detail = await loadSessionForShare(sid);
          if (detail) {
            exported = await shareStore.exportOfflineHtmlDirect({ detail, attachmentStore, lang });
          }
        }
        if (!exported) {
          sendJson(res, 404, { ok: false, error: "Share or session not found" }, SECURITY_HEADERS);
          return true;
        }
        const buf = Buffer.from(exported.html, "utf8");
        const safeAscii = exported.filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          ...(res._lmcpUiHeaders || {}),
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(buf.length),
          "Content-Disposition": `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(exported.filename)}`,
          "Cache-Control": "no-store",
        });
        res.end(buf);
      } catch (err) {
        sendJson(res, err?.code === "BOT_PRIVACY_PENDING" ? 409 : 400, { ok: false, ...(err?.code ? { code: err.code } : {}), error: err?.message || "Failed to export HTML", ...(err?.code === "BOT_PRIVACY_PENDING" ? { recoveryPath: "/api/ui/bots/privacy" } : {}) }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/skills") {
      const skills = listEnabledSkills();
      sendJson(res, 200, { ok: true, count: skills.length, skills }, SECURITY_HEADERS);
      return true;
    }

    // 3. Workspace files preview, edit, download & git diff
    if (req.method === "GET" && pathname === "/api/ui/workspace/files") {
      try {
        const rawCwd = String(url.searchParams.get("cwd") || "").trim();
        const rawSub = String(url.searchParams.get("sub") || "").trim();
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: "Missing cwd" }, SECURITY_HEADERS);
          return true;
        }
        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "read" });
        const targetDir = rawSub
          ? await config.resolveAllowedPath(path.resolve(rootDir, rawSub), { mustExist: true, accessMode: "read" })
          : rootDir;
        if (!isPathInside(rootDir, targetDir)) {
          sendJson(res, 403, { ok: false, error: "Subpath escapes project root" }, SECURITY_HEADERS);
          return true;
        }
        const dirents = await readdir(targetDir, { withFileTypes: true });
        const filtered = [];
        for (const d of dirents) {
          if (d.name === ".env" || d.name.startsWith(".env.")) continue;
          filtered.push({ d, isDir: d.isDirectory() });
        }
        filtered.sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.d.name.localeCompare(b.d.name, undefined, { sensitivity: "base" });
        });
        const totalEntries = filtered.length;
        const visibleSlice = filtered.slice(0, 500);
        const visibleEntries = new Array(visibleSlice.length);
        await runWithConcurrency(visibleSlice, 24, async ({ d, isDir }, idx) => {
          const full = path.join(targetDir, d.name);
          const rel = path.relative(rootDir, full).replace(/\\/g, "/");
          let size = 0;
          let mtimeMs = 0;
          try {
            const st = await stat(full);
            size = st.size;
            mtimeMs = st.mtimeMs;
          } catch {}
          visibleEntries[idx] = {
            name: d.name,
            path: full,
            relPath: rel,
            kind: isDir ? "dir" : "file",
            size,
            mtimeMs,
          };
        });
        const { classifyWorkspaceMedia } = await getMediaPreview();
        await runWithConcurrency(visibleEntries, 16, async (ent) => {
          if (!ent || ent.kind !== "file") return;
          const extMedia = classifyWorkspaceMedia(ent.name);
          const needSniff =
            (AMBIGUOUS_MPEG_TS_EXTS.has(extMedia.ext) && ent.size >= 189) ||
            extMedia.category !== "other";
          if (!needSniff) return;
          try {
            const sniff = await sniffWorkspaceFile(ent.path, {
              size: ent.size,
              maxBytes: MAGIC_SNIFF_BYTES,
            });
            if (
              sniff.category === "image" ||
              sniff.category === "video" ||
              sniff.category === "audio" ||
              sniff.category === "unsupported_media"
            ) {
              ent.mediaKind = sniff.category;
            }
          } catch {
            if (extMedia.category !== "other") {
              ent.mediaKind = extMedia.category;
            }
          }
        });
        const relPath = path.relative(rootDir, targetDir).replace(/\\/g, "/");
        sendJson(
          res,
          200,
          {
            ok: true,
            cwd: rootDir,
            currentDir: targetDir,
            relPath,
            entries: visibleEntries,
            totalEntries,
            truncated: totalEntries > visibleEntries.length,
            writable: Boolean(effectiveCapabilities.writes),
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to list files" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/workspace/file") {
      try {
        const rawPath = String(url.searchParams.get("path") || "").trim();
        const rawCwd = String(url.searchParams.get("cwd") || "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "Missing path" }, SECURITY_HEADERS);
          return true;
        }
        const { resolveWorkspaceOrSessionMediaPath, resolveWorkspaceMediaDescriptor } = await getMediaPreview();
        const realPath = await resolveWorkspaceOrSessionMediaPath(config, rawPath, { cwd: rawCwd });
        const st = await stat(realPath);
        if (!st.isFile()) {
          sendJson(res, 400, { ok: false, error: "Target is not a file" }, SECURITY_HEADERS);
          return true;
        }
        const name = path.basename(realPath);
        const ext = path.extname(realPath).toLowerCase();
        const { descriptor: mediaDesc, sniff } = await resolveWorkspaceMediaDescriptor({
          realPath,
          name,
          st,
          maxTextPreviewBytes: MAX_TEXT_PREVIEW_BYTES,
        });
        if (mediaDesc) {
          sendJson(res, 200, mediaDesc, SECURITY_HEADERS);
          return true;
        }
        const downloadUrl = `/api/ui/workspace/file-raw?path=${encodeURIComponent(realPath)}&mode=raw&download=1`;
        const routeKind = sniff.isSvgText
          ? "svg"
          : ext === ".svg" || sniff.downgradedFrom || AMBIGUOUS_MPEG_TS_EXTS.has(ext)
            ? "text"
            : undefined;
        const canWrite = Boolean(effectiveCapabilities.writes);
        const fullPreviewAllowed = st.size <= MAX_TEXT_PREVIEW_BYTES;

        const wantFull = /^(?:1|true)$/i.test(String(url.searchParams.get("full") || ""));
        const windowedFlag = /^(?:1|true)$/i.test(String(url.searchParams.get("windowed") || ""));
        const preferFullVisual = /^(?:1|true)$/i.test(String(url.searchParams.get("preferFullVisual") || ""));
        const alignParam = String(url.searchParams.get("align") || "").trim().toLowerCase();
        const alignFunction = alignParam ? alignParam !== "0" && alignParam !== "false" && alignParam !== "none" : true;
        const rawLine = Number(url.searchParams.get("line") || 0);
        const rawStartLine = Number(url.searchParams.get("startLine") || 0);
        const rawEndLine = Number(url.searchParams.get("endLine") || 0);
        const rawMaxLines = Number(url.searchParams.get("maxLines") || 0);
        const lineNum = Number.isFinite(rawLine) && rawLine > 0 ? Math.floor(rawLine) : 0;
        const startLineNum = Number.isFinite(rawStartLine) && rawStartLine > 0 ? Math.floor(rawStartLine) : 0;
        const endLineNum = Number.isFinite(rawEndLine) && rawEndLine > 0 ? Math.floor(rawEndLine) : 0;
        const maxLinesNum = Number.isFinite(rawMaxLines) && rawMaxLines > 0 ? Math.floor(rawMaxLines) : DEFAULT_WINDOW_LINES;

        const hasExplicitRange = startLineNum > 0 || lineNum > 0;
        const isVisualTextExt = sniff.isSvgText || VISUAL_PREVIEW_TEXT_EXTS.has(ext);
        const skipWindowForVisual = preferFullVisual && !hasExplicitRange && isVisualTextExt && fullPreviewAllowed;
        const useWindow = !wantFull && !skipWindowForVisual && (windowedFlag || hasExplicitRange);

        let knownTotalLines = null;
        let prefetchedFullContent = null;
        if (useWindow) {
          const win = await readWorkspaceTextWindow(realPath, {
            fileSize: st.size,
            encoding: sniff.encoding,
            fileExt: ext,
            startLine: startLineNum,
            endLine: startLineNum > 0 ? endLineNum : 0,
            line: lineNum,
            highlightEndLine: lineNum > 0 ? endLineNum : 0,
            maxLines: maxLinesNum,
            alignFunction,
          });
          if (win.hasBinaryBytes) {
            sendJson(
              res,
              200,
              {
                ok: true,
                kind: "download",
                reason: "binary",
                name,
                path: realPath,
                size: st.size,
                mtimeMs: st.mtimeMs,
                downloadUrl,
              },
              SECURITY_HEADERS
            );
            return true;
          }

          const fitsFullInWindow =
            startLineNum === 0 &&
            fullPreviewAllowed &&
            st.size <= MAX_WINDOW_BYTES &&
            !win.lineTruncated &&
            !win.truncatedByBytes &&
            win.totalLines !== null &&
            win.totalLines <= maxLinesNum;

          if (!fitsFullInWindow) {
            sendJson(
              res,
              200,
              {
                ok: true,
                kind: "text",
                ...(routeKind ? { routeKind } : {}),
                name,
                path: realPath,
                size: st.size,
                mtimeMs: st.mtimeMs,
                content: win.content,
                partial: win.partial,
                startLine: win.startLine,
                endLine: win.endLine,
                lineCount: win.lineCount,
                totalLines: win.totalLines,
                totalLinesExact: win.totalLinesExact,
                hasMoreAbove: win.hasMoreAbove,
                hasMoreBelow: win.hasMoreBelow,
                truncatedByBytes: win.truncatedByBytes,
                lineTruncated: win.lineTruncated,
                alignedToLine: win.alignedToLine,
                alignedSymbol: win.alignedSymbol,
                clamped: win.clamped,
                fullPreviewAllowed,
                editable: canWrite && !win.partial && fullPreviewAllowed,
                canEditFull: canWrite && fullPreviewAllowed,
                downloadUrl,
              },
              SECURITY_HEADERS
            );
            return true;
          }
          knownTotalLines = win.totalLines;
          prefetchedFullContent = win.content;
        }

        if (!fullPreviewAllowed) {
          sendJson(
            res,
            200,
            {
              ok: true,
              kind: "download",
              reason: "too_large",
              name,
              path: realPath,
              size: st.size,
              mtimeMs: st.mtimeMs,
              downloadUrl,
            },
            SECURITY_HEADERS
          );
          return true;
        }

        const fileEtag = `W/"wf-${st.size}-${Math.trunc(st.mtimeMs)}"`;
        if (etagMatchesHeader(req.headers["if-none-match"], fileEtag)) {
          sendNotModified(res, fileEtag, { ...SECURITY_HEADERS, "Cache-Control": "no-cache" });
          return true;
        }
        let content;
        if (prefetchedFullContent !== null) {
          content = prefetchedFullContent;
        } else {
          const rawBuf = await readFile(realPath);
          if (rawBuf.includes(0x00)) {
            sendJson(
              res,
              200,
              {
                ok: true,
                kind: "download",
                reason: "binary",
                name,
                path: realPath,
                size: st.size,
                mtimeMs: st.mtimeMs,
                downloadUrl,
              },
              SECURITY_HEADERS
            );
            return true;
          }

          if (sniff.encoding === "gb18030") {
            try {
              content = getGb18030Decoder().decode(rawBuf);
            } catch {
              content = rawBuf.toString("utf8");
            }
          } else {
            content = rawBuf.toString("utf8");
          }
        }
        sendJson(
          res,
          200,
          {
            ok: true,
            kind: "text",
            ...(routeKind ? { routeKind } : {}),
            name,
            path: realPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
            content,
            partial: false,
            ...(knownTotalLines !== null
              ? {
                  startLine: 1,
                  endLine: knownTotalLines,
                  totalLines: knownTotalLines,
                  totalLinesExact: true,
                  hasMoreAbove: false,
                  hasMoreBelow: false,
                }
              : {}),
            fullPreviewAllowed: true,
            editable: canWrite,
            canEditFull: canWrite,
            downloadUrl,
          },
          { ...SECURITY_HEADERS, ETag: fileEtag, "Cache-Control": "no-cache" }
        );
      } catch (err) {
        const msg = err?.message || "Failed to read file";
        if (err?.code === "ENOENT") {
          sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: msg }, SECURITY_HEADERS);
        } else if (/outside LOCAL_CONTROL_ROOTS|Private runtime path/i.test(msg)) {
          sendJson(res, 403, { ok: false, code: "OUTSIDE_ROOTS", error: msg }, SECURITY_HEADERS);
        } else {
          sendJson(res, 403, { ok: false, error: msg }, SECURITY_HEADERS);
        }
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/workspace/html-preview") {
      try {
        const rawPath = String(url.searchParams.get("path") || "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "Missing path" }, SECURITY_HEADERS);
          return true;
        }
        const realPath = await config.resolveAllowedPath(rawPath, { mustExist: true, accessMode: "read" });
        const st = await stat(realPath);
        if (!st.isFile()) {
          sendJson(res, 400, { ok: false, error: "Target is not a file" }, SECURITY_HEADERS);
          return true;
        }
        const ext = path.extname(realPath).toLowerCase();
        if (ext !== ".html" && ext !== ".htm") {
          sendJson(res, 400, { ok: false, error: "Only HTML files are supported" }, SECURITY_HEADERS);
          return true;
        }
        if (st.size > MAX_TEXT_PREVIEW_BYTES) {
          sendJson(res, 413, { ok: false, error: "HTML file exceeds preview size limit" }, SECURITY_HEADERS);
          return true;
        }
        let htmlContent = await readFile(realPath, "utf8");
        const pickerTok = String(url.searchParams.get("tok") || "").trim();
        if (url.searchParams.get("picker") === "1" && /^[a-f0-9]{16,64}$/.test(pickerTok)) {
          const { buildHtmlPreviewPickerScript } = await import("./public/browser-pane.js");
          const scriptTag = buildHtmlPreviewPickerScript(pickerTok);
          if (scriptTag) {
            htmlContent = /<\/body>/i.test(htmlContent)
              ? htmlContent.replace(/<\/body>/i, `${scriptTag}</body>`)
              : `${htmlContent}${scriptTag}`;
          }
        }
        res.writeHead(200, {
          ...(res._lmcpUiHeaders || {}),
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "SAMEORIGIN",
          "Cache-Control": "no-store",
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline' data:; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;",
        });
        res.end(htmlContent);
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err?.message || "Failed to preview HTML" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/file") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        const body = await readJsonBody(req, MAX_TEXT_PREVIEW_BYTES + 16384);
        const rawPath = String(body.path || "").trim();
        if (!rawPath || typeof body.content !== "string") {
          sendJson(res, 400, { ok: false, error: "Missing path or content" }, SECURITY_HEADERS);
          return true;
        }
        const byteLen = Buffer.byteLength(body.content, "utf8");
        if (byteLen > MAX_TEXT_PREVIEW_BYTES) {
          sendJson(res, 413, { ok: false, error: "File content exceeds 512 KB edit limit." }, SECURITY_HEADERS);
          return true;
        }
        const realPath = await config.resolveAllowedPath(rawPath, { mustExist: false, accessMode: "write" });
        await writeFile(realPath, body.content, "utf8");
        const st = await stat(realPath);
        await audit.record({ tool: "ui_file_write", path: realPath, bytes: byteLen, ok: true, authKind: "ui-session" });
        sendJson(
          res,
          200,
          { ok: true, path: realPath, size: st.size, mtimeMs: st.mtimeMs },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to save file" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/create") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        let body;
        try {
          body = await readJsonBody(req, MAX_TEXT_PREVIEW_BYTES + 16384);
        } catch (parseErr) {
          const status = parseErr instanceof RangeError ? 413 : 400;
          sendJson(res, status, { ok: false, error: parseErr?.message || "Invalid JSON body" }, SECURITY_HEADERS);
          return true;
        }
        const rawCwd = String(body.cwd || "").trim();
        const rawSub = String(body.sub || "").trim();
        const kind = body.kind === "dir" ? "dir" : body.kind === "file" ? "file" : "";
        if (!rawCwd || !kind) {
          sendJson(res, 400, { ok: false, error: "Missing cwd or valid kind (file|dir)" }, SECURITY_HEADERS);
          return true;
        }
        const nameCheck = validateWorkspaceEntryRelName(body.name, kind);
        if (!nameCheck.ok) {
          sendJson(res, 400, { ok: false, code: "INVALID_NAME", error: nameCheck.error }, SECURITY_HEADERS);
          return true;
        }
        const content = kind === "file" && typeof body.content === "string" ? body.content : "";
        if (kind === "file" && Buffer.byteLength(content, "utf8") > MAX_TEXT_PREVIEW_BYTES) {
          sendJson(res, 413, { ok: false, error: "Initial file content exceeds 512 KB limit." }, SECURITY_HEADERS);
          return true;
        }

        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "write" });
        const baseDir = rawSub
          ? await config.resolveAllowedPath(path.resolve(rootDir, rawSub), { mustExist: true, accessMode: "write" })
          : rootDir;
        if (!isPathInside(rootDir, baseDir)) {
          sendJson(res, 403, { ok: false, error: "Subpath escapes project root" }, SECURITY_HEADERS);
          return true;
        }
        const baseStat = await stat(baseDir);
        if (!baseStat.isDirectory()) {
          sendJson(res, 400, { ok: false, error: "Parent path is not a directory" }, SECURITY_HEADERS);
          return true;
        }

        const candidate = path.resolve(baseDir, nameCheck.relPath);
        if (!isPathInside(baseDir, candidate) || !isPathInside(rootDir, candidate)) {
          sendJson(res, 403, { ok: false, error: "Target escapes workspace directory" }, SECURITY_HEADERS);
          return true;
        }
        const targetPath = await config.resolveAllowedPath(candidate, { mustExist: false, accessMode: "write" });
        if (!isPathInside(rootDir, targetPath) || normalizePathForCompare(targetPath) === normalizePathForCompare(rootDir)) {
          sendJson(res, 403, { ok: false, error: "Target escapes project root" }, SECURITY_HEADERS);
          return true;
        }

        const existingStat = await lstat(targetPath).catch(() => null);
        if (existingStat) {
          sendJson(res, 409, { ok: false, code: "ALREADY_EXISTS", error: "Target already exists" }, SECURITY_HEADERS);
          return true;
        }

        if (kind === "dir") {
          await mkdir(targetPath, { recursive: true });
        } else {
          await mkdir(path.dirname(targetPath), { recursive: true });
          await writeFile(targetPath, content, { encoding: "utf8", flag: "wx" });
        }
        const st = await stat(targetPath);
        const relPath = path.relative(rootDir, targetPath).replace(/\\/g, "/");
        await audit.record({
          tool: kind === "dir" ? "ui_dir_create" : "ui_file_create",
          path: targetPath,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(
          res,
          201,
          {
            ok: true,
            entry: {
              name: path.basename(targetPath),
              path: targetPath,
              relPath,
              kind,
              size: st.size,
              mtimeMs: st.mtimeMs,
            },
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        if (err?.code === "EEXIST") {
          sendJson(res, 409, { ok: false, code: "ALREADY_EXISTS", error: "Target already exists" }, SECURITY_HEADERS);
        } else {
          sendJson(res, 403, { ok: false, error: err?.message || "Failed to create entry" }, SECURITY_HEADERS);
        }
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/delete") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        let body;
        try {
          body = await readJsonBody(req, 131072);
        } catch (parseErr) {
          const status = parseErr instanceof RangeError ? 413 : 400;
          sendJson(res, status, { ok: false, error: parseErr?.message || "Invalid JSON body" }, SECURITY_HEADERS);
          return true;
        }
        const rawCwd = String(body.cwd || "").trim();
        const rawList = Array.isArray(body.paths)
          ? body.paths
          : typeof body.path === "string" && body.path.trim()
            ? [body.path]
            : [];
        if (!rawCwd || rawList.length === 0) {
          sendJson(res, 400, { ok: false, error: "Missing cwd or paths" }, SECURITY_HEADERS);
          return true;
        }
        if (rawList.length > MAX_WORKSPACE_DELETE_BATCH) {
          sendJson(
            res,
            400,
            { ok: false, error: `Cannot delete more than ${MAX_WORKSPACE_DELETE_BATCH} items in one request.` },
            SECURITY_HEADERS
          );
          return true;
        }

        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "write" });
        const validated = [];
        const seenNorm = new Set();
        for (const item of rawList) {
          const rawItem = String(item || "").trim();
          if (!rawItem) continue;
          const candidate = path.isAbsolute(rawItem) ? path.resolve(rawItem) : path.resolve(rootDir, rawItem);
          const linkStat = await lstat(candidate).catch(() => null);
          let resolvedTarget = "";
          if (linkStat?.isSymbolicLink()) {
            const realParent = await config.resolveAllowedPath(path.dirname(candidate), {
              mustExist: true,
              accessMode: "write",
            });
            resolvedTarget = path.join(realParent, path.basename(candidate));
            config.assertPublicPath(resolvedTarget);
          } else {
            resolvedTarget = await config.resolveAllowedPath(candidate, {
              mustExist: true,
              accessMode: "write",
            });
          }
          const targetNorm = await assertSafeWorkspaceDeleteTarget(resolvedTarget, rootDir, config);
          if (seenNorm.has(targetNorm)) continue;
          seenNorm.add(targetNorm);
          validated.push({
            path: resolvedTarget,
            norm: targetNorm,
            relPath: path.relative(rootDir, resolvedTarget).replace(/\\/g, "/"),
          });
        }

        // Prune descendants when an ancestor directory is also selected in the same batch.
        validated.sort((a, b) => a.norm.length - b.norm.length);
        const toDelete = [];
        for (const entry of validated) {
          if (toDelete.some((parent) => isSameOrSubPath(parent.norm, entry.norm))) continue;
          toDelete.push(entry);
        }

        const deleted = [];
        const failed = [];
        for (const entry of toDelete) {
          try {
            await rm(entry.path, { recursive: true, force: false });
            deleted.push({ path: entry.path, relPath: entry.relPath });
          } catch (delErr) {
            failed.push({
              path: entry.path,
              relPath: entry.relPath,
              error: delErr?.message || "Failed to delete",
            });
          }
        }

        await audit.record({
          tool: "ui_workspace_delete",
          cwd: rootDir,
          count: deleted.length,
          failedCount: failed.length,
          ok: failed.length === 0,
          authKind: "ui-session",
        });

        sendJson(
          res,
          200,
          {
            ok: failed.length === 0,
            deleted,
            failed,
            deletedCount: deleted.length,
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        const status = err?.code === "ENOENT" ? 404 : 403;
        sendJson(res, status, { ok: false, error: err?.message || "Failed to delete target" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/workspace/env-secret") {
      try {
        const rawCwd = String(url.searchParams.get("cwd") || "").trim();
        const rawEnvFile = url.searchParams.get("envFile");
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: "Missing cwd" }, SECURITY_HEADERS);
          return true;
        }
        if (rawEnvFile !== null && String(rawEnvFile).trim() !== ".env") {
          sendJson(res, 400, { ok: false, error: "Only root .env is allowed" }, SECURITY_HEADERS);
          return true;
        }

        const resolvedCwd = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "read" });
        const cwdStat = await stat(resolvedCwd);
        if (!cwdStat.isDirectory()) {
          sendJson(res, 400, { ok: false, error: "Workspace cwd must be a directory" }, SECURITY_HEADERS);
          return true;
        }

        const envPath = path.join(resolvedCwd, ".env");
        if (path.dirname(envPath) !== resolvedCwd || path.basename(envPath) !== ".env") {
          sendJson(res, 403, { ok: false, error: "Invalid .env target path" }, SECURITY_HEADERS);
          return true;
        }

        const envStat = await lstat(envPath).catch(() => null);
        if (!envStat) {
          sendJson(res, 200, { ok: true, envFile: ".env", exists: false, keys: [], entries: [] }, SECURITY_HEADERS);
          return true;
        }
        if (envStat.isSymbolicLink()) {
          const realEnv = await realpath(envPath).catch(() => "");
          if (!realEnv || !isPathInside(resolvedCwd, realEnv)) {
            sendJson(res, 403, { ok: false, error: "Symlink .env target is outside workspace" }, SECURITY_HEADERS);
            return true;
          }
          const realStat = await stat(realEnv).catch(() => null);
          if (!realStat || realStat.isDirectory()) {
            sendJson(res, 400, { ok: false, error: "Target .env is a directory" }, SECURITY_HEADERS);
            return true;
          }
          if (realStat.size > MAX_TEXT_PREVIEW_BYTES) {
            sendJson(res, 413, { ok: false, error: "Target .env exceeds size limit" }, SECURITY_HEADERS);
            return true;
          }
        } else {
          if (envStat.isDirectory()) {
            sendJson(res, 400, { ok: false, error: "Target .env is a directory" }, SECURITY_HEADERS);
            return true;
          }
          if (envStat.size > MAX_TEXT_PREVIEW_BYTES) {
            sendJson(res, 413, { ok: false, error: "Target .env exceeds size limit" }, SECURITY_HEADERS);
            return true;
          }
        }

        const existingEnv = await readFile(envPath, "utf8");
        const { keys, entries } = extractDotEnvKeyEntries(existingEnv);
        sendJson(res, 200, { ok: true, envFile: ".env", exists: true, keys, entries }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err?.message || "Failed to read .env variable names" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/env-secret") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        let body;
        try {
          body = await readJsonBody(req, MAX_ENV_SECRET_BODY_BYTES);
        } catch (parseErr) {
          const status = parseErr instanceof RangeError ? 413 : 400;
          sendJson(res, status, { ok: false, error: parseErr?.message || "Invalid JSON body" }, SECURITY_HEADERS);
          return true;
        }
        const rawCwd = String(body.cwd || "").trim();
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: "Missing cwd" }, SECURITY_HEADERS);
          return true;
        }
        if (body.envFile !== undefined && String(body.envFile).trim() !== ".env") {
          sendJson(res, 400, { ok: false, error: "Only root .env is allowed" }, SECURITY_HEADERS);
          return true;
        }
        if (body.items !== undefined && !Array.isArray(body.items)) {
          sendJson(res, 400, { ok: false, error: "items must be an array" }, SECURITY_HEADERS);
          return true;
        }

        const isBatch = Array.isArray(body.items);
        const rawItems = isBatch
          ? body.items
          : [{ key: body.key, value: body.value, note: body.note }];
        if (rawItems.length === 0) {
          sendJson(res, 400, { ok: false, error: "At least one environment variable is required" }, SECURITY_HEADERS);
          return true;
        }
        if (rawItems.length > MAX_ENV_SECRET_BATCH_ITEMS) {
          sendJson(res, 400, { ok: false, error: `Too many environment variables (max ${MAX_ENV_SECRET_BATCH_ITEMS})` }, SECURITY_HEADERS);
          return true;
        }

        const normalizedItems = [];
        const seenKeys = new Set();
        for (const item of rawItems) {
          if (!item || typeof item !== "object") {
            sendJson(res, 400, { ok: false, error: "Invalid environment entry" }, SECURITY_HEADERS);
            return true;
          }
          const rawKey = String(item.key || "").trim();
          const rawValue = item.value;
          const rawNote = item.note;
          if (!ENV_SECRET_KEY_RE.test(rawKey)) {
            sendJson(res, 400, { ok: false, error: "Invalid environment variable name" }, SECURITY_HEADERS);
            return true;
          }
          if (seenKeys.has(rawKey)) {
            sendJson(res, 400, { ok: false, error: `Duplicate environment variable name: ${rawKey}` }, SECURITY_HEADERS);
            return true;
          }
          seenKeys.add(rawKey);
          if (typeof rawValue !== "string") {
            sendJson(res, 400, { ok: false, error: "Secret value must be a string" }, SECURITY_HEADERS);
            return true;
          }
          if (Buffer.byteLength(rawValue, "utf8") > MAX_ENV_SECRET_VALUE_BYTES) {
            sendJson(res, 413, { ok: false, error: "Secret value exceeds 32 KB limit" }, SECURITY_HEADERS);
            return true;
          }
          if (rawNote !== undefined && typeof rawNote !== "string") {
            sendJson(res, 400, { ok: false, error: "Note must be a string" }, SECURITY_HEADERS);
            return true;
          }
          normalizedItems.push({
            key: rawKey,
            value: rawValue,
            note: rawNote !== undefined ? sanitizeEnvSecretNote(rawNote) : "",
          });
        }

        const resolvedCwd = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "write" });
        const cwdStat = await stat(resolvedCwd);
        if (!cwdStat.isDirectory()) {
          sendJson(res, 400, { ok: false, error: "Workspace cwd must be a directory" }, SECURITY_HEADERS);
          return true;
        }

        const envPath = path.join(resolvedCwd, ".env");
        if (path.dirname(envPath) !== resolvedCwd || path.basename(envPath) !== ".env") {
          sendJson(res, 403, { ok: false, error: "Invalid .env target path" }, SECURITY_HEADERS);
          return true;
        }

        let existingEnv = "";
        const envStat = await lstat(envPath).catch(() => null);
        if (envStat) {
          if (envStat.isSymbolicLink()) {
            const realEnv = await realpath(envPath).catch(() => "");
            if (!realEnv || !isPathInside(resolvedCwd, realEnv)) {
              sendJson(res, 403, { ok: false, error: "Symlink .env target is outside workspace" }, SECURITY_HEADERS);
              return true;
            }
          }
          if (envStat.isDirectory()) {
            sendJson(res, 400, { ok: false, error: "Target .env is a directory" }, SECURITY_HEADERS);
            return true;
          }
          existingEnv = await readFile(envPath, "utf8");
        }

        let workingContent = existingEnv;
        const results = [];
        let createdCount = 0;
        let updatedCount = 0;
        for (const item of normalizedItems) {
          const formatted = formatEnvSecretValue(item.value);
          const nextEnv = upsertDotEnvText(workingContent, item.key, formatted, item.note);
          workingContent = nextEnv.content;
          if (nextEnv.updated) updatedCount += 1;
          else createdCount += 1;
          results.push({ key: item.key, updated: nextEnv.updated });
        }

        await writeFile(envPath, workingContent, { encoding: "utf8", mode: 0o600 });
        await chmod(envPath, 0o600).catch(() => {});

        const gitignoreUpdated = await ensureGitignoreHasDotEnv(resolvedCwd);
        if (isBatch) {
          await audit.record({
            tool: "ui_env_secret_write",
            cwd: resolvedCwd,
            keys: results.map((r) => r.key),
            createdCount,
            updatedCount,
            gitignoreUpdated,
            ok: true,
            authKind: "ui-session",
          });
          sendJson(
            res,
            200,
            {
              ok: true,
              envFile: ".env",
              results,
              createdCount,
              updatedCount,
              gitignoreUpdated,
            },
            SECURITY_HEADERS
          );
        } else {
          const single = results[0];
          await audit.record({
            tool: "ui_env_secret_write",
            cwd: resolvedCwd,
            key: single.key,
            updated: single.updated,
            gitignoreUpdated,
            ok: true,
            authKind: "ui-session",
          });
          sendJson(
            res,
            200,
            {
              ok: true,
              key: single.key,
              envFile: ".env",
              updated: single.updated,
              gitignoreUpdated,
            },
            SECURITY_HEADERS
          );
        }
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err?.message || "Failed to save .env secret" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (pathname === "/api/ui/workspace/file-raw" || pathname === "/api/ui/workspace/download")
    ) {
      const { handleWorkspaceMediaRequest, imgCache } = await getMediaPreview();
      return handleWorkspaceMediaRequest(req, res, url, {
        config,
        cache: imgCache,
        securityHeaders: { ...SECURITY_HEADERS, ...(res._lmcpUiHeaders || {}) },
        sendJson,
        homeDir,
        extraTrustedAttachmentDirs: attachmentStore?.rootDir ? [attachmentStore.rootDir] : [],
      });
    }

    if (req.method === "GET" && pathname === "/api/ui/workspace/diff") {
      try {
        const rawCwd = String(url.searchParams.get("cwd") || "").trim();
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: "Missing cwd" }, SECURITY_HEADERS);
          return true;
        }
        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "read" });
        const check = await runGitReadOnly(rootDir, ["rev-parse", "--is-inside-work-tree"]);
        if (!check.ok || check.stdout.trim() !== "true") {
          sendJson(res, 200, { ok: true, isGit: false, files: [], unstaged: "", staged: "" }, SECURITY_HEADERS);
          return true;
        }
        const [statusRes, unstagedRes, stagedRes] = await Promise.all([
          runGitReadOnly(rootDir, ["status", "--porcelain=v1", "-uall"]),
          runGitReadOnly(rootDir, ["diff", "--no-color"]),
          runGitReadOnly(rootDir, ["diff", "--cached", "--no-color"]),
        ]);
        const allStatusLines = statusRes.stdout
          .split(/\r?\n/)
          .filter((l) => l.length >= 4);
        const files = allStatusLines
          .slice(0, 200)
          .map((line) => ({
            code: line.slice(0, 2).trim() || "M",
            path: line.slice(3).trim(),
          }));
        const filesTruncated = allStatusLines.length > files.length;
        sendJson(
          res,
          200,
          {
            ok: true,
            isGit: true,
            cwd: rootDir,
            files,
            totalFiles: allStatusLines.length,
            filesTruncated,
            unstaged: unstagedRes.stdout.slice(0, MAX_DIFF_CHARS),
            staged: stagedRes.stdout.slice(0, MAX_DIFF_CHARS),
            truncated: unstagedRes.stdout.length > MAX_DIFF_CHARS || stagedRes.stdout.length > MAX_DIFF_CHARS,
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to read git diff" }, SECURITY_HEADERS);
      }
      return true;
    }

    // 4. Persistent keep-alive Shell endpoints
    if (req.method === "GET" && pathname === "/api/ui/shell/list") {
      sendJson(res, 200, { ok: true, shells: shellMgr.listShells() }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/open") {
      try {
        const body = await readJsonBody(req);
        const shell = await shellMgr.openShell({ cwd: body.cwd || "", title: body.title || "" });
        await audit.record({ tool: "ui_shell_open", cwd: shell.cwd, ok: true, authKind: "ui-session" });
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to open shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/shell/output") {
      try {
        const id = String(url.searchParams.get("id") || "").trim();
        const since = Number(url.searchParams.get("since") || 0);
        const data = shellMgr.readOutput(id, since);
        sendJson(res, 200, { ok: true, ...data }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 404, { ok: false, error: err.message || "Shell not found" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/input") {
      try {
        const body = await readJsonBody(req);
        const shell = shellMgr.sendInput(body.id, body.data, {
          echo: body.echo !== false,
          signal: body.signal ? String(body.signal) : "",
        });
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to send input" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/complete") {
      try {
        const body = await readJsonBody(req);
        const result = await shellMgr.completeInput(body.id, body.line, body.cursor);
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to complete shell input" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/interrupt") {
      try {
        const body = await readJsonBody(req);
        const shell = shellMgr.interruptShell(body.id);
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to interrupt shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/clear") {
      try {
        const body = await readJsonBody(req);
        const shell = shellMgr.clearBuffer(body.id);
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to clear shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/close") {
      try {
        const body = await readJsonBody(req);
        const result = shellMgr.closeShell(body.id);
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to close shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/connection-info") {
      const trustedPeer = peerContext?.localRecord;
      const trustedForward = Boolean(peerContext && trustedPeer && peerContext.permission === "readwrite" &&
        trustedPeer.contactType === "device" && trustedPeer.permission === "full" && trustedPeer.peerTokenHash &&
        trustedPeer.ownerAccessBinding === trustedPeer.peerTokenHash);
      if ((!isOwner && !trustedForward) || internalP2pAuth) {
        sendJson(res, 403, { ok: false, code: peerContext ? "OWNER_DEVICE_NOT_CONFIRMED" : "OWNER_REQUIRED", error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      let origin = "";
      if (trustedForward) {
        const ownEndpoints = peerStore?.getSelfEndpoints?.()?.endpoints || {};
        const publicUrl = String(config.state.publicMcpUrl || ownEndpoints.publicHttpUrl || "").trim();
        try {
          const parsedOrigin = new URL(publicUrl);
          if ((parsedOrigin.protocol === "https:" || parsedOrigin.protocol === "http:") && !parsedOrigin.username && !parsedOrigin.password) origin = parsedOrigin.origin;
        } catch {}
        if (!origin) {
          const lanAddress = [...(ownEndpoints.lanAddresses || []), ...(ownEndpoints.ipv6Addresses || [])][0];
          if (lanAddress) {
            try {
              const parsedOrigin = new URL(`http://${lanAddress}`);
              if (!parsedOrigin.username && !parsedOrigin.password) origin = parsedOrigin.origin;
            } catch {}
          }
        }
      } else {
        origin = auth.publicOrigin(req).replace(/\/+$/, "");
      }
      const secretKey = String(config.state.secretKey || "");
      const base = origin ? `${origin}/mcp` : "";
      const url = !base || config.state.connectionMode === "local" || !secretKey
        ? base
        : `${base}?secret-key=${encodeURIComponent(secretKey)}`;
      sendJson(res, 200, { ok: true, deviceId: String(config.state.deviceId || ""), url, secretKey }, {
        ...SECURITY_HEADERS,
        "Cache-Control": "no-store",
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/qr") {
      if (!isOwner) {
        sendJson(res, 403, { ok: false, error: "Owner authorization required." }, SECURITY_HEADERS);
        return true;
      }
      const origin = auth.publicOrigin(req);
      const isLocal = config.state.connectionMode === "local";
      const devId = String(config.state.deviceId || "").trim();
      const chatBase = devId ? `${origin}/remote/chat/${encodeURIComponent(devId)}` : `${origin}/remote/chat`;
      const uiUrl = isLocal
        ? chatBase
        : `${chatBase}#k=${encodeURIComponent(config.state.secretKey)}`;
      const svg = renderQrSvg(uiUrl, { size: 220 });
      sendJson(res, 200, { ok: true, url: uiUrl, isLocal, svg }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/stream") {
      const subscribedSessionId = String(url.searchParams.get("sessionId") || "").trim();
      const subscribedTerminalId = String(url.searchParams.get("terminalId") || "").trim();
      const subscribedWorkspaceCwd = String(url.searchParams.get("workspaceCwd") || "").trim();
      const sinceVersion = String(url.searchParams.get("version") || url.searchParams.get("sinceVersion") || "").trim();
      const clientId = normalizeLiveClientId(url.searchParams.get("clientId"));

      const prevDup = sseClientsById.get(clientId);
      if (prevDup) {
        cleanupLiveClient(prevDup);
        try {
          prevDup.transport.end();
        } catch {}
      }

      res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...(res._lmcpUiHeaders || {}),
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Pragma: "no-cache",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      res.flushHeaders?.();
      res.write(
        `data: ${JSON.stringify({
          type: "connected",
          transport: "sse",
          clientId,
          ...(renewal.renewed
            ? { renewedToken: renewal.renewed.token, expiresAt: renewal.renewed.expiresAt }
            : {}),
          sessionId: subscribedSessionId || undefined,
          ...(subscribedTerminalId ? { terminalId: subscribedTerminalId } : {}),
          ...(subscribedWorkspaceCwd ? { workspaceCwd: subscribedWorkspaceCwd } : {}),
          uiVersion: staticAssets.getVersion(),
          time: new Date().toISOString(),
        })}\n\n`
      );
      const meta = createLiveClientMeta({
        kind: "sse",
        transport: res,
        clientId,
        sessionId: subscribedSessionId,
        terminalId: subscribedTerminalId,
        workspaceCwd: subscribedWorkspaceCwd,
        isOwner: Boolean(isOwner && !peerContext && !peerAuth && !internalP2pAuth),
      });
      sseClients.set(res, meta);
      sseClientsById.set(clientId, meta);
      ensurePulseTimer();
      if (subscribedSessionId) {
        sessionStream.subscribe(meta, subscribedSessionId, { sinceVersion });
      }
      const onClose = () => cleanupLiveClient(meta);
      req.on("close", onClose);
      res.on("close", onClose);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/webrtc/signal") {
      if (!peerContext && !checkUiOriginForRequest(req, authState)) {
        sendJson(res, 403, { ok: false, error: "Invalid origin" }, SECURITY_HEADERS);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, 128 * 1024);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid signaling payload" }, SECURITY_HEADERS);
        return true;
      }
      const action = String(body.action || "offer").trim().toLowerCase();
      const rawClientId = String(body.clientId || "").trim();
      const linkedMeta = rawClientId ? wsClientsById.get(rawClientId) || sseClientsById.get(rawClientId) || null : null;

      if (action === "offer") {
        const sdp = String(body.sdp || "");
        if (!sdp.trim()) {
          sendJson(res, 400, { ok: false, error: "Missing SDP offer" }, SECURITY_HEADERS);
          return true;
        }
        let peer;
        try {
          peer = createBoundWebRtcPeer({
            meta: linkedMeta,
            clientId: linkedMeta?.id || rawClientId,
            secretKey: String(config.state.secretKey || ""),
          });
          const ans = await peer.acceptOffer(sdp);
          sendJson(
            res,
            200,
            {
              ok: true,
              peerId: ans.peerId,
              clientId: peer.clientId,
              sdp: ans.sdp,
              candidates: ans.candidates,
              iceServers: browserIceServers,
            },
            { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
          );
        } catch (err) {
          if (peer) {
            try {
              peer.close("offer_failed");
            } catch {}
          }
          const code = Number(err?.statusCode) === 429 ? 429 : 400;
          sendJson(res, code, { ok: false, error: err?.message || "Failed to negotiate WebRTC offer" }, SECURITY_HEADERS);
        }
        return true;
      }

      if (action === "candidate") {
        const peerId = String(body.peerId || "").trim();
        const candidate = String(body.candidate || "").trim();
        const peer = webrtcMgr.getPeer(peerId);
        if (!peer || (rawClientId && peer.clientId !== rawClientId)) {
          sendJson(res, 404, { ok: false, error: "WebRTC peer not found" }, SECURITY_HEADERS);
          return true;
        }
        if (candidate) {
          peer.addRemoteCandidate(candidate);
        }
        sendJson(res, 200, { ok: true }, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
        return true;
      }

      if (action === "close") {
        const peerId = String(body.peerId || "").trim();
        const peer = webrtcMgr.getPeer(peerId);
        if (peer && (!rawClientId || peer.clientId === rawClientId)) {
          if (linkedMeta && linkedMeta.p2pPeer === peer) {
            detachP2pFromMeta(linkedMeta, { closePeer: true, reason: "client_signal_close", notifyWs: false });
          } else {
            peer.close("client_signal_close");
          }
        }
        sendJson(res, 200, { ok: true }, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
        return true;
      }

      sendJson(res, 400, { ok: false, error: "Unsupported signaling action" }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/stream/subscribe") {
      let body;
      try {
        body = await readJsonBody(req, 32 * 1024);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request payload" }, SECURITY_HEADERS);
        return true;
      }
      const clientId = String(body.clientId || "").trim();
      const meta = clientId ? sseClientsById.get(clientId) : null;
      if (!meta) {
        sendJson(res, 404, { ok: false, error: "Stream client not found" }, SECURITY_HEADERS);
        return true;
      }
      const nextSub = applyClientSubscription(meta, body);
      sendJson(
        res,
        200,
        { ok: true, clientId: meta.id, ...nextSub },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
      );
      return true;
    }

    sendJson(res, 404, { ok: false, error: "Not Found" }, SECURITY_HEADERS);
    return true;
  }

  function handleWsClientText(meta, ws, text) {
    syncSecretRotationState();
    if (ws.closed) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "webrtc_offer") {
      const sdp = String(msg.sdp || "");
      const attemptId = String(msg.attemptId || "");
      if (!sdp.trim()) return;
      let peer = null;
      try {
        peer = createBoundWebRtcPeer({
          meta,
          clientId: meta.id,
          secretKey: meta.secretKey,
        });
      } catch (err) {
        ws.sendJson({
          type: "webrtc_error",
          attemptId,
          error: err?.message || "WebRTC limit reached",
        });
        return;
      }
      void peer
        .acceptOffer(sdp)
        .then((ans) => {
          if (ws.closed) {
            peer.close("ws_closed_during_offer");
            return;
          }
          ws.sendJson({
            type: "webrtc_answer",
            peerId: ans.peerId,
            attemptId,
            sdp: ans.sdp,
            iceServers: browserIceServers,
          });
        })
        .catch((err) => {
          peer.close("offer_failed");
          if (!ws.closed) {
            ws.sendJson({
              type: "webrtc_error",
              attemptId,
              error: err?.message || "Invalid SDP offer",
            });
          }
        });
      return;
    }
    if (msg.type === "webrtc_ice") {
      const peerId = String(msg.peerId || "").trim();
      const peer = peerId ? webrtcMgr.getPeer(peerId) : null;
      if (peer && peer.clientId === meta.id && msg.candidate) {
        peer.addRemoteCandidate(String(msg.candidate));
      }
      return;
    }
    if (msg.type === "webrtc_close") {
      const peerId = String(msg.peerId || "").trim();
      const peer = peerId ? webrtcMgr.getPeer(peerId) : meta.p2pPeer;
      if (peer && peer.clientId === meta.id) {
        if (meta.p2pPeer === peer) {
          detachP2pFromMeta(meta, { closePeer: true, reason: "client_ws_close", notifyWs: false });
        } else {
          peer.close("client_ws_close");
        }
      }
      return;
    }
    handleLiveProtocolMessage(meta, msg, { via: "ws" });
  }

  function handleUpgrade(req, socket, head, parsedUrl = null, { peerContext = null, skipPeerProxy = false } = {}) {
    let url = parsedUrl;
    if (!url) {
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        try {
          socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return true;
      }
    }
    const hasPeerPath = /^\/api\/peers\/[^/]+\/ui\/ws$/.test(url.pathname);
    const hasPeerSelector =
      url.pathname === "/api/ui/ws" &&
      (Boolean(String(req.headers["x-localmcp-device"] || "").trim()) ||
        Boolean(String(url.searchParams.get("device") || "").trim()));
    if (!peerContext && !skipPeerProxy && peerGateway && (hasPeerPath || hasPeerSelector)) {
      syncSecretRotationState();
      const proxyWsAuth = resolveUiAuth(req, url, { allowWsSubprotocol: true, allowWsTicket: true });
      const proxyWsPeerAuth = proxyWsAuth.authenticated ? null : resolveUiPeerAuth(req, url);
      const proxyWsRenewal = buildSlidingRenewal(req, proxyWsAuth, {
        includeBearerHeader:
          proxyWsAuth.isBearerLike || isMobileClientHeader(req) || isTrustedMobileOriginHeader(req),
      });
      const proxyWsExtraHeaders = {
        ...SECURITY_HEADERS,
        ...proxyWsRenewal.headers,
        ...(proxyWsAuth.selectedSubprotocol ? { "Sec-WebSocket-Protocol": proxyWsAuth.selectedSubprotocol } : {}),
      };
      void peerGateway
        .handleUiProxyUpgrade(req, socket, head, url, {
          checkSameOriginRequest: (r) => checkUiOriginForRequest(r, proxyWsAuth),
          isUiAuthenticated: () => Boolean(proxyWsAuth.authenticated || proxyWsPeerAuth),
          extraHeaders: proxyWsExtraHeaders,
          handleLocalUpgrade: (localReq, localSocket, localHead, localUrl) =>
            handleUpgrade(localReq, localSocket, localHead, localUrl, { peerContext: null, skipPeerProxy: true }),
        })
        .catch(() => {
          try {
            socket.destroy();
          } catch {}
        });
      return true;
    }
    if (url.pathname !== "/api/ui/ws") return false;

    syncSecretRotationState();
    const wsAuth = peerContext
      ? { authenticated: true, via: "peer-proxy", session: null, token: "", isBearerLike: false, selectedSubprotocol: "" }
      : resolveUiAuth(req, url, { allowWsSubprotocol: true, allowWsTicket: true });
    const wsPeerAuth = peerContext || (wsAuth.authenticated && wsAuth.session?.kind !== "peer" ? null : resolveUiPeerAuth(req, url));
    const wsPeerId = String(wsPeerAuth?.peerDeviceId || wsPeerAuth?.deviceId || "").trim();
    const wsPeerRecord = wsPeerAuth?.localRecord || (wsPeerId ? peerStore?.getPeer?.(wsPeerId) : null);
    if (wsPeerRecord?.contactType === "contact") {
      try { socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); socket.destroy(); } catch {}
      return true;
    }
    if (!peerContext && !checkUiOriginForRequest(req, wsAuth)) {
      try {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return true;
    }
    if (!peerContext && !wsAuth.authenticated && !wsPeerAuth) {
      try {
        socket.write(
          'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n{"ok":false,"error":"Unauthorized"}'
        );
        socket.destroy();
      } catch {}
      return true;
    }

    const wsRenewal = buildSlidingRenewal(req, wsAuth, {
      includeBearerHeader:
        wsAuth.isBearerLike || isMobileClientHeader(req) || isTrustedMobileOriginHeader(req),
    });
    const wsExtraHeaders = {
      ...SECURITY_HEADERS,
      ...wsRenewal.headers,
      ...(wsAuth.selectedSubprotocol ? { "Sec-WebSocket-Protocol": wsAuth.selectedSubprotocol } : {}),
    };

    const subscribedSessionId = String(url.searchParams.get("sessionId") || "").trim();
    const subscribedTerminalId = String(url.searchParams.get("terminalId") || "").trim();
    const subscribedWorkspaceCwd = String(url.searchParams.get("workspaceCwd") || "").trim();
    const sinceVersion = String(url.searchParams.get("version") || url.searchParams.get("sinceVersion") || "").trim();
    const clientId = normalizeLiveClientId(url.searchParams.get("clientId"));

    const meta = createLiveClientMeta({
      kind: "ws",
      transport: null,
      clientId,
      sessionId: subscribedSessionId,
      terminalId: subscribedTerminalId,
      workspaceCwd: subscribedWorkspaceCwd,
      isOwner: Boolean(!peerContext && wsAuth.authenticated && wsAuth.session?.kind !== "peer" && !wsPeerAuth),
    });

    const ws = acceptWebSocketUpgrade(req, socket, head, {
      maxMessageBytes: 1024 * 1024,
      keepaliveMs: 25_000,
      extraHeaders: wsExtraHeaders,
      onText(text) {
        handleWsClientText(meta, ws, text);
      },
      onClose() {
        cleanupLiveClient(meta);
      },
    });
    if (!ws) return true;

    meta.transport = ws;
    wsClients.set(ws, meta);
    wsClientsById.set(clientId, meta);
    ensurePulseTimer();
    ws.sendJson({
      type: "connected",
      transport: "ws",
      clientId,
      ...(wsRenewal.renewed
        ? { renewedToken: wsRenewal.renewed.token, expiresAt: wsRenewal.renewed.expiresAt }
        : {}),
      webrtc: {
        enabled: true,
        iceServers: browserIceServers,
      },
      ...(subscribedSessionId ? { sessionId: subscribedSessionId } : {}),
      ...(subscribedTerminalId ? { terminalId: subscribedTerminalId } : {}),
      ...(subscribedWorkspaceCwd ? { workspaceCwd: subscribedWorkspaceCwd } : {}),
      uiVersion: staticAssets.getVersion(),
      time: new Date().toISOString(),
    });
    if (subscribedSessionId) {
      sessionStream.subscribe(meta, subscribedSessionId, { sinceVersion });
    }
    return true;
  }

  function attachPeerWsStream(peerStream, parsedUrl = null) {
    if (!peerStream) return false;
    let url = parsedUrl;
    if (!url) {
      try {
        url = new URL("/api/ui/ws", "http://localhost");
      } catch {
        return false;
      }
    }
    const subscribedSessionId = String(url.searchParams.get("sessionId") || "").trim();
    const subscribedTerminalId = String(url.searchParams.get("terminalId") || "").trim();
    const subscribedWorkspaceCwd = String(url.searchParams.get("workspaceCwd") || "").trim();
    const sinceVersion = String(url.searchParams.get("version") || url.searchParams.get("sinceVersion") || "").trim();
    const clientId = normalizeLiveClientId(url.searchParams.get("clientId"));

    const virtualWs = {
      closed: false,
      sendText(txt) {
        if (this.closed || peerStream.closed || peerStream.ended) return false;
        return peerStream.write(`${JSON.stringify({ kind: "text", data: String(txt || "") })}\n`);
      },
      sendJson(obj) {
        return this.sendText(JSON.stringify(obj));
      },
      close() {
        if (this.closed) return;
        this.closed = true;
        cleanupLiveClient(meta);
        wsClients.delete(virtualWs);
        try {
          peerStream.end();
        } catch {}
      },
    };
    const meta = createLiveClientMeta({
      kind: "ws",
      transport: virtualWs,
      clientId,
      sessionId: subscribedSessionId,
      terminalId: subscribedTerminalId,
      workspaceCwd: subscribedWorkspaceCwd,
      isOwner: false,
    });
    wsClients.set(virtualWs, meta);

    void (async () => {
      let carry = "";
      try {
        for await (const chunk of peerStream) {
          if (virtualWs.closed) break;
          carry += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
          let nlIdx;
          while ((nlIdx = carry.indexOf("\n")) >= 0) {
            const rawLine = carry.slice(0, nlIdx).trim();
            carry = carry.slice(nlIdx + 1);
            if (!rawLine) continue;
            let frame = null;
            try {
              frame = JSON.parse(rawLine);
            } catch {
              frame = { kind: "text", data: rawLine };
            }
            if (frame?.kind === "text" && typeof frame.data === "string") {
              handleWsClientText(meta, virtualWs, frame.data);
            }
          }
        }
      } catch {
      } finally {
        if (!virtualWs.closed) {
          virtualWs.closed = true;
          cleanupLiveClient(meta);
          wsClients.delete(virtualWs);
        }
      }
    })();

    virtualWs.sendJson({
      type: "connected",
      transport: "ws",
      clientId,
      ...(subscribedSessionId ? { sessionId: subscribedSessionId } : {}),
      ...(subscribedTerminalId ? { terminalId: subscribedTerminalId } : {}),
      ...(subscribedWorkspaceCwd ? { workspaceCwd: subscribedWorkspaceCwd } : {}),
      uiVersion: staticAssets.getVersion(),
      time: new Date().toISOString(),
    });
    if (subscribedSessionId) {
      sessionStream.subscribe(meta, subscribedSessionId, { sinceVersion });
    }
    return true;
  }

  function close() {
    unsubBotTask?.();
    unsubExternalInbox?.();
    unsubExternalInbox = null;
    externalBotAdapter?.close();
    botStore?.close?.();
    if (pulseTimer) {
      clearInterval(pulseTimer);
      pulseTimer = null;
    }
    lanDiscovery?.close?.();
    if (!providedRoomService) roomService?.close?.();
    staticAssets.close?.();
    sessionStream.close();
    shellMgr.closeAll();
    shareStore.dispose();
    fileShareStore.dispose();
    agentHub?.setSessionSearcher?.(null);
    sessionCtl.close();
    void tailremoteManager?.close?.();
    webrtcMgr.closeAll("server_shutdown");
    for (const [ws] of Array.from(wsClients.entries())) {
      try {
        ws.close(1001, "server_shutdown");
      } catch {}
    }
    wsClients.clear();
    wsClientsById.clear();
    for (const [res] of Array.from(sseClients.entries())) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    sseClientsById.clear();
    wsTickets.clear();
  }

  return {
    handle,
    handleUpgrade,
    attachPeerWsStream,
    close,
    broadcastEvent: broadcastLiveEvent,
    peerStore,
    lanDiscovery,
    peersRouter,
    roomService,
    getBotStore,
    getExternalBotAdapter,
    sessionCtl,
    shellMgr,
    shareStore,
    fileShareStore,
    replyTicketStore,
    webrtcMgr,
    getAssetVersion: () => staticAssets.getVersion(),
    getLiveClientCounts: () => ({
      ws: wsClients.size,
      sse: sseClients.size,
      webrtc: webrtcMgr.getActiveCount(),
      webrtcOpen: webrtcMgr.getOpenCount(),
    }),
  };
}
