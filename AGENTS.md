# Repository Guidance

## Layout

- `extensions/<name>/` — Manifest V3 Chrome extensions (`llm_scraper`, `llm_youtube_transcripts`, `full_page_screenshot`), each directly loadable via `chrome://extensions/`. Each has its own `AGENTS.md`.
- `tools/` — shared public-repo hygiene scanner (`hygiene.mjs`), release packager (`package-ext.mjs`), and Playwright extension harness (`ext-harness.mjs`, `smoke.spec.mjs`).
- `.githooks/` — local `pre-commit` and `pre-push` hygiene hooks.
- `.github/workflows/ci.yml` — CI workflow for hygiene, gitleaks, lint, unit tests, and E2E tests.

## Commands

- `npm ci --ignore-scripts` — install dev dependencies.
- `npm run hooks` — configure `core.hooksPath` to `.githooks`.
- `npm run check` — run hygiene, lint, unit tests, and Playwright E2E tests.
- `npm run test:scraper`, `npm run test:youtube`, `npm run test:fullpage` — unit tests for one extension.
- `npm run package [name]` — build clean release ZIPs in `dist/<name>-v<version>.zip` with root `LICENSE`.

## Browser Testing & Harness

- Use `node tools/ext-harness.mjs` (and `npm run e2e`) for automated browser verification.
- The harness runs Playwright's bundled Chromium rather than branded Chrome, because branded Chrome 137+ disables `--load-extension`.
- Keep all E2E tests offline-only using Playwright request routing (`context.route`) and local fixtures; never depend on live external sites or network calls.

## Public Hygiene Rules

- Never commit secrets, personal paths, private networks or RFC1918/Tailscale IPs, non-noreply emails, or forbidden artifacts (`.env*`, keys, profiles, zips, files > 1 MiB).
- Run `npm run hygiene` before pushing; use an inline `hygiene-allow: <rule>` pragma only for documented synthetic test fixtures.
- Never hard-code personal usernames, hostnames, or private repository references in code, tests, docs, or commit messages.
