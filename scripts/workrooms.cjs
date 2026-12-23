// Opt-in desktop entry point for the fork. Keep the installed client's
// configuration, UI database, update policy and skill registrations untouched.
const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

const smoke = process.argv.includes("--smoke-test");
const dataDir = smoke && process.env.LOCAL_MCP_SMOKE_DATA_DIR
  ? path.resolve(process.env.LOCAL_MCP_SMOKE_DATA_DIR)
  : path.join(app.getPath("appData"), "local-mcp-workrooms");
const settings = path.join(dataDir, ".mcp-artifacts", "desktop-settings.json");
fs.mkdirSync(path.dirname(settings), { recursive: true });
if (!fs.existsSync(settings) && !fs.existsSync(settings + ".bak")) {
  fs.writeFileSync(settings, JSON.stringify({
    deviceName: "LocalMCP Workrooms",
    connectionMode: "local",
    autoConnect: false,
    autoCopyOnConnect: false,
    allowLanAccess: false,
    autoInjectMesh: false,
    autoUpdate: false,
    updatePolicy: "disabled",
    allowPublicShare: false,
    permissions: {
      ALLOW_AGENTS: true, ALLOW_WRITES: false, ALLOW_SHELL: false,
      ALLOW_GUI: false, ALLOW_OPEN: false, ALLOW_SCREENSHOT: false, ALLOW_APPLESCRIPT: false,
    },
  }, null, 2), { flag: "wx", mode: 0o600 });
}
Object.assign(process.env, {
  LOCALMCP_WORKROOMS: "1",
  LOCAL_MCP_DATA_DIR: dataDir,
  LOCALMCP_RUNTIME_DIR: dataDir,
  LOCALMCP_INSTANCE_ID: "desktop:local-workrooms",
  LOCALMCP_UI_DB_PATH: path.join(dataDir, "ui-cache.sqlite"),
});
require("../desktop/main.cjs");
