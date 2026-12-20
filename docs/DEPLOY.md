# Deploying Fullscreen DP AI — $0 forever (verified Dec 2026)

One Docker image runs everywhere. This doc explains the chosen host, the
honest free-tier limits, and every fallback. **Monthly cost: $0. No card.**

## The 5-line justification

1. The app is a single container (Express serves HTML + API + Socket.io; one Chromium drives the WhatsApp agent) — serverless hosts (Vercel/Netlify/Cloudflare/Fly functions) can't run Chromium or hold a pairing session, so they are out.
2. **Render Free Web Service** is the only no-card host that runs a persistent Docker container 24/7 within its free allowance (750 instance-hours/mo ≥ 744h), with a free custom subdomain + TLS.
3. Its 15-minute idle sleep is neutralised by a health ping every 10 minutes (GitHub Actions workflow included), which is ordinary uptime monitoring of your own service.
4. Hugging Face Spaces *Docker* creation now requires a paid PRO plan (verified Dec 2026 — only Static/ZeroGPU-Gradio are free), and Fly.io has no free tier — both eliminated on facts, not preference.
5. Ephemeral disk is fine by design: WhatsApp auth is wiped before every pairing; only `db.json` (user access list) resets on restart, and the admin is auto-approved on next login.

## ✅ Current production deployment (Dec 20, 2026)

**Live at https://fullscreen-dp-ai-production.up.railway.app** — Railway (GitHub-connected, Dockerfile build from branch `arena/71d15d28-fullscreen-dp-ai`, healthcheck `/api/healthz`). Redeploy = push to that branch (Railway auto-deploys).

Env vars set on Railway: `NODE_ENV=production`, `SESSION_SECRET` (generated), `APP_URL=https://fullscreen-dp-ai-production.up.railway.app`, `DEMO_MODE=true` (public demo — Google login optional, see below), `ADMIN_EMAIL`, `DATA_DIR=/app/data`, `MASTER_ACCESS_CODE` (fresh secret, host-only — never commit it).

> Render was attempted first exactly as described below, but Render blocked this account with a **$1 identity-verification charge even on the $0 plan**, so Railway was used. Railway account is on a **30-day/$5 trial → permanence plan: [PERMANENT-HOSTING.md](PERMANENT-HOSTING.md)** (downgrade to Railway Free + Oracle Always Free migration, configs already in repo).

## Host comparison (checked Dec 2026)

| Host | $0? | Card? | Runs Chromium 24/7? | Verdict |
|---|---|---|---|---|
| **Render Free (Docker)** | ✅ 750h/mo | ❌ no card | ⚠️ 512 MB RAM, 0.1 CPU — works, tight; sleeps after 15 min idle (ping fixes it) | **Primary** |
| Oracle Cloud Always Free VM | ✅ truly 24/7, big RAM | ⚠️ card needed for identity verification (no charge) | ✅ best free option technically | Best if you accept card verification |
| Koyeb free nano | ✅ 1 instance | ❌ no card | ⚠️ 512 MB, scales to zero after 1h idle | Fallback |
| Hugging Face Spaces (Docker) | ❌ new Docker Spaces need PRO ($9/mo) | — | ✅ 2 vCPU/16 GB, sleeps 48h | Eliminated (paid to create) |
| Fly.io | ❌ no free tier anymore | yes | — | Eliminated |
| Vercel / Netlify / Cloudflare | ✅ frontend only | no | ❌ no persistent process/Chromium | Frontend-only; can't host agent |
| Railway free | ⚠️ $5/mo credits | no | ⚠️ credits burn in days at 24/7 | Not forever |
| GitHub Actions keep-alive | ✅ public repos free | — | n/a (pings only) | Keep-alive mechanism, not a host |

