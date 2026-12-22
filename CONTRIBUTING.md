# Contributing to App-Deck

Thanks for contributing! App-Deck stays small, dependency-light, and cross-platform.

## Local Setup

- **Node.js** `>= 18`
- **pm2** (optional, only required when exercising `managed` project buttons)

```bash
npm install
npm start        # http://127.0.0.1:6969
npm run dev      # watch mode
npm test         # full node:test suite
npm run check    # syntax check across src/ and test/
```

## Guidelines

1. **Keep changes minimal and focused** — avoid unrelated refactors or unnecessary dependencies.
2. **Test first** — cover public behavior and edge cases in `test/*.test.js`. Never leave tests mutating the host's `~/.app-deck/`, `~/.pm2/`, or `~/Library/LaunchAgents/`.
3. **Cross-platform awareness** — keep macOS (`launchd`), Linux (`systemd --user`), and Windows (`schtasks` / GBK/UTF-8 decoding) paths aligned.
4. **i18n parity** — any new UI label in `public/index.html` or `public/app.js` must be added to both `I18N.zh` and `I18N.en` in `public/i18n.js` (enforced by `test/frontend.test.js`).
5. **Commit messages** — `<type>: <concise description>`, e.g. `fix: handle empty dump.pm2 on startup`.

## Submitting a Pull Request

- Ensure `npm run check` and `npm test` pass cleanly.
- Do not commit personal project configs, tokens, or generated screenshots unless intentionally updating documentation assets.
