import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeWslPathForHost, stripWindowsVerbatimPrefix } from "../../core/config.js";
import { pushViaCua } from "../cua-push.js";
import { inferEngineFromBinNames } from "../embedded-runtimes.js";
import {
  ISSUE_CODES,
  createStructuredError,
  findExecutableOnPath,
  findNvmAndNpmGlobalDirs,
  resolveExecutableWithOrigin,
} from "../availability.js";
import { scanAgentEcosystem } from "../ecosystem-discovery.js";

export const PLATFORM = os.platform();
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const UUID_FIND_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function isUuid(value) {
  return UUID_RE.test(String(value ?? "").trim());
}

export function resolveCwdPath(cwd) {
  if (!cwd) return "";
  const cleaned = normalizeWslPathForHost(stripWindowsVerbatimPrefix(cwd), { platform: PLATFORM });
  const resolved = existsSync(cleaned) ? realpathSync.native?.(cleaned) || realpathSync(cleaned) : path.resolve(cleaned);
  return stripWindowsVerbatimPrefix(resolved);
}

let cachedBinDirs = null;
let cachedBinDirsPathEnv = "";

export function commonBinDirs() {
  const rawPath = String(process.env.PATH || "");
  if (cachedBinDirs && cachedBinDirsPathEnv === rawPath) {
    return cachedBinDirs;
  }
  const home = os.homedir();
  const pathDirs = rawPath
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);

  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const envManagerDirs = [
    process.env.NVM_SYMLINK || "",
    process.env.NVM_HOME || "",
    process.env.FNM_MULTISHELL_PATH || "",
    process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, "bin") : "",
    process.env.PNPM_HOME || "",
  ].filter(Boolean);

  const extra =
    PLATFORM === "win32"
      ? [
          ...envManagerDirs,
          path.join(localAppData, "agy", "bin"),
          path.join(localAppData, "Programs", "antigravity", "resources", "bin"),
          path.join(localAppData, "Programs", "antigravity", "bin"),
          path.join(appData, "npm"),
          path.join(localAppData, "Volta", "bin"),
          path.join(localAppData, "pnpm"),
          path.join(home, ".local", "bin"),
          path.join(home, ".codex", "bin"),
          path.join(home, ".opencode", "bin"),
          path.join(home, ".mimocode", "bin"),
        ]
      : [
          ...envManagerDirs,
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(home, ".local", "bin"),
          path.join(home, ".npm-global", "bin"),
          path.join(home, ".opencode", "bin"),
          path.join(home, ".mimocode", "bin"),
          "/Applications/Antigravity.app/Contents/Resources/bin",
          "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin",
        ];

  cachedBinDirsPathEnv = rawPath;
  cachedBinDirs = Array.from(new Set([...pathDirs, ...extra]));
  return cachedBinDirs;
}

export function findExecutable(baseNames, extraCandidates = []) {
  for (const cand of extraCandidates) {
    if (cand && existsSync(cand)) return cand;
  }
  const exts = PLATFORM === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const dirs = Array.from(new Set([...commonBinDirs(), ...findNvmAndNpmGlobalDirs()]));
  for (const dir of dirs) {
    for (const base of baseNames) {
      for (const ext of exts) {
        const full = path.join(dir, base.endsWith(ext) ? base : `${base}${ext}`);
        if (existsSync(full)) return full;
      }
    }
  }
  return "";
}

