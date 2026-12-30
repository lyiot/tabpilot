# TabPilot 三商店上架与过审全套物料包（v1.5.1）

本文档整理了 **Chrome Web Store**、**Microsoft Edge Add-ons** 和 **Google Antigravity Plugin Marketplace** 上架所需的打包文件、审核权限说明、审核员备注与发布清单。

---

## 一、已生成的浏览器扩展上架压缩包

- 文件路径：`dist/tabpilot-extension-v1.5.1.zip`（仅包含 `extension/` 内部纯明文 MV3 源码与图标，零混淆、零多余开发文件）
- **同时适用于 Chrome Web Store 与 Microsoft Edge Add-ons**。

---

## 二、Chrome Web Store & Edge Add-ons 提审文案（直接复制粘贴）

### 1. 商店标题 & 简短描述
- **英文标题**：`TabPilot — Local AI Browser Bridge`
- **中文标题**：`TabPilot — 本地 AI 浏览器协同桥`
- **英文短描述（≤132 chars）**：
  `Connect Antigravity, Codex, Claude Code & Cursor to your real Chrome via a zero-dependency local bridge. No cloud, no popups.`
- **中文短描述**：
  `将你日常已登录的真 Chrome 通过纯本地零依赖桥接原生交给 AI（Antigravity / Codex / Claude Code / Cursor），免重登、零弹窗、随时急停。`

### 2. Single Purpose Description（单一用途说明）
> TabPilot connects a user's local MCP-compatible AI coding assistant (running on 127.0.0.1) to their Chrome/Chromium browser so the user can inspect pages, automate web workflows, and collaborate with the AI in real time without remote servers or cloud relays.

### 3. 逐项权限过审理由（Chrome Web Store 高审关键！均控制在 1,000 字符内）

- **`debugger`（最高审级，直接复制）**：
  > Used strictly on demand when the user explicitly invokes a local AI tool action requiring Chrome DevTools Protocol capabilities: trusted keyboard/mouse dispatch (e.g., Enter/Delete keys), silent FileChooser attachment for user-specified local files, optional console/network error inspection for web debugging, or native PDF capture. TabPilot never attaches chrome.debugger passively in the background; it attaches only to the target tab for the duration of the requested command via a reference-counted manager and detaches immediately when finished. No data is transmitted to any external server—communication occurs strictly over 127.0.0.1 with the user's local MCP bridge.

- **`<all_urls>`（Host Permissions，直接复制）**：
  > TabPilot is a general-purpose local developer and productivity automation bridge that operates on whichever websites the user explicitly asks their local AI assistant to inspect, test, or fill forms on (such as cloud consoles, internal OA portals, spreadsheets, documentation sites, or localhost dev servers). Domain restrictions cannot be hardcoded in advance. To protect user privacy, the Options page provides both a "Pilot Tab Groups Only" scope lock and a user-configurable Sensitive Domain Denylist that completely blocks access to banking or password sites.

- **`scripting`**：
  > Injects lightweight, packaged local scripts on demand to extract readable page text, build compact DOM/ARIA element snapshots, perform user-requested form fills/clicks, and render the in-page Aurora status border and Pause/Point collaboration bar. No remote code is ever fetched or executed.

- **`tabs` & `tabGroups`**：
  > Lists open tabs for user-requested inspection, opens URLs in parallel, and isolates AI-created tabs inside dedicated color-coded "Pilot·<name>" Tab Groups so automation never disrupts the user's active tabs and can be cleaned up in one click.

- **`downloads`**：
  > Checks the completion status and local path of files downloaded during an explicit user-triggered local automation workflow.

- **`storage`**：
  > Persists user settings locally in Chrome storage (scope mode, sensitive domain denylist, HUD toggle, and local bridge port).

- **`alarms` & `activeTab`**：
  > `alarms` maintains a lightweight local loopback WebSocket heartbeat to the user's local daemon on `127.0.0.1`. `activeTab` supports user-initiated element picking ("Point & Act") on the current tab.

### 4. Notes for Reviewers（审核员测试说明 — 极大提升一次过审率！）
```text
Hello Reviewer,

TabPilot is an open-source (MIT), 100% local-only browser bridge connecting Chrome to a local Node.js MCP daemon running on 127.0.0.1:19222. Zero data ever leaves the user's machine.

Key safety & compliance highlights:
1. All extension source code is unminified, human-readable ES modules with zero remote code execution.
2. `chrome.debugger` is NEVER attached passively in the background—it only attaches temporarily on demand for specific user-triggered commands (trusted input, file chooser, network monitor) and auto-detaches immediately.
3. Users can press `Esc` or click `Pause` in the top bar / popup at any time to immediately halt all actions, and can restrict scope to "Pilot Tab Groups Only" or block sensitive domains in Options.
4. Full source code & quick-start test instructions: https://github.com/lyiot/tabpilot
5. Demo video (60s walkthrough): <上传 B 站或 YouTube Unlisted 演示视频链接后填在这里>

Privacy Policy URL: https://github.com/lyiot/tabpilot/blob/main/PRIVACY.md
```

---

## 三、Google Antigravity Plugin Marketplace 上架清单

当前仓库 `plugin/` 已具备基础插件清单（`plugin.json`、`skills/tabpilot/SKILL.md`、`rules/AGENTS.md`、`assets/logo.svg`）。提交官方商店前只需补齐以下 3 步：

1. **自包含 MCP 启动配置（关键）**：
   - 本地开发时 `install.mjs` 会把 `mcp_config.json` 指向你的本机绝对路径 `c:\lyiot\tabpilot\mcp\server.mjs`。
   - 上架 Antigravity 市场时，建议将 `tabpilot` 发布为**零依赖 npm 包**（例如 `@lyiot/tabpilot-mcp` 或 `tabpilot-mcp`，在 `package.json` 声明 `"bin": { "tabpilot-mcp": "./mcp/server.mjs" }`），然后在 `plugin/mcp_config.json` 里配置：
     ```json
     {
       "mcpServers": {
         "tabpilot": {
           "command": "npx",
           "args": ["-y", "tabpilot-mcp"]
         }
       }
     }
     ```
   - 或者在插件目录内直接打包 `mcp/` 并使用相对路径入口，确保任意 Windows / macOS / Linux 用户一键安装即用。
2. **在 `plugin/skills/tabpilot/SKILL.md` 与 `plugin.json` 补充商店引导**：
   - 当 `tabpilot_*` 首次检测到未连接 Chrome 扩展时，提示用户直接点击 Chrome Web Store / Edge 扩展商店链接一键安装（不再要求手动开开发者模式）。
3. **本地规范校验与提审**：
   - 运行 `agy plugin validate --strict ./plugin`（如本地未安装 `agy` CLI，可从 Antigravity 官网安装 CLI 后校验）；
   - 确保 `github.com/lyiot/tabpilot` 仓库已设为 **Public** 且包含 `LICENSE`、`README.md`、`PRIVACY.md`；
   - 前往 Antigravity 官方开发者文档里的 **Plugin Marketplace Submission Form** 提交公开仓库地址与个人品牌信息（支持个人开发者免费提交）。
