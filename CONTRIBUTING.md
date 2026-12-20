# Contributing to Fullscreen DP AI

Thanks for helping! 🎉

## Quick start

```bash
git clone https://github.com/muneebrahmancmd/fullscreen-dp-ai.git
cd fullscreen-dp-ai
cp .env.example .env
corepack enable && corepack prepare pnpm@10.15.0 --activate
PUPPETEER_SKIP_DOWNLOAD=true pnpm install --frozen-lockfile
pnpm run typecheck:libs
pnpm --filter @workspace/api-server run build
cd artifacts/api-server && PORT=8080 DEMO_MODE=true node ./dist/index.mjs
```

- Demo mode shows the full UI without Google login — perfect for frontend work.
- WhatsApp flow needs Chromium (`apt install chromium` on Debian/Ubuntu, or use Docker).

## Where things live

| Path | What |
|---|---|
| `artifacts/api-server/src/` | Express API, auth, WhatsApp agent (`lib/whatsapp.ts`) |
| `artifacts/api-server/public/` | The real UI (plain HTML/CSS/JS) |
| `artifacts/fullscreen-dp/public/` | Mirror of the UI for the Vite artifact — **keep both copies in sync** |
| `lib/api-spec/` | OpenAPI spec (source of truth for API types) |

## Rules

1. **Sync the two public folders.** If you change `artifacts/api-server/public/*`, copy the same change to `artifacts/fullscreen-dp/public/*`.
2. `pnpm --filter @workspace/api-server run typecheck` and `run build` must pass. CI runs both + a smoke test.
3. Small PRs, one concern each. Describe how you tested (demo mode? real WhatsApp number?).
4. No secrets in code or commits. Config goes through env vars (`.env.example` documents them).
5. Be kind — see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Good first issues

Look for the `good-first-issue` label. If you're picking something up, comment first so we don't duplicate work.

## Reporting bugs

Use the bug template. Include: what you did, what happened, browser + phone model, and server logs (redact phone numbers!). Never post pairing codes or access codes in issues.
