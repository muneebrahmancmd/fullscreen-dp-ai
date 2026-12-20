# Fullscreen DP AI

![Fullscreen DP AI — WhatsApp DP in full size, zero crop](docs/assets/hero-before-after.png)

<div align="center">

**Your WhatsApp DP, in full. No crop. No black bars. No modded apps.**

[![CI](https://github.com/muneebrahmancmd/fullscreen-dp-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/muneebrahmancmd/fullscreen-dp-ai/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-24-green.svg)](https://nodejs.org/)
[![Stars](https://img.shields.io/github/stars/muneebrahmancmd/fullscreen-dp-ai?style=flat)](https://github.com/muneebrahmancmd/fullscreen-dp-ai/stargazers)

**[Live Demo](https://fullscreen-dp-ai-production.up.railway.app)** · [Deploy your own in 3 min (free)](docs/DEPLOY.md) · [Report a bug](https://github.com/muneebrahmancmd/fullscreen-dp-ai/issues/new) · [Contributing](CONTRIBUTING.md)

</div>

> **The problem:** WhatsApp crops every profile picture into a small square — your full photo is lost.
> **The fix:** Fullscreen DP AI connects to WhatsApp with an 8-digit pairing code, processes your photo to a fullscreen 9:16 image, and sets it for you — exactly as you shot it.
> **No scams, no fake/modded WhatsApp apps, no payment.** Official WhatsApp Web + open-source code you can audit.

## ✨ Features

- 📱 **Fullscreen 9:16 WhatsApp DP** — full photo shown when your DP is tapped, no square crop
- 🔗 **8-digit pairing code** — no QR-scan hassle, links your number in seconds
- 🖼️ **AI-grade image processing** — Sharp resizes your photo to 360×640 (fullscreen) + 96×96 (chat-list circle)
- ⚡ **Real-time progress** — Socket.io step-by-step status while everything happens
- 🔐 **Google login + access codes** — admin approval panel, grant/revoke per user
- 📤 **"Made with" share card** — one-tap share to WhatsApp/X + star button after every successful DP set
- 🆓 **$0 hosting** — live on Railway now; deploy free on Render/Railway (Docker), or self-host anywhere with the included `docker-compose.yml` (see [permanence plan](docs/PERMANENT-HOSTING.md))

## 🚀 Quick start

### 1. Use the live demo
Open the [live demo](https://fullscreen-dp-ai-production.up.railway.app), upload a photo, enter your WhatsApp number, type the pairing code on your phone — done.

### 2. Deploy your own — free forever, no card

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/muneebrahmancmd/fullscreen-dp-ai)

> **Current live host: Railway** (this repo's `railway.toml` + Dockerfile auto-deploy on push to the branch). Render's button works too — note Render may ask for a $1 identity-verification charge on some accounts; Railway/GitHub login needs no card. Permanence after the Railway trial: **[docs/PERMANENT-HOSTING.md](docs/PERMANENT-HOSTING.md)**.

One click, or follow the step-by-step in **[docs/DEPLOY.md](docs/DEPLOY.md)** (Railway / Render / Oracle VM / any VPS / local Docker — same Dockerfile everywhere).

### 3. Run locally

```bash
git clone https://github.com/muneebrahmancmd/fullscreen-dp-ai.git
cd fullscreen-dp-ai
cp .env.example .env        # fill in your values
corepack enable && corepack prepare pnpm@10.15.0 --activate
pnpm install --frozen-lockfile
pnpm --filter @workspace/api-server run build
cd artifacts/api-server && PORT=8080 node ./dist/index.mjs
# → http://localhost:8080
```

> WhatsApp linking runs over the WhatsApp Multi-Device protocol (Baileys). No browser or Chromium is needed.

## 🏗️ Architecture

Single Docker container — Express serves the frontend, API and WhatsApp agent from one origin (no CORS/proxy headaches, one OAuth callback):

```
Browser ──HTTPS──▶ Express (artifacts/api-server)
                     ├─ static HTML        /  /login.html  /verify.html  /admin.html
                     ├─ REST API           /api/me  /api/verify-code  /api/start
                     ├─ Socket.io          /api/socket.io  (progress + pairing code)
                     ├─ Google OAuth       /api/auth/google  (Passport)
                     ├─ lowdb (JSON)       users + access flags  (DATA_DIR)
                     └─ WhatsApp agent     Baileys (WhatsApp WebSocket protocol) + Sharp
                          pairing code → setProfilePicture(fullscreen) → auto-logout
```

Why one container and not serverless? The WhatsApp agent needs a persistent live WebSocket session — Vercel/Netlify/Cloudflare functions can't run it. Full reasoning + free-tier comparison: **[docs/DEPLOY.md](docs/DEPLOY.md)**.

## 🔧 Configuration

| Variable | Required | Notes |
|---|---|---|
| `PORT` | auto | Injected by host; defaults to `8080` |
| `APP_URL` | for Google login | Public URL, no trailing slash. OAuth callback = `$APP_URL/api/auth/google/callback` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | for Google login | [Google Cloud Console](https://console.cloud.google.com/apis/credentials) |
| `SESSION_SECRET` | production | Long random string |
| `MASTER_ACCESS_CODE` | access gate | Code users redeem on `/verify.html` |
| `ADMIN_EMAIL` | admin | Auto-approved; manages users at `/admin.html` |
| `DEMO_MODE` | demo only | `true` = public demo, no login gate. **Never on a private instance** |
| `DATA_DIR` | optional | Writable dir for `db.json` + uploads (persistent volume) |

## 🗺️ Roadmap

- [ ] View & download anyone's DP in HD (no crop)
- [ ] Blur-fill background instead of black bars (optional)
- [ ] Multi-image / status-video maker
- [ ] Docker Hub published image + `docker compose` one-liner
- [ ] i18n (Urdu/Roman Urdu UI toggle)

## ❓ FAQ

**Is this a modded/fake WhatsApp?**
No. It uses the WhatsApp Multi-Device protocol via Baileys (an unofficial, open-source client library) with a QR code or pairing code — the same Linked Devices flow WhatsApp itself offers. It logs itself out right after setting your DP.

**Is it free?**
Yes — MIT-licensed code, and the included deployment runs on a $0 free tier. No premium plan, no ads.

**Will my number get banned?**
WhatsApp automation always carries some risk on any unofficial client; this tool connects briefly, sets one DP, and immediately unlinks. Use your own judgment and don't spam it.

**Why did my users' access reset after a deploy?**
Free tiers have ephemeral disks. `db.json` resets on restart — the admin is auto-approved on next login, everyone else re-requests (or redeems the access code). Set `DATA_DIR` to a volume for persistence.

**Google login says `redirect_uri_mismatch`?**
Register exactly `$APP_URL/api/auth/google/callback` (https, no trailing slash) in Google Cloud Console. See [docs/DEPLOY.md](docs/DEPLOY.md).

## 🤝 Contributing

PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Good first issues are labelled.

## 📄 License

MIT — see [LICENSE](LICENSE). Made by [Muneeb Rehman](https://github.com/muneebrahmancmd).
