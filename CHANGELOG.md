# Changelog

All notable changes to App-Deck are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.2] - 2026-12-23

### Fixed
- Switched README image links to absolute `raw.githubusercontent.com` URLs so images render properly on npmjs.com.

## [0.1.1] - 2026-12-23

### Added
- Enabled public npm package publishing (`npm i -g app-deck`): added `app-deck` CLI bin entry, `#!/usr/bin/env node` shebang on `src/index.js`, and explicit `files` whitelist in `package.json`.
- Updated `README.md` and `README.en.md` quick start guides to lead with `npm i -g app-deck`.

### Fixed
- Used explicit `APP_DECK_UNIT=startup` marker instead of `INVOCATION_ID` to detect Linux startup-only systemd units.
- Removed Node 20-only `--test-timeout=30000` flag from `package.json` test script for Node 18 compatibility; enforced timeout at CI job level.

### Historical (included in `v0.1.0`)

### Added
- Cross-platform OS-native user service manager (`src/service.js`): macOS `launchd` (`KeepAlive`, dual-label `com.app-deck.server` / `com.app-deck.startup`), Linux `systemd --user` (`KillMode=process`, `Restart=always/no`), and Windows `schtasks` (UTF-8 XML, `--win-daemon` PID sync).
- Automatic PM2 snapshot restore (`restoreManagedFromDump`) on App-Deck boot when PM2 has no active processes and `dump.pm2` contains non-`app-deck` entries.
- Unified brand icons (`favicon.svg`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`), `site.webmanifest`, and static `.png`/`.webmanifest` MIME support.
- Vector architecture diagram (`docs/images/architecture.svg`), GitHub Social Preview, and bilingual README (`README.md` / `README.en.md`).
- Repository governance files: `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, and `public/vendor/README.md`.

### Changed
- `/api/health` now returns `{ status, pid, daemon }` for deterministic port handover.
- `/api/system/daemon` and `/api/system/startup` are decoupled from `pm2Installed` and share a single mutex lock (`409` on concurrent calls).
- Upgraded transitive dependency `cross-spawn` from `7.0.6` to `7.1.2` (`npm audit --omit=dev` reports 0 vulnerabilities).

### Removed
- Removed personal runtime script test (`test/runtime-scripts.test.js`) to keep the public repository focused on App-Deck itself.

## [0.1.0] - 2026-11-10

### Added
- Native MCP Server (`src/mcp.js`) supporting `stdio` and `HTTP/SSE` transports, 5 tools (`list_apps`, `run_button`, `get_app_logs`, `get_app_status`, `stop_button`), and `appdeck://` resources.
- Typed button parameter schemas (`string`, `text`, `number`, `select`, `boolean`, `file`, `directory`, `secret`) with `PARAM_*` env injection and secret masking.
- Multi-format Dock rendering (ANSI text, collapsible JSON tree, Markdown via `marked`, offline Mermaid v11 diagrams) with strict sanitization (`public/sanitize.js`).
- Local media streaming proxy (`/api/media`) with `realpath` sandboxing, Range support, and MIME whitelisting.
- Batch TCP port probing (`/api/apps/status`), SSE live log streaming, pinned projects, quick terminal launcher, Obsidian dark/light themes, and full Chinese/English i18n.
