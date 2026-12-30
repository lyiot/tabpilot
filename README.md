# TabPilot

**Zero-dependency Chrome/Chromium MV3 extension + hardened local MCP bridge for AI coding agents.**  
Works out of the box with **Google Antigravity**, **OpenAI Codex**, **Claude Code**, **Cursor**, and any standard MCP client — giving your AI direct, low-latency, human-collaborative access to your real logged-in browser without `--remote-debugging-port` or 60-second Allow popups.

---

## Why TabPilot?

| Pain Point with Raw Remote Debugging | How TabPilot Solves It |
| :--- | :--- |
| Needs `--remote-debugging-port` or 60s Allow popups | Native Chrome MV3 extension + persistent local WebSocket bridge (`127.0.0.1:19222`) |
| Single connection locks out concurrent chats | Shared multi-session daemon + per-tab FIFO queue + per-conversation color-coded Tab Groups (`Pilot·<name>`) |
| Constant yellow "debugging this browser" banner | Silent `chrome.scripting` fast path; `chrome.debugger` attaches on demand and releases automatically |
| Slow 1-click-per-turn round-trips & huge snapshots | Batched `tabpilot_act(actions=[...])`, viewport-first compact snapshots with repetitive list folding & incremental `diff` mode |
| Stale element clicks & broken pause/takeover | Versioned refs (`[sN:eM]`, `[fFrame:sN:eM]`) with `STALE_REF` guard, `stopOnError`, fail-closed Pause, and `Esc` instant stop |
| Heavy `npm install` / slow `npx` cold starts | **100% zero external npm dependencies** (pure Node.js ≥ 20 ESM, ~35ms startup) |

---

## Quick Start (30 Seconds)

### Prerequisites
- **Google Chrome** (or Edge / Brave / Arc, Chromium ≥ 120)
- **Node.js ≥ 20** (zero `npm install` needed)

### 1. Install the MCP Plugin
Clone this repository and run the zero-dependency installer:

```bash
git clone https://github.com/lyiot/tabpilot.git
cd tabpilot
node install.mjs
```

- **Google Antigravity**: Automatically installs the complete plugin (MCP config, dual-track routing rules, and skill playbook) to `~/.gemini/config/plugins/tabpilot/`.
- **OpenAI Codex CLI**: Run `node install.mjs --client codex` to print the ready-to-paste `~/.codex/config.toml` block.
- **Claude Code / Cursor**: Run `node install.mjs --print-mcp` and paste the JSON block into your client's MCP config.
- **Health Diagnostics**: Run `node install.mjs --doctor` to verify Node, extension, daemon, auth token, and live Chrome profile connectivity.

### 2. Load the Browser Extension (One-Time)
1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select `<repo>/extension`.

Done! Open any page or ask your AI agent to inspect your live tabs.

---

## Key Features

- **End-to-End Speed & Zero-Screenshot Workflows**:
  - **1-Turn Parallel Multi-Site Open & Read**: Open up to 10 `urls[]` in parallel (`waitUntil="interactive"` by default) with auto-budgeted `readAfter=true`, or batch-read existing tabs with `tabpilot_read_page(tabIds=[...])`.
  - **Semantic Locators & Chained Actions**: Skip extra snapshot turns with `byText` / `byLabel` / `byPlaceholder` / `byRole` (including custom non-ARIA dropdown/context menus), inline `expect*` verification, auto-diff, and automatic detection of newly spawned tabs.
  - **Canvas Spreadsheet Fast Path (DingTalk / Feishu / Google Sheets)**: Native zero-OS-clipboard `paste` & `copy` (`MAIN`-world `ClipboardEvent`), targetless `type`, right-click `button:"right"`, and auto-CDP `Delete`/navigation keys let AI batch-read and batch-write cells & formulas in seconds with zero screenshots.
  - **Zero-Popup Smart File Uploads**: Pass `type:"upload"` directly on an "Upload" button (silent CDP `Page.setInterceptFileChooserDialog` with zero OS dialog), a wrapper with a hidden `<input type="file">`, or a `drop:true` Dropzone (`Input.dispatchDragEvent`).
  - **Real Web App Ergonomics**: Inner scrollable container & horizontal `scroll` (`deltaX`/`deltaY`), built-in `navigate` (`back`/`forward`/`reload`/`hard_reload`), action-level `dialogPolicy` (prevents `alert`/`confirm` deadlocks), `\t`-aligned HTML `<table>` reading, vector PDF export (`format="pdf"`), and multi-profile Chrome auto-routing.
