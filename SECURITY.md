# Security Policy

## Security Model

App-Deck is a **local-first control panel** capable of executing configured shell commands, managing background services, and exposing tools via MCP. Treat access to its HTTP port (`6969` by default) as equivalent to local shell access under the running user.

Key built-in safeguards:

- **Loopback binding by default**: Listens on `127.0.0.1:6969` unless `APP_DECK_HOST` is explicitly overridden.
- **Cross-site protection**: Validates `Host`, `Origin`, `Referer`, and `Sec-Fetch-Site` headers to block external sites and DNS rebinding attacks.
- **Strict HTML/SVG sanitization**: Button outputs (Markdown, JSON, Mermaid) are rendered with `securityLevel: 'strict'` and DOM sanitization ([`public/sanitize.js`](public/sanitize.js)).
- **Media sandbox**: `/api/media` enforces `realpath` containment, MIME whitelisting, and blocks access to `~/.app-deck/` and symlinks pointing outside allowed directories.
- **Secret parameter masking**: Parameters declared as `type: "secret"` are masked (`***`) before persisting to `history.json` or storing in browser `localStorage`.
- **File permissions**: `~/.app-deck/` is created with mode `0700`; data files (`apps.json`, `history.json`) are enforced at `0600`.

## Deployment Guidance

- **Do not** expose App-Deck directly to the public internet without a reverse proxy, TLS, and strong authentication.
- When accepting untrusted parameter inputs in shell commands, always reference `"$PARAM_<KEY>"` (environment variable injection) instead of raw `{{key}}` template substitution.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities. Report them privately via [GitHub Security Advisories](https://github.com/frozentearz/app-deck/security/advisories/new) with reproduction steps, affected commit/version, and impact.