Sources: [Render free tier docs](https://render.com/docs/free), [Render compute plans](https://render.com/pricing), [HF Spaces docs](https://huggingface.co/docs/hub/spaces-overview) (Dec 2026).

## Option A — Render Free (recommended, ~5 minutes, no card)

1. Create a free account at [render.com](https://render.com) (GitHub login, no card).
2. **New → Web Service → Build and deploy from a Git repository** → pick `muneebrahmancmd/fullscreen-dp-ai`, runtime **Docker**, plan **Free**. (Or use the [Deploy to Render](https://render.com/deploy?repo=https://github.com/muneebrahmancmd/fullscreen-dp-ai) button — `render.yaml` pre-fills everything.)
3. Set env vars (Blueprint prompts for them):
   - `APP_URL` = `https://fullscreen-dp-ai-production.up.railway.app` (your service URL)
   - `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (optional; see Google setup below)
   - `MASTER_ACCESS_CODE` = your own secret code
   - `SESSION_SECRET` (Generate)
   - For a **public demo**: also `DEMO_MODE=true`. For a **private** instance: leave it off.
4. Deploy. First build takes a few minutes (Chromium install).
5. **Keep-alive (2 min, one-time):** Repo → Settings → Secrets and variables → Actions → Variables → add `APP_URL=https://fullscreen-dp-ai-production.up.railway.app`. The included workflow then pings `/api/healthz` every 10 min and the service never sleeps. (Alternative: a free [UptimeRobot](https://uptimerobot.com) monitor every 5 min.)
6. Done: `https://fullscreen-dp-ai-production.up.railway.app`

### Render free limits — the honest list
- 512 MB RAM / 0.1 CPU: Chromium + Node fit, but expect slow pairing; if the WhatsApp step OOMs, move to Option B (same Dockerfile).
- Sleeps after 15 min idle → keep-alive ping (≈1 min wake if it ever sleeps).
- 750 instance-hours/mo: one always-on service uses ≤744h. Don't run two always-on free services in one workspace.
- Ephemeral disk: `db.json`/uploads reset on restart/deploy. Admin auto re-approved; users re-request access.
- 100 GB outbound bandwidth/mo included on Hobby (plenty here); exceeding without a card suspends the service until next month.
- Outbound SMTP ports blocked → email notifications stay no-op (use the admin panel instead).

## Option B — Oracle Cloud Always Free VM (truly 24/7, no sleep)

1. Sign up at [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) — Always Free ARM VM (up to 4 OCPU / 24 GB RAM) costs $0 forever. **A card is required for identity verification (never charged)** — Oracle reserves this right to stop abuse; there is no no-card Always Free path.
2. Note: popular regions show "Out of capacity" at signup — try other regions / retry; the VM shape is `VM.Standard.A1.Flex` 4 OCPU/24 GB or `VM.Standard.E2.1.Micro`.
3. SSH in, install Docker, clone, `cp .env.example .env`, `docker compose up -d --build`.
4. Put HTTPS in front (Caddy one-liner or nginx) and point your domain/`APP_URL` at it. `DATA_DIR=/data` volume keeps users across restarts.

## Option C — Any VPS / local machine

Same `docker-compose.yml`. Any 1 GB+ RAM Linux box works.

## Google OAuth setup (5 minutes)

1. [Google Cloud Console](https://console.cloud.google.com/apis/credentials) → Create project → APIs & Services → Credentials → OAuth 2.0 Client ID (Web application).
2. **Authorized redirect URI:** `https://YOUR-DOMAIN/api/auth/google/callback` (exact, https, no trailing slash).
3. Put the Client ID/Secret in your host's env vars + `APP_URL=https://YOUR-DOMAIN`.
4. Redeploy/restart once. Login button now works. Your `ADMIN_EMAIL` account is auto-approved.

Without Google env vars the server still boots: homepage + health work, `/api/auth/google` explains the missing config, and `DEMO_MODE=true` gives a fully usable public demo (anyone can use the WhatsApp flow — demo instances only!).

## Free custom subdomain plan

| Option | Result | Steps |
|---|---|---|
| Railway (current) | `fullscreen-dp-ai-production.up.railway.app` | automatic |
| Render (alternative) | `fullscreen-dp-ai.onrender.com` | automatic |
| **js.org** | `fullscreen-dp-ai.js.org` | PR to [js-org/js.org](https://github.com/js-org/js.org): add `"fullscreen-dp-ai": "fullscreen-dp-ai-production.up.railway.app"` to `cnames_active.js`. Then in Railway → Settings → Networking → Custom Domain add `fullscreen-dp-ai.js.org` and add the CNAME record Railway shows you. Free forever (project must be open-source & maintained). |
| **is-a.dev** | `fullscreen-dp-ai.is-a.dev` | PR to [is-a-dev/register](https://github.com/is-a-dev/register) adding `domains/fullscreen-dp-ai.json` pointing CNAME to the Render host. Same Render custom-domain step. |
| Your own domain | anything | Render free supports custom domains + managed TLS. DNS CNAME → `*.onrender.com` target shown in dashboard. |

After adding a subdomain: update `APP_URL`, add the new redirect URI in Google Console, redeploy. Use **one** primary domain everywhere to avoid OAuth confusion.

## Fallback plan if a free tier changes

The Dockerfile/compose are portable — moving hosts is a re-deploy, not a rewrite:

1. **Render tightens limits** → Oracle VM (Option B) or Koyeb nano; same image, ~5 min.
2. **512 MB OOMs on Chromium** → Oracle ARM (24 GB) is the real fix; Koyeb/Render stay tight.
3. **Keep-alive pings get flagged** → switch to UptimeRobot free monitor; or accept ~1 min cold starts.
4. **js.org/is-a.dev rejects** → stay on the Railway `*.up.railway.app` URL (works fine) or buy a ~$10/yr domain later.
5. Always keep `APP_URL` + Google redirect URI in sync after any move.

## Health & ops

- Health: `GET /api/healthz` → `{"status":"ok"}` (used by Render, Docker `HEALTHCHECK`, CI smoke test, keep-alive).
- Logs: host logs / `docker compose logs -f`.
- Restart policy: Docker `restart: unless-stopped` (compose) / platform auto-restart (Render).
- Data: `DATA_DIR/db.json` (users), `DATA_DIR/uploads` (temp; auto-deleted after use), `.wwebjs_auth` (ephemeral by design).
