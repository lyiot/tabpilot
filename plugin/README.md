# TabPilot

Connect **Google Antigravity** directly to your real logged-in Chrome/Chromium browser via a 100% local, zero-dependency MCP bridge (`127.0.0.1:19222`) and lightweight MV3 extension — no `--remote-debugging-port`, no 60-second Allow popups, and zero cloud relays.

## Highlights
- **Real Logged-In Chrome**: Reuse your existing signed-in tabs without repeated QR logins.
- **Parallel Colored Tab Groups**: Open up to 10 pages in parallel in an isolated `Pilot·<name>` group without stealing focus, and clean up in one click.
- **Fast Batched Actions & Zero-Popup Uploads**: Fill multi-step forms (reimbursements, OA portals, CMS drafts) and attach local files silently via CDP FileChooser interception.
- **Canvas Spreadsheets (Feishu / DingTalk / Google Sheets)**: Batch-write cells & formulas via `MAIN`-world `ClipboardEvent` without touching your OS clipboard.
- **Human-AI Collaboration & Local Security**: Adaptive Aurora edge glow, in-page `指点` (Point & Act), `Esc` instant stop, `Only Pilot Tab Group` scope lock, and a Sensitive Domain Denylist.

## Setup
1. Install Node.js ≥ 20 and clone/install from [github.com/lyiot/tabpilot](https://github.com/lyiot/tabpilot).
2. Load the Chrome/Edge extension (`extension/` or store listing once approved).
3. Run `node install.mjs --doctor` to verify live connectivity.
