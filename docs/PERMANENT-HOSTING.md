# Permanent hosting plan — after the Railway trial

**Current production:** https://fullscreen-dp-ai-production.up.railway.app (Railway, Dockerfile, branch `arena/71d15d28-fullscreen-dp-ai`, deployed Dec 20, 2026).
**Monthly cost today: $0.** This doc covers what happens when the trial credit ends, and the config-as-code already in this repo makes migration a re-deploy, not a rewrite.

## Trial expiry — exact math

Railway's trial is a **one-time $5 credit that expires in 30 days**; when it ends or the credit runs out, running deployments stop until you downgrade or upgrade [1](https://railway.com/pricing) [3](https://docs.railway.com/pricing/free-plan).

- **Hard date:** trial started at signup ≈ **Dec 20, 2026 → expires ≈ Jan 19, 2027**.
- **Burn-rate estimate:** Railway bills ~$10/GB-RAM/month + $20/vCPU/month [5](https://outplane.com/blog/railway-pricing). This app idles at roughly 0.2–0.4 GB (Node+Express; Chromium only spins up during a pairing) ≈ **$2–5/month**, so credit *usage* would last ~30–60 days — the **30-day cap binds first (Jan 19, 2027)**. Check the real burn in Railway → Usage; if it trends higher, migrate earlier.
- **After trial (bridge, zero migration):** downgrade Trial → **Free plan** in the Railway dashboard (Plans page). Free is $0 with a small monthly usage credit — Railway's pricing table lists **$1/month** [1](https://railway.com/pricing) (its FAQ page says $5/month [2](https://railway.com/pricing) — pages conflict; plan for $1). At $1, always-on lasts roughly 7–15 days/month, then the service stops until the next cycle [3](https://docs.railway.com/pricing/free-plan). Free services **sleep when idle and wake on the next request** [2](https://railway.com/pricing): with the existing keep-alive pings they stay awake while credit lasts; without pings they sleep and the first WhatsApp attempt after a wake may need one retry while Chromium warms up. **URL and env vars do not change on downgrade.**

## Chosen permanent host: Oracle Cloud Always Free (ARM VM) + existing `docker-compose.yml`

Why: genuinely permanent (no trial, no expiry), truly 24/7 (no sleep), enough RAM for Chromium (ARM allowance is now **2 OCPUs / 12 GB** — halved in June 2026 from 4/24 [1](https://fastero.com/blog/oracle-cloud-free-tier)).

Honest catches (verified Dec 2026):
- **Card required for identity verification** (temporary authorization hold; Always Free resources are never charged) [3](https://www.oracle.com/cloud/free). Prepaid/virtual/single-use cards are rejected [1](https://fastero.com/blog/oracle-cloud-free-tier).
- **Capacity:** ARM hosts are often "out of capacity" in popular regions — pick another region or retry over days [1](https://fastero.com/blog/oracle-cloud-free-tier).
- **Idle reclaim:** a VM using <20% at the 95th percentile (CPU, network, and on A1 also memory) over 7 days "may be reclaimed"; 90 days stopped/inactive can be permanently deleted (starting it resets the count) [1](https://fastero.com/blog/oracle-cloud-free-tier). Mitigation: real user traffic, the keep-alive health pings, and checking the instance weekly — keep backups off the VM.

### Migration steps (same env vars, same Dockerfile)

1. Sign up free at https://www.oracle.com/cloud/free (card verification only, no charge). Choose a region with A1 capacity; create a VM (`VM.Standard.A1.Flex`, 2 OCPU / 12 GB, Ubuntu).
2. SSH in and install Docker + Compose (official Docker docs).
3. `git clone https://github.com/muneebrahmancmd/fullscreen-dp-ai.git && cd fullscreen-dp-ai`
4. `cp .env.example .env` — copy the **same values as Railway** from the Railway dashboard (including your existing `SESSION_SECRET` and `MASTER_ACCESS_CODE`; never commit `.env`). Set `APP_URL` to your domain or instance IP.
5. `docker compose up -d --build` (repo's `docker-compose.yml`: restart `unless-stopped`, `DATA_DIR=/data` volume persists users/uploads).
6. HTTPS: install Caddy and add a site block `your-domain { reverse_proxy localhost:8080 }` (automatic TLS), point DNS A-record at the VM.
7. Update: `APP_URL` everywhere (host env, repo Actions variable for keep-alive), Google OAuth redirect URI if enabled. Old Railway URL can redirect or be retired.

**Single login click Muneeb needs (only for this permanent step):** the Oracle signup with card verification. Everything else is repo files.

## Eliminated hosts (verified Dec 2026 — do not re-try)

| Host | Why eliminated (evidence) |
|---|---|
| Koyeb | **No free plan for new users since Feb 2026** — Pro $29/mo + credit-card $29 pre-authorization [4](https://agentdeals.dev/hosting-free-tier-comparison-2026) [5](https://github.com/ePlus-DEV/free-tier-hub/pull/292). Grandfathered free instance exists only for pre-2026 Starter orgs [1](https://www.koyeb.com/docs/faqs/pricing) |
| Northflank Sandbox | $20/mo resources, always-on — but **"a valid payment method is required"** [1](https://northflank.com/pricing) [2](https://xcloud.host/best-free-docker-hosting/) |
| Render Free | Blocked Muneeb's account with a **"$1 to verify your identity"** charge even on the $0 plan (observed Dec 20, 2026). Otherwise viable (750h/mo, 15-min sleep) — `render.yaml` kept ready if terms change |
| Hugging Face Spaces (Docker) | Creating Docker Spaces requires a paid PRO plan; only Static/ZeroGPU-Gradio are free [4](https://huggingface.co/docs/hub/main/spaces-overview.md) |
| Fly.io | No free tier |
| Vercel/Netlify/Cloudflare | Cannot run persistent Chromium/WhatsApp agent (serverless) |

## Config-as-code inventory (already in repo — migration needs no code changes)

- `Dockerfile` — the one image (Chromium + build + `/api/healthz` HEALTHCHECK)
- `railway.toml` — current Railway deploy (Docker builder + healthcheck)
- `docker-compose.yml` — Oracle/VPS deploy (volumes + auto-restart)
- `render.yaml` — Render Blueprint (ready if its verification policy changes)
- `.env.example` — every env var, documented
- `.github/workflows/keep-alive.yml` — pings `${APP_URL}/api/healthz` every 10 min (update the repo variable on migration)

**Bottom line:** stay on Railway through the trial (≈Jan 19, 2027), downgrade to Railway Free as the zero-effort bridge (same URL), and move to Oracle Always Free via `docker compose` whenever you're ready for a permanent 24/7 home. Cost at every step: **$0**.