- **Per-Task Named & Colored Tab Groups**: Separate tasks/conversations automatically get isolated, collapsed Tab Groups (`Pilot·易名`, `Pilot·官网巡检`, `Pilot-2`...) with rotating Chrome colors, and clean up only their own group via `tabpilot_close_group(groupName=...)`.
- **Human-AI Collaboration**:
  - **Aurora Edge Glow + Top Micro-Bar**: Fluid borderless sky-blue inward glow that breathes while AI is operating, paired with a light/dark adaptive top frosted bar (`指点` / `暂停`).
  - **Point & Act (`指点`)**: Click any element on a webpage (or highlight text) and tell the AI to act on it (`tabpilot_user_context`).
  - **Instant Takeover**: Press **`Esc`** during execution or click **`暂停`** (in-page or popup) to immediately halt remaining actions, stop network capture, and block reads/screenshots.
  - **Action Ripples**: Subtle expanding water-ripple and floating micro-label show exactly what the AI clicked or filled (automatically suppressed during screenshots).
- **Full Web & Developer Workflow (15 MCP Tools)**:
  - `tabpilot_status`, `tabpilot_list_tabs`, `tabpilot_open` (parallel `urls[]`, fast `interactive` load, chained `actions[]`, `readAfter`, error-page reporting)
  - `tabpilot_snapshot` (main frame + iframes, hidden beacon iframe filtering, viewport-first folding, `sinceSnapshot` multi-frame diff)
  - `tabpilot_act` (`click` with `button:"left"|"right"|"middle"` & autofill auto-trusted gesture, `fill`, targeted/targetless `type`, zero-OS-clipboard `paste`/`copy`, `select`, `press` with combos & auto-CDP edit/nav keys, `hover`, inner-container & horizontal `scroll`, `drag`, smart `upload` with FileChooser/Dropzone, `navigate`, smart `wait`, `dialogPolicy`, inline `expect*`, spawned-tab detection)
  - `tabpilot_read_page` (single or parallel `tabIds[]`, `\t`-aligned `<table>` support), `tabpilot_screenshot` (clean HUD-free capture, element crop, Set-of-Mark `annotate: true`, vector PDF export `format="pdf"`)
  - `tabpilot_eval` (no double-execution on runtime errors; CSP fallback to CDP)
  - `tabpilot_console_network` (`requestWillBeSent` + `get_body` + secret header redaction + JS dialog anti-deadlock)
  - `tabpilot_downloads` (`sinceMs` cutoff), `tabpilot_user_context`, `tabpilot_focus_tab`, `tabpilot_close_tab`, `tabpilot_close_group`, `tabpilot_reload_extension`
- **Hardened Local Security**:
  - Strict `chrome-extension://<32-char-id>` WebSocket origin allowlist (blocks `http://`, `https://`, and sandboxed iframe `Origin: null` CSWSH).
  - Per-user random `X-Bridge-Token` authentication (`%LOCALAPPDATA%\tabpilot\token-<port>.json` / `~/.local/share/tabpilot/`), strict `Host` & `Content-Type` validation, and rejection of all browser-origin HTTP requests (`Origin` / `Sec-Fetch-*`).
  - Configurable **Scope Mode** (`全部标签页` vs `仅 Pilot 分组`) and **Sensitive Domain Denylist** in the extension Options page.

---

## Architecture

```text
AI Client (Antigravity / Codex / Claude Code / Cursor)
  └── mcp/server.mjs (Stdio MCP, zero deps, ~35ms startup, auto hot-upgrades stale daemon)
        │ Authenticated HTTP /rpc (127.0.0.1:19222 + X-Bridge-Token)
        ▼
      mcp/bridge-daemon.mjs (Shared multi-session hub, 10s pong watchdog, cancel propagation)
        │ Origin-allowlisted WebSocket /ws
        ▼
      extension/ (Chrome MV3 Extension)
        ├── core/       (Ref-counted DebuggerManager, Permissions/Scope, NetworkManager)
        ├── injected/   (Versioned iframe snapshots, Actions + Ripples, Aurora HUD)
        └── popup / options (Minimalist light/dark adaptive UI)
```

---

## Development & Tests

```bash
node test/smoke.mjs
```

## License

[MIT](./LICENSE)
