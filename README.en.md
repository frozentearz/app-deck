<p align="center">
  <img src="https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/logo.svg" width="96" height="96" alt="App-Deck logo" />
</p>

<h1 align="center">App-Deck</h1>

<p align="center">
  A local-first project deck and script console — unify service controls, TCP probing, live logs, and MCP in one browser tab.
</p>

<p align="center">
  <a href="https://github.com/frozentearz/app-deck/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/frozentearz/app-deck/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-475569?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/MCP-ready-6366f1?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/i18n-%E4%B8%AD%20%7C%20EN-06b6d4?style=flat-square" alt="i18n" />
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="docs/AGENT_GUIDE.md">API &amp; MCP Guide</a> · <a href="CHANGELOG.md">Changelog</a>
</p>

---

## Preview

![App-Deck Console Overview](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/en/overview.png)

| Topology (Markdown + Mermaid v11) | Report (GitHub Release Watch) |
| :---: | :---: |
| ![Fleet Topology](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/en/dock-mermaid.png) | ![GitHub Release Watch](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/en/dock-markdown.png) |

| JSON Output & Secret Masking | Typed Parameter Modal (File / Number / Toggle) |
| :---: | :---: |
| ![JSON Output & Secret Masking](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/en/dock-json.png) | ![Compress Video Modal](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/en/param-modal.png) |

---

## Highlights

| Feature | Description |
| :--- | :--- |
| **OS-Native KeepAlive** | Runs App-Deck itself as a passwordless user service (macOS `launchd` / Linux `systemd --user` / Windows `schtasks`) |
| **Dual-Mode Buttons** | `managed` (optional `pm2` start/stop) and `exec` (one-shot scripts, SSE live streaming, cancel) |
| **Multi-Format Dock** | Renders `text` (ANSI), collapsible `json` trees, and `markdown` with offline Mermaid v11 diagrams |
| **Typed Parameters** | Supports string, number, select, boolean, file/directory pickers, and masked `secret` inputs via `PARAM_*` env vars |
| **Native MCP Server** | Exposes 5 tools and `appdeck://` resources over `stdio` and `HTTP/SSE` |
| **Cross-Platform & Bilingual** | macOS, Linux, Windows (UTF-8/GBK auto-decode), full Chinese/English UI, dark/light themes, `⌘K` search |

---

## Architecture

![App-Deck Architecture](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/architecture.svg)

---

## Quick Start

**Requirements**: Node.js `>= 18`. `pm2` is **optional** (only needed for `managed` project buttons — App-Deck itself has zero pm2 dependency).

```bash
npm i -g app-deck
app-deck
```

Open <http://127.0.0.1:6969>. User data and logs stay isolated under `~/.app-deck/` (`0700` dir, `0600` files). Want to try all features immediately? Import [examples/demo-apps.json](examples/demo-apps.json) (Home & Device Control, Cloud & GitHub Watch, Developer Rescue Kit, and Network & Notify Bus).

> Note: Use `npm i -g app-deck` (not `npx`) when enabling the OS-native daemon service. To upgrade, run `npm update -g app-deck` and restart the service.

<details>
<summary>Run from source</summary>

```bash
git clone https://github.com/frozentearz/app-deck.git
cd app-deck
npm install && npm start
```

</details>

---

## OS-Native Service & Auto-Start

Toggle **Daemon** and **Auto-start** directly from the top-right **System Engine** menu:

| Platform | Backend | Behavior | Inspect Command |
| :--- | :--- | :--- | :--- |
| **macOS** | `launchd` (`LaunchAgent`) | `KeepAlive` restart + `AbandonProcessGroup`; separate startup-only label | `launchctl print gui/$(id -u)/com.app-deck.server` |
| **Linux** | `systemd --user` | `KillMode=process`, `Restart=always` when daemon enabled; manual hint if no D-Bus session | `systemctl --user status app-deck.service` |
| **Windows** | `schtasks` + detached PID | Logon task (UTF-8 XML, no 72h timeout); hidden background process tracked via PID file | `schtasks /Query /TN AppDeck` |

> On boot, if `pm2` is installed with no active processes and `dump.pm2` contains non-`app-deck` entries, App-Deck automatically runs `pm2 resurrect` once to restore saved managed projects.

---

## MCP Integration

Click **AI Docs** in the top bar to copy host-accurate MCP configuration:

```json
{
  "mcpServers": {
    "app-deck": {
      "command": "node",
      "args": ["/path/to/app-deck/src/mcp.js"],
      "env": { "APP_DECK_URL": "http://127.0.0.1:6969" }
    }
  }
}
```

Full REST API and MCP documentation: [docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md) (Chinese).

---

## Development

```bash
npm run dev      # watch mode
npm run check    # syntax check
npm test         # run node:test suite
```

---

## Links

- [Security Policy](SECURITY.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Vendored Dependencies](public/vendor/README.md)

---

## License

[MIT](LICENSE)
