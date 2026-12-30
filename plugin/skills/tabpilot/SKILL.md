---
name: tabpilot
description: >-
  Operate the user's real Chrome/Chromium browser directly via the TabPilot MV3
  extension and hardened local MCP bridge (parallel multi-URL open, 1-turn chained
  actions + semantic locators + readAfter, per-conversation color-coded Tab Groups,
  compact versioned iframe DOM/ARIA snapshots with auto-diff, real CDP input/upload/
  downloads, full network body inspection, SoM/element-crop screenshots, and in-page
  Human-AI collaborative aurora HUD). Use whenever controlling external Chrome,
  collaborating with the user on a live tab, or debugging logged-in web apps.
---

# TabPilot Playbook (v1.5.1)

`tabpilot` connects AI agents directly to your real Chrome/Chromium browser through a hardened zero-dependency local MCP daemon (`127.0.0.1:19222`, authenticated with per-user `X-Bridge-Token`, multi-profile WebSocket federation, and strict `chrome-extension://` origin allowlist) and a lightweight MV3 extension.

## 15 Available Tools

| Tool | Purpose |
| :--- | :--- |
| `tabpilot_open` | Open 1 URL or up to 10 `urls[]` **in parallel** in this conversation's color-coded `Pilot·<name>` Tab Group; defaults to fast `waitUntil="interactive"`; supports chained `actions[]` + `readAfter=true` for **1-turn** open+act+read! |
| `tabpilot_act` | Batched actions (`stopOnError=true`, optional `dialogPolicy` anti-deadlock): versioned refs (`sN:eM`), **semantic locators** (`byText`/`byLabel`/`byPlaceholder`/`byRole`/`index`, including custom non-ARIA menus), `click` (`button:"left"|"right"|"middle"`), `fill`, targeted/targetless `type`, zero-OS-clipboard `paste`/`copy`, `select`, `press` (combos + auto-CDP `Delete`/nav keys), `hover`, inner-container & horizontal `scroll` (`deltaX`/`deltaY`), `drag`, **smart `upload`** (hidden `<input>`, silent FileChooser button intercept, or `drop:true` Dropzones), `navigate` (`back`/`forward`/`reload`/`hard_reload`), `wait`, inline `expect*`, spawned-tab detection, auto-diff, and `readAfter=true` |
| `tabpilot_read_page` | Extract clean readable text (with `\t`-aligned HTML `<table>` preservation & hidden beacon iframe filtering) from 1 `tabId` or up to 10 `tabIds[]` **in parallel** |
| `tabpilot_snapshot` | Viewport-first versioned DOM/ARIA snapshot across main frame & iframes (`[sN:eM]`, `[fFrame:sN:eM]`); folds repetitive lists & supports `sinceSnapshot` multi-frame diff |
| `tabpilot_list_tabs` | Compact single-line list of open tabs across single or multi-profile Chrome sessions (`id`, `url`, `title`, `ACTIVE`, `profile`, `group`, `mine`) |
| `tabpilot_screenshot` | Clean HUD-free visible/background/fullPage capture + `ref`/`selector` crop + `annotate=true` SoM badges + **`format="pdf"`** native vector PDF export |
| `tabpilot_eval` | Safe MAIN-world JS eval (never replays code that threw a runtime error; falls back to CDP only on pre-exec CSP block) |
| `tabpilot_console_network` | Full console & network monitor (`start`/`get`/`get_body`/`clear`/`stop`), automatic secret header/query redaction, `urlPattern` filter, and JS `alert`/`confirm` anti-deadlock |
| `tabpilot_downloads` | List recent browser downloads or `wait` for completion (`sinceMs` ignores historical downloads; returns local file path) |
| `tabpilot_user_context` | Read the element the user clicked via the in-page HUD `指点` button plus any highlighted text |
| `tabpilot_focus_tab` | Bring a tab forward for user inspection, sign-in, or CAPTCHA handoff |
| `tabpilot_close_tab` | Close a specific tab (requires explicit numeric `tabId`) |
| `tabpilot_close_group` | Close temporary tabs in THIS conversation's Tab Group (or `allSessions=true` for all) |
| `tabpilot_status` | Daemon/extension health, pause state, `scopeMode`, blocked domains, connected browser profiles (only needed when troubleshooting) |
| `tabpilot_reload_extension` | Hot-reload the TabPilot MV3 extension in ~0.3s without clicking Reload manually |

## End-to-End Fast Workflow Patterns (Minimize LLM Round-Trips!)

- **Skip `tabpilot_status` on Turn 1**: Go straight to `tabpilot_open` / `tabpilot_list_tabs` / `tabpilot_act` unless debugging an error.
- **Multi-site parallel audit in 1 turn**: `tabpilot_open(urls=["https://a.com", "https://b.com", ...], groupName="官网巡检", readAfter=true)`.
- **Open + Act + Verify + Read in 1 turn**: `tabpilot_open(url="https://...", groupName="查询", actions=[{type:"fill", byPlaceholder:"搜索", value:"..."}, {type:"press", value:"Enter", expectText:"..."}], readAfter=true)`.
- **Semantic direct actions**: When button/input names are known, pass `byText`/`byLabel`/`byPlaceholder`/`byRole` in `tabpilot_act` + `readAfter=true` instead of burning extra `snapshot` + `read_page` turns.
- **Minimize screenshots for speed**: Default to `read_page`, incremental `snapshot` diffs, inline `expect*`, and `copy`. Only call `tabpilot_screenshot` when checking visual layout, charts/images, or when DOM/clipboard cannot read the content.
- **Canvas spreadsheet fast path (DingTalk / Feishu / Google Sheets)**: Select any cell or range via Name Box (`click` Name Box → `fill` `"A1:M80"` → `press` `"Enter"`), then use `type:"copy"` (lossless TSV read) or `type:"paste"` (batch TSV/formula write without touching OS clipboard) + `type:"copy"` to verify in one turn — zero screenshots needed!
- **Human-AI "Point & Act"**: If the user points to an element (`指点`) or highlights text, call `tabpilot_user_context()` first.
- **Emergency Pause**: The user can press `Esc` during active runs or click `暂停` on the top bar / popup; if any tool returns `PAUSED`, stop immediately.
