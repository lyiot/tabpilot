# TabPilot Privacy Policy

Last updated: December 30, 2026

TabPilot is an open-source, local-first Chrome/Chromium browser extension and local MCP bridge designed to connect AI coding assistants on your own computer to your browser.

## 1. Local-Only Architecture — Zero External Data Collection
- **No remote servers**: TabPilot communicates exclusively over your local loopback interface (`127.0.0.1`, default port `19222`). It never sends browsing history, page contents, DOM snapshots, screenshots, cookies, credentials, or form data to any cloud server operated by the author or any third party.
- **No telemetry or analytics**: The extension contains zero tracking scripts, analytics SDKs, advertisements, or external network beacons.

## 2. How Permissions Are Used
- `tabs` / `tabGroups`: List open tabs, open requested URLs, and isolate AI-opened tabs inside dedicated color-coded `Pilot·<name>` Tab Groups.
- `scripting`: Extract readable page text, build compact element snapshots, perform DOM interactions, and display the in-page Aurora status indicator and Pause/Point bar when invoked by your local AI agent.
- `debugger`: Attached strictly **on demand** only for actions that require Chrome DevTools Protocol capabilities (trusted key/mouse input, silent FileChooser uploads, console/network diagnostics, or PDF capture) and detached automatically once the action completes.
- `downloads`: Inspect completion status of files explicitly downloaded during a local automation workflow.
- `storage`: Save user preferences locally in Chrome (`scopeMode`, `blockedDomains`, HUD preferences).
- `<all_urls>`: Allows the user to work across any website they explicitly ask their local AI assistant to inspect or automate, subject to the user's configured Scope Mode (`Only Pilot Tab Group` vs `All Tabs`) and Sensitive Domain Denylist.

## 3. User Controls & Security Boundaries
- **Scope Restriction**: Users can lock automation strictly to `Pilot` Tab Groups in the extension Options page.
- **Sensitive Domain Denylist**: Users can block banking, password managers, or any custom domain from being opened, read, or controlled.
- **Instant Takeover**: Pressing `Esc` or clicking `Pause` immediately halts execution and blocks reads/screenshots.
- **Local Authentication**: The local bridge validates per-user random tokens (`X-Bridge-Token`) and restricts WebSocket connections strictly to `chrome-extension://` origins.

## 4. Open Source & Contact
Full source code is publicly auditable under the MIT License at:  
https://github.com/lyiot/tabpilot

For privacy questions or security reports, open an issue on GitHub or contact `cauzyx@gmail.com`.