export function findNewestGlobFile(rootDir, prefix, relParts = []) {
  if (!rootDir || !existsSync(rootDir)) return "";
  try {
    const entries = readdirSync(rootDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (!prefix || d.name.toLowerCase().startsWith(prefix.toLowerCase())))
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    for (const entry of entries) {
      const candidate = path.join(rootDir, entry.name, ...relParts);
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return "";
}

function findWindowsStoreCodexAliases({ home = os.homedir(), env = process.env } = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const winAppsDir = path.join(localAppData, "Microsoft", "WindowsApps");
  if (!existsSync(winAppsDir)) return { appDirs: [], directBins: [] };
  const appDirs = [];
  const directBins = [];
  const probeAlias = (aliasPath) => {
    try {
      const target = readlinkSync(aliasPath);
      if (!target) return;
      const appDir = path.basename(path.dirname(target)).toLowerCase() === "resources"
        ? path.dirname(path.dirname(target))
        : path.dirname(target);
      if (appDir && !appDirs.includes(appDir)) appDirs.push(appDir);
    } catch {}
  };
  try {
    for (const entry of readdirSync(winAppsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^OpenAI\.Codex_/i.test(entry.name)) {
        const sub = path.join(winAppsDir, entry.name);
        probeAlias(path.join(sub, "codex.exe"));
        probeAlias(path.join(sub, "chatgpt-desktop.exe"));
        probeAlias(path.join(sub, "codex-core-command-runner.exe"));
        const subCodex = path.join(sub, "codex.exe");
        if (existsSync(subCodex) && !directBins.includes(subCodex)) directBins.push(subCodex);
      }
    }
  } catch {}
  probeAlias(path.join(winAppsDir, "codex.exe"));
  probeAlias(path.join(winAppsDir, "chatgpt-desktop.exe"));
  probeAlias(path.join(winAppsDir, "codex-core-command-runner.exe"));
  return { appDirs, directBins };
}

export function findBundledCodexCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const list = [];
  if (platform === "win32") {
    const progFiles = env.ProgramFiles || "C:\\Program Files";
    const msixCodex = findNewestGlobFile(path.join(progFiles, "WindowsApps"), "OpenAI.Codex_", ["app", "resources", "codex.exe"]);
    if (msixCodex) list.push(msixCodex);
    const storeAliases = findWindowsStoreCodexAliases({ home, env });
    for (const appDir of storeAliases.appDirs) {
      list.push(path.join(appDir, "resources", "codex.exe"));
    }
    list.push(
      ...storeAliases.directBins,
      path.join(localAppData, "Programs", "Codex", "resources", "codex.exe"),
      path.join(localAppData, "Microsoft", "WindowsApps", "codex.exe")
    );
  } else if (platform === "darwin") {
    list.push("/Applications/Codex.app/Contents/Resources/codex");
  }
  return Array.from(new Set(list.filter(Boolean)));
}

const codexVersionProbeCache = new Map();

export function parseCliSemver(text) {
  const m = String(text || "").match(/\b(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?\b/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

export function compareCliSemver(a, b) {
  const va = typeof a === "string" ? parseCliSemver(a) : a;
  const vb = typeof b === "string" ? parseCliSemver(b) : b;
  if (!va && !vb) return 0;
  if (!va) return -1;
  if (!vb) return 1;
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;
  const aPre = va.prerelease || [];
  const bPre = vb.prerelease || [];
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const pa = aPre[i];
    const pb = bPre[i];
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa) ? Number(pa) : null;
    const nb = /^\d+$/.test(pb) ? Number(pb) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return pa < pb ? -1 : 1;
  }
  return 0;
}

export function probeCodexBinVersion(binPath, { env = process.env, execFileSyncFn = execFileSync } = {}) {
  const clean = String(binPath || "").trim();
  if (!clean) return null;
  let sig = "";
  try {
    const st = statSync(clean);
    sig = `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
  if (execFileSyncFn === execFileSync) {
    const hit = codexVersionProbeCache.get(clean);
    if (hit && hit.sig === sig) return hit.version;
  }
  let version = null;
  try {
    const out = execFileSyncFn(clean, ["--version"], {
      encoding: "utf8",
      env,
      timeout: 1500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    version = parseCliSemver(out);
  } catch {
    version = null;
  }
  if (execFileSyncFn === execFileSync) {
    if (codexVersionProbeCache.size >= 32) {
      const oldest = codexVersionProbeCache.keys().next().value;
      if (oldest !== undefined) codexVersionProbeCache.delete(oldest);
    }
    codexVersionProbeCache.set(clean, { sig, version });
  }
  return version;
}

export function pickNewestCodexBin(
  primaryResult,
  extraCandidates = [],
  { env = process.env, execFileSyncFn = execFileSync, probeVersionFn = probeCodexBinVersion } = {}
) {
  const primaryPath = String(primaryResult?.path || "").trim();
  if (!primaryPath) return primaryResult;
  const alts = Array.from(new Set(extraCandidates.map((p) => String(p || "").trim()).filter(Boolean))).filter((p) => {
    if (p.toLowerCase() === primaryPath.toLowerCase()) return false;
    return existsSync(p);
  });
  if (alts.length === 0) return primaryResult;
  const primaryVer = probeVersionFn(primaryPath, { env, execFileSyncFn });
  if (!primaryVer) return primaryResult;
  let bestPath = primaryPath;
  let bestVer = primaryVer;
  let upgraded = false;
  for (const cand of alts) {
    const ver = probeVersionFn(cand, { env, execFileSyncFn });
    if (ver && compareCliSemver(ver, bestVer) > 0) {
      bestPath = cand;
      bestVer = ver;
      upgraded = true;
    }
  }
  if (!upgraded) return primaryResult;
  return {
    ...primaryResult,
    path: bestPath,
    source: "host_bundled_newer",
  };
}

export function findBundledClaudeCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
  const list = [];
  if (platform === "win32") {
    const vmBin = findNewestGlobFile(path.join(appData, "Claude", "claude-code"), "", ["claude.exe"]);
    if (vmBin) list.push(vmBin);
    list.push(path.join(home, ".claude", "local", "claude.exe"));
  } else if (platform === "darwin") {
    const macVm = findNewestGlobFile(path.join(home, "Library", "Application Support", "Claude", "claude-code"), "", ["claude"]);
    if (macVm) list.push(macVm);
    list.push(path.join(home, ".claude", "local", "claude"));
  } else {
    list.push(path.join(home, ".claude", "local", "claude"));
  }
  return list.filter(Boolean);
}

function resolveZCodeCandidateTarget(candidatePath) {
  let target = String(candidatePath || "").trim();
  if (!target || !existsSync(target)) return { target: "", valid: false };
  try {
    target = realpathSync(target);
  } catch {}
  if (/entry\.cjs$/i.test(target) && existsSync(target)) {
    try {
      const raw = readFileSync(target, "utf8");
      const m = raw.match(/require\(\s*['"]([^'"]+zcode\.cjs)['"]\s*\)/i);
      if (m?.[1]) {
        const shimTarget = m[1].trim();
        if (!existsSync(shimTarget)) {
          return { target: shimTarget, valid: false };
        }
        try {
          return { target: realpathSync(shimTarget), valid: true };
        } catch {
          return { target: shimTarget, valid: true };
        }
      }
    } catch {}
  }
  return { target, valid: existsSync(target) };
}

function readZCodeBuiltinRevisionForTarget(targetPath) {
  if (!targetPath) return -1;
  const dir = path.dirname(targetPath);
  const candidates = [
    path.join(dir, "provider", "zcode-builtin.json"),
    path.resolve(dir, "..", "config", "provider", "zcode-builtin.json"),
    path.resolve(dir, "../../../../../config/provider/zcode-builtin.json"),
    path.join(dir, "resources", "config", "provider", "zcode-builtin.json"),
  ];
  for (const cfgPath of candidates) {
    if (!existsSync(cfgPath)) continue;
    try {
      const doc = JSON.parse(readFileSync(cfgPath, "utf8"));
      const rev = Number(doc?.revision);
      if (Number.isFinite(rev)) return rev;
    } catch {}
  }
  return -1;
}

function rankExistingZCodeCandidates(candidates) {
  const existing = [];
  const missing = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (!cand || !existsSync(cand)) {
      missing.push(cand);
      continue;
    }
    const { target, valid } = resolveZCodeCandidateTarget(cand);
    let mtimeMs = 0;
    try {
      if (valid && target) mtimeMs = Number(statSync(target).mtimeMs) || 0;
    } catch {}
    const revision = valid ? readZCodeBuiltinRevisionForTarget(target) : -1;
    existing.push({ cand, valid: valid ? 1 : 0, revision, mtimeMs, idx: i });
  }
  existing.sort(
    (a, b) =>
      b.valid - a.valid ||
      b.revision - a.revision ||
      b.mtimeMs - a.mtimeMs ||
      a.idx - b.idx
  );
  return [...existing.map((e) => e.cand), ...missing];
}

export function findBundledZCodeCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const progFiles = env.ProgramFiles || "C:\\Program Files";
  if (platform === "win32") {
    return rankExistingZCodeCandidates([
      path.join(home, ".zcode", "cli-shim", "entry.cjs"),
      path.join(progFiles, "ZCode", "resources", "glm", "zcode.cjs"),
      path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
    ]);
  }
  if (platform === "darwin") {
    const macAppsDir = env.LOCALMCP_MACOS_APPS_DIR || "/Applications";
    return rankExistingZCodeCandidates([
      path.join(home, ".zcode", "cli-shim", "entry.cjs"),
      path.join(macAppsDir, "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"),
    ]);
  }
  return [path.join(home, ".zcode", "cli-shim", "entry.cjs")];
}

export function deriveDshDesktopExeFromCliBin(cliBin, { platform = PLATFORM } = {}) {
  const clean = String(cliBin || "").trim();
  if (!clean) return "";
  if (platform === "win32") {
    const isWinStyle = /^[a-zA-Z]:[\\/]/.test(clean) || clean.includes("\\");
    const pathApi = isWinStyle ? path.win32 : path.posix;
    const norm = isWinStyle ? clean.replaceAll("/", "\\") : clean;
    return pathApi.resolve(pathApi.dirname(norm), "..", "..", "..", "..", "DeepSeek Harness.exe");
  }
  if (platform === "darwin") {
    const appPath = extractMacAppBundlePath(clean);
    return /\/DeepSeek Harness\.app$/i.test(appPath) ? appPath : "";
  }
  return "";
}

function collectWindowsDriveRoots({ home = os.homedir(), env = process.env, driveRoots = null } = {}) {
  if (Array.isArray(driveRoots)) {
    return Array.from(new Set(driveRoots.map((d) => String(d || "").trim()).filter(Boolean)));
  }
  const roots = [];
  const pushRoot = (root) => {
    const clean = String(root || "").trim();
    if (!clean) return;
    if (!roots.some((item) => item.toLowerCase() === clean.toLowerCase())) {
      roots.push(clean);
    }
  };
  const rawPath = String(env?.PATH || env?.Path || "");
  for (const seg of rawPath.split(";")) {
    const m = seg.trim().match(/^([A-Za-z]:)[\\/]/);
    if (m) pushRoot(`${m[1].toUpperCase()}\\`);
  }
  const isCustomHome = Boolean(home && path.resolve(home) !== path.resolve(os.homedir()));
  if (!isCustomHome) {
    for (const letter of ["D:\\", "E:\\", "F:\\"]) {
      pushRoot(letter);
    }
  }
  return roots;
}

function findWindowsNonDefaultDshInstallRoots({ home = os.homedir(), env = process.env, driveRoots = null } = {}) {
  const roots = [];
  const seen = new Set();
  const addIfExists = (dir) => {
    const clean = String(dir || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (existsSync(clean)) roots.push(clean);
  };
  const explicitDir = String(env?.DSH_INSTALL_DIR || env?.DEEPSEEK_HARNESS_DIR || "").trim();
  if (explicitDir) addIfExists(explicitDir);

  for (const driveRoot of collectWindowsDriveRoots({ home, env, driveRoots })) {
    addIfExists(path.join(driveRoot, "DeepSeek Harness"));
    addIfExists(path.join(driveRoot, "Programs", "DeepSeek Harness"));
    addIfExists(path.join(driveRoot, "Program Files", "DeepSeek Harness"));
  }
  return roots;
}

export function findBundledDshCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
  driveRoots = null,
} = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const progFiles = env.ProgramFiles || "C:\\Program Files";
  if (platform === "win32") {
    const out = [
      path.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
      path.join(progFiles, "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
    ];
    for (const installRoot of findWindowsNonDefaultDshInstallRoots({ home, env, driveRoots })) {
      const cand = path.join(installRoot, "resources", "runtime", "cli", "bin", "dsh.cmd");
      if (existsSync(cand) && !out.some((x) => x.toLowerCase() === cand.toLowerCase())) {
        out.push(cand);
      }
    }
    return out;
  }
  if (platform === "darwin") {
    const macAppsDir = env.LOCALMCP_MACOS_APPS_DIR || "/Applications";
    return [path.join(macAppsDir, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh")];
  }
  return [];
}

export function resolveDoubaoDataDir({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  if (env?.DOUBAO_DATA_DIR?.trim()) {
    return path.resolve(env.DOUBAO_DATA_DIR.trim());
  }
  if (platform === "win32") {
    const localAppData = env?.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localAppData, "doubao_cli");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "doubao_cli");
  }
  const xdgData = env?.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(xdgData, "doubao_cli");
}

export function findBundledOpenCodeCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const isWinStyle = (p) => /^[a-zA-Z]:[\\/]/.test(p) || p.includes("\\");
  const sampleWinPath = String(env?.LOCALAPPDATA || env?.APPDATA || home || "");
  const pathApi = platform === "win32" && isWinStyle(sampleWinPath) ? path.win32 : path.posix;
  const list = [];
  const pushUnique = (p) => {
    const clean = String(p || "").trim();
    if (!clean) return;
    if (!list.some((x) => (platform === "win32" ? x.toLowerCase() === clean.toLowerCase() : x === clean))) {
      list.push(clean);
    }
  };
  const binNames = platform === "win32" ? ["opencode.exe", "opencode-cli.exe"] : ["opencode", "opencode-cli"];
  for (const name of binNames) {
    pushUnique(pathApi.join(home, ".opencode", "bin", name));
  }
  const cacheHome = env?.XDG_CACHE_HOME || pathApi.join(home, ".cache");
  for (const name of binNames) {
    pushUnique(pathApi.join(cacheHome, "opencode", "bin", name));
  }
  if (platform === "win32") {
    const localAppData = env?.LOCALAPPDATA || pathApi.join(home, "AppData", "Local");
    const appData = env?.APPDATA || pathApi.join(home, "AppData", "Roaming");
    const progFiles = env?.ProgramFiles || "C:\\Program Files";
    // OpenCode Desktop 2.x (Rune installer) bundled CLI
    pushUnique(pathApi.join(localAppData, "Programs", "@opencode-aidesktop", "opencode-cli.exe"));
    pushUnique(pathApi.join(localAppData, "Programs", "@opencode-aidesktop", "opencode.exe"));
    const desktopGlobCli = findNewestGlobFile(pathApi.join(localAppData, "Programs"), "@opencode-ai", ["opencode-cli.exe"]);
    if (desktopGlobCli) pushUnique(desktopGlobCli);
    // OpenCode Desktop 2.x staged Rune service CLI (stable / beta / canary channels)
    for (const channel of ["rune-opencode.stable", "rune-opencode.beta", "rune-opencode.canary"]) {
      const staged = findNewestGlobFile(pathApi.join(appData, channel, "cli"), "", ["opencode-cli.exe"]);
      if (staged) pushUnique(staged);
    }
    // Legacy OpenCode Desktop locations
    pushUnique(pathApi.join(localAppData, "Programs", "OpenCode", "resources", "bin", "opencode-cli.exe"));
    pushUnique(pathApi.join(localAppData, "Programs", "OpenCode", "resources", "bin", "opencode.exe"));
    pushUnique(pathApi.join(progFiles, "OpenCode", "resources", "bin", "opencode-cli.exe"));
    pushUnique(pathApi.join(progFiles, "OpenCode", "resources", "bin", "opencode.exe"));
  } else if (platform === "darwin") {
    const macAppsDir = env?.LOCALMCP_MACOS_APPS_DIR || "/Applications";
    for (const appRoot of [macAppsDir, pathApi.join(home, "Applications")]) {
      pushUnique(pathApi.join(appRoot, "OpenCode.app", "Contents", "MacOS", "opencode-cli"));
      pushUnique(pathApi.join(appRoot, "OpenCode.app", "Contents", "Resources", "bin", "opencode-cli"));
      pushUnique(pathApi.join(appRoot, "OpenCode.app", "Contents", "Resources", "bin", "opencode"));
    }
    const appSupport = pathApi.join(home, "Library", "Application Support");
    for (const channel of ["rune-opencode.stable", "rune-opencode.beta", "rune-opencode.canary"]) {
      const staged = findNewestGlobFile(pathApi.join(appSupport, channel, "cli"), "", ["opencode-cli"]);
      if (staged) pushUnique(staged);
    }
  } else {
    const dataHome = env?.XDG_DATA_HOME || pathApi.join(home, ".local", "share");
    for (const channel of ["rune-opencode.stable", "rune-opencode.beta", "rune-opencode.canary"]) {
      const staged = findNewestGlobFile(pathApi.join(dataHome, channel, "cli"), "", ["opencode-cli"]);
      if (staged) pushUnique(staged);
    }
  }
  return list;
}

export function findBundledDoubaoCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const dataDir = resolveDoubaoDataDir({ platform, home, env });
  const binName = platform === "win32" ? "doubao.exe" : "doubao";
  return [
    env?.DOUBAO_BIN?.trim() || "",
    path.join(dataDir, "app", "current", binName),
  ].filter(Boolean);
}

export function findBundledAppExecutable(
  engine,
  { platform = PLATFORM, home = os.homedir(), env = process.env, cliBin = "", driveRoots = null } = {}
) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const progFiles = env.ProgramFiles || "C:\\Program Files";
  const progFilesX86 = env["ProgramFiles(x86)"] || "";
  const resolveDshDesktopCandidates = () => {
    if (platform === "win32") {
      const out = [
        path.join(localAppData, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe"),
        path.join(progFiles, "DeepSeek Harness", "DeepSeek Harness.exe"),
        ...(progFilesX86 ? [path.join(progFilesX86, "DeepSeek Harness", "DeepSeek Harness.exe")] : []),
      ];
      const pushUnique = (cand) => {
        if (!cand) return;
        if (!out.some((x) => x.toLowerCase() === cand.toLowerCase())) out.push(cand);
      };
      if (cliBin) pushUnique(deriveDshDesktopExeFromCliBin(cliBin, { platform }));
      const pathDsh = findExecutableOnPath(["dsh"], { env, platform });
      if (pathDsh) pushUnique(deriveDshDesktopExeFromCliBin(pathDsh, { platform }));
      for (const installRoot of findWindowsNonDefaultDshInstallRoots({ home, env, driveRoots })) {
        pushUnique(path.join(installRoot, "DeepSeek Harness.exe"));
      }
      return out;
    }
    if (platform === "darwin") {
      const macAppsDir = env.LOCALMCP_MACOS_APPS_DIR || "/Applications";
      const out = [path.join(macAppsDir, "DeepSeek Harness.app")];
      const pushUnique = (cand) => {
        if (cand && !out.includes(cand)) out.push(cand);
      };
      if (cliBin) pushUnique(deriveDshDesktopExeFromCliBin(cliBin, { platform }));
      const pathDsh = findExecutableOnPath(["dsh"], { env, platform });
      if (pathDsh) pushUnique(deriveDshDesktopExeFromCliBin(pathDsh, { platform }));
      return out;
    }
    return [];
  };
  const map = {
    antigravity: platform === "win32"
      ? [path.join(localAppData, "Programs", "antigravity", "Antigravity.exe"), path.join(progFiles, "Antigravity", "Antigravity.exe")]
      : platform === "darwin"
      ? ["/Applications/Antigravity.app"]
      : [],
    codex: platform === "win32"
      ? [
          findNewestGlobFile(path.join(progFiles, "WindowsApps"), "OpenAI.Codex_", ["app", "ChatGPT.exe"]),
          findNewestGlobFile(path.join(progFiles, "WindowsApps"), "OpenAI.Codex_", ["app", "Codex.exe"]),
          ...findWindowsStoreCodexAliases({ home, env }).appDirs.flatMap((appDir) => [
            path.join(appDir, "ChatGPT.exe"),
            path.join(appDir, "Codex.exe"),
          ]),
          path.join(localAppData, "Programs", "Codex", "ChatGPT.exe"),
          path.join(localAppData, "Programs", "Codex", "Codex.exe"),
        ]
      : platform === "darwin"
      ? ["/Applications/Codex.app"]
      : [],
    dsh: resolveDshDesktopCandidates(),
    claude: platform === "win32"
      ? [findNewestGlobFile(path.join(progFiles, "WindowsApps"), "Claude_", ["app", "claude.exe"]), path.join(localAppData, "AnthropicClaude", "claude.exe")]
      : platform === "darwin"
      ? ["/Applications/Claude.app"]
      : [],
    workbuddy: platform === "win32"
      ? [path.join(progFiles, "WorkBuddy", "WorkBuddy.exe"), path.join(localAppData, "Programs", "WorkBuddy", "WorkBuddy.exe")]
      : platform === "darwin"
      ? ["/Applications/WorkBuddy.app"]
      : [],
    zcode: platform === "win32"
      ? rankExistingZCodeCandidates([
          path.join(progFiles, "ZCode", "ZCode.exe"),
          path.join(localAppData, "Programs", "ZCode", "ZCode.exe"),
        ])
      : platform === "darwin"
      ? ["/Applications/ZCode.app"]
      : [],
    cursor: platform === "win32"
      ? [
          path.join(localAppData, "Programs", "cursor", "resources", "app", "bin", "grok-build.cmd"),
          path.join(localAppData, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
          path.join(localAppData, "Programs", "cursor", "Cursor.exe"),
          path.join(localAppData, "Programs", "Grok Build", "Grok Build.exe"),
          path.join(progFiles, "Cursor", "Cursor.exe"),
          path.join(progFiles, "Grok Build", "Grok Build.exe"),
        ]
      : platform === "darwin"
      ? [
          "/Applications/Grok Build.app/Contents/Resources/app/bin/grok-build",
          "/Applications/Grok Build.app/Contents/Resources/app/bin/cursor",
          "/Applications/Grok Build.app",
          "/Applications/Cursor.app/Contents/Resources/app/bin/grok-build",
          "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
          "/Applications/Cursor.app",
        ]
      : [],
    windsurf: platform === "win32"
      ? [path.join(localAppData, "Programs", "Windsurf", "resources", "app", "bin", "windsurf.cmd"), path.join(localAppData, "Programs", "Windsurf", "Windsurf.exe"), path.join(progFiles, "Windsurf", "Windsurf.exe")]
      : platform === "darwin"
      ? ["/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf", "/Applications/Windsurf.app"]
      : [],
    opencode: platform === "win32"
      ? [
          path.join(localAppData, "Programs", "@opencode-aidesktop", "opencode-desktop.exe"),
          path.join(localAppData, "Programs", "ai.opencode.desktop", "opencode-desktop.exe"),
          findNewestGlobFile(path.join(localAppData, "Programs"), "@opencode-ai", ["opencode-desktop.exe"]),
          path.join(localAppData, "Programs", "OpenCode", "OpenCode.exe"),
          path.join(progFiles, "OpenCode", "OpenCode.exe"),
        ]
      : platform === "darwin"
      ? [
          "/Applications/OpenCode.app",
          path.join(home, "Applications", "OpenCode.app"),
          "/Applications/OpenCode.app/Contents/MacOS/opencode-cli",
          "/Applications/OpenCode.app/Contents/Resources/bin/opencode-cli",
          "/Applications/OpenCode.app/Contents/Resources/bin/opencode",
        ]
      : [],
    gemini: platform === "win32"
      ? [
          path.join(localAppData, "Google", "Gemini", "Gemini.exe"),
          path.join(localAppData, "Programs", "Google", "Gemini", "Gemini.exe"),
          path.join(progFiles, "Google", "Gemini", "Gemini.exe"),
        ]
      : platform === "darwin"
      ? ["/Applications/Google Gemini.app", "/Applications/Gemini.app"]
      : [],
    accio: platform === "win32"
      ? [path.join(localAppData, "Programs", "Accio", "Accio.exe")]
      : platform === "darwin"
      ? ["/Applications/Accio.app"]
      : [],
    cherrystudio: platform === "win32"
      ? [path.join(localAppData, "Programs", "Cherry Studio", "Cherry Studio.exe"), path.join(progFiles, "Cherry Studio", "Cherry Studio.exe")]
      : platform === "darwin"
      ? ["/Applications/Cherry Studio.app"]
      : [],
    grokbot: platform === "win32"
      ? [path.join(progFiles, "Grok Bot", "Grok Bot.exe"), path.join(localAppData, "Programs", "Grok Bot", "Grok Bot.exe")]
      : platform === "darwin"
      ? ["/Applications/Grok Bot.app"]
      : [],
  };
  for (const p of map[engine] || []) {
    if (p && existsSync(p)) return p;
  }
  try {
    const eco = scanAgentEcosystem({ platform, home, env });
    const hit = eco.byEngine.get(engine);
    const exe = hit?.desktopExecutable || hit?.executable || "";
    if (exe && existsSync(exe)) return exe;
  } catch {}
  return "";
}

const MAC_STANDALONE_CLI_HINTS = Object.freeze({
  codex: "npm i -g @openai/codex",
  claude: "npm i -g @anthropic-ai/claude-code",
  gemini: "npm i -g @google/gemini-cli",
  doubao: "npm i -g @bytedance/doubao-cli",
  opencode: "npm i -g opencode-ai",
  mimo: "npm i -g @mimo-ai/cli",
  antigravity: "安装独立 agy CLI 或先手动打开 Antigravity.app",
  dsh: "先手动打开 DeepSeek Harness.app 或将独立 dsh CLI 加入 PATH",
  workbuddy: "先手动打开 WorkBuddy.app 或安装独立 codebuddy CLI",
  zcode: "先手动打开 ZCode.app 或使用 zcode_inbox 通道",
  openclaw: "npm i -g openclaw 或先手动打开 OpenClaw.app",
  hermes: "uv tool install hermes-agent 或配置 ~/.hermes",
  accio: "先手动打开 Accio.app",
  "factory-droid": "先安装 Factory Desktop 或 droid CLI",
});

const QTN_FLAG_USER_APPROVED = 0x0040;

/**
 * Return true when a macOS com.apple.quarantine attribute carries QTN_FLAG_USER_APPROVED (0x0040).
 */
export function isMacQuarantineUserApproved(attrValue) {
  const raw = String(attrValue ?? "").trim();
  if (!raw) return false;
  const hexToken = raw.split(";")[0].trim();
  if (!/^[0-9a-f]+$/i.test(hexToken)) return false;
  const flags = Number.parseInt(hexToken, 16);
  return Number.isFinite(flags) && (flags & QTN_FLAG_USER_APPROVED) !== 0;
}

function safeRealpath(targetPath, realpathSyncFn = realpathSync) {
  const raw = String(targetPath || "").trim();
  if (!raw) return "";
  try {
    const resolved = realpathSyncFn.native ? realpathSyncFn.native(raw) : realpathSyncFn(raw);
    return String(resolved || "").trim() || raw;
  } catch {
    return raw;
  }
}

export function extractMacAppBundlePath(targetPath, { realpathSyncFn = realpathSync } = {}) {
  const resolved = safeRealpath(targetPath, realpathSyncFn);
  if (!resolved) return "";
  const normalized = resolved.replace(/\\/g, "/");
  const idx = normalized.toLowerCase().indexOf(".app/");
  if (idx > 0) {
    return normalized.slice(0, idx + 4);
  }
  if (/\.app$/i.test(normalized)) {
    return normalized;
  }
  return "";
}

export function inspectMacAppQuarantine(
  binPath,
  { platform = PLATFORM, execFileSyncFn = execFileSync, realpathSyncFn = realpathSync } = {}
) {
  if (platform !== "darwin" || !binPath) {
    return { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" };
  }
  const rawBin = String(binPath || "").trim();
  const resolvedBin = safeRealpath(rawBin, realpathSyncFn);
  const appBundlePath =
    extractMacAppBundlePath(resolvedBin, { realpathSyncFn }) ||
    extractMacAppBundlePath(rawBin, { realpathSyncFn });
  if (!appBundlePath) {
    return { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" };
  }
  const targets = Array.from(new Set([appBundlePath, resolvedBin, rawBin].filter(Boolean)));
  let approvedAttrValue = "";
  for (const target of targets) {
    try {
      const out = execFileSyncFn("/usr/bin/xattr", ["-p", "com.apple.quarantine", target], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const attrValue = String(out ?? "").trim();
      if (!attrValue) continue;
      if (isMacQuarantineUserApproved(attrValue)) {
        approvedAttrValue = approvedAttrValue || attrValue;
        if (target === appBundlePath) {
          return { quarantined: false, appBundlePath, matchedPath: "", attrValue: approvedAttrValue };
        }
        continue;
      }
      return {
        quarantined: true,
        appBundlePath,
        matchedPath: target,
        attrValue,
      };
    } catch {
      // No com.apple.quarantine xattr on this path; check next target.
    }
  }
  return { quarantined: false, appBundlePath, matchedPath: "", attrValue: approvedAttrValue };
}

export function createMacQuarantineError({ engine = "", bin = "", appBundlePath = "" } = {}) {
  const resolvedBundle = appBundlePath || extractMacAppBundlePath(bin) || "/Applications";
  const quotedBundle = /\s/.test(resolvedBundle) ? `"${resolvedBundle}"` : resolvedBundle;
  const xattrCmd = `xattr -r -d com.apple.quarantine ${quotedBundle}`;
  const cliHint = MAC_STANDALONE_CLI_HINTS[String(engine || "").toLowerCase()] || "";
  const cliAction = cliHint
    ? /^npm\s/i.test(cliHint)
      ? `或安装独立 CLI（${cliHint}）`
      : `或${cliHint}`
    : "";
  const nextStep = `请先在终端运行 \`${xattrCmd}\` 解除 macOS 隔离标记${cliAction}后重试。`;
  const engineLabel = engine || "agent";
  const message = `macOS Gatekeeper quarantine (com.apple.quarantine) blocked executing ${engineLabel} bundled binary inside ${resolvedBundle}. ${nextStep}`;
  return createStructuredError(message, {
    engine: engineLabel,
    issue: ISSUE_CODES.QUARANTINED,
    nextStep,
  });
}

export async function guardMacAppQuarantine({
  engine,
  bin,
  checkQuarantine,
  winState = null,
  cuaClient = undefined,
  message = "",
  title = "",
  allowCuaFallback = false,
}) {
  if (!bin) return { blocked: false, cuaResult: null };
  const checker = typeof checkQuarantine === "function" ? checkQuarantine : inspectMacAppQuarantine;
  const res = checker(bin);
  if (!res?.quarantined) {
    return { blocked: false, cuaResult: null };
  }
  const appBundlePath = res.appBundlePath || extractMacAppBundlePath(bin);
  if (allowCuaFallback && winState && message) {
    await winState.refresh();
    if (winState.get().detected) {
      const cuaResult = await pushViaCua({ engine, message, title, cuaClient });
      return { blocked: true, cuaResult };
    }
  }
  throw createMacQuarantineError({ engine, bin, appBundlePath });
}

export function createBinResolver({
  findBinOverride,
  names = [],
  extraCandidates = [],
  env,
  home,
  allowEverything,
  engine = "",
}) {
  return () => {
    if (typeof findBinOverride === "function") {
      const custom = findBinOverride();
      const onPath = Boolean(custom && names.length && findExecutableOnPath(names, { env }));
      return { path: custom || "", onPath };
    }
    if (!names.length) return { path: "", onPath: true };
    const extra = typeof extraCandidates === "function" ? extraCandidates() : extraCandidates;
    const opts = { env, home };
    const targetEngine = engine || inferEngineFromBinNames(names);
    if (targetEngine) opts.engine = targetEngine;
    if (allowEverything !== undefined) opts.allowEverything = allowEverything;
    return resolveExecutableWithOrigin(names, extra, opts);
  };
}
