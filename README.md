# 🖼️ Fullscreen DP AI

**Set your WhatsApp profile picture in FULLSCREEN — no crop, no modded apps, free forever.**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Stars](https://img.shields.io/github/stars/muneebrahmancmd/fullscreen-dp-ai?style=social)](https://github.com/muneebrahmancmd/fullscreen-dp-ai/stargazers)

**Live Demo:** https://fullscreen-dp-ai--munaseedance.replit.app

## The problem

WhatsApp crops every profile picture into a small square. Your full photo is lost.

## The solution

Connect WhatsApp with a pairing code, upload your photo, and Fullscreen DP AI processes it to full 1080×1440 and sets it automatically — with live step-by-step progress. Your full picture, exactly the way you wanted it, without any scam tricks and without any modded or fake WhatsApp apps.

## Features

- 📱 Fullscreen DP (1080×1440) without crop
- 🔗 Pairing-code connect — no modded/fake WhatsApp apps
- ⚡ Real-time progress via Socket.io
- 🔐 Google OAuth login + access-code gate
- 🖼️ View & download DPs in HD
- 🐳 One-command Docker self-host, MIT licensed

## How it works

1. Connect your WhatsApp to the agent in the app.
2. Upload the picture you want as your profile picture.
3. The agent sets it for you, fullscreen, without any crop.

## Deploy your own (free)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/muneebrahmancmd/fullscreen-dp-ai)

Or locally:

```bash
git clone https://github.com/muneebrahmancmd/fullscreen-dp-ai.git
cd fullscreen-dp-ai
pnpm install
pnpm --filter @workspace/api-server run dev
```

## Environment Variables

Set these in your host's environment settings (Render, Replit, etc.) — never commit real values. See `.env.example` for the full list.

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` | yes | Server port (8080) |
| `APP_URL` | yes | Public URL, used for the Google OAuth callback |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | yes | Google login |
| `SESSION_SECRET` | yes | Session signing (long random string) |
| `MASTER_ACCESS_CODE` | yes | Access-code gate value |
| `ADMIN_EMAIL` | no | Admin account email |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `NOTIFY_EMAIL` | no | Email notifications (skipped if unset) |

Deploy on Render with the included `render.yaml` (free Docker web service); secret values are entered in the Render dashboard, not in this repo.

## Architecture

- **API:** Express 5 + Socket.io 4 + Passport (Google OAuth), port 8080
- **WhatsApp:** whatsapp-web.js + Puppeteer (system Chromium)
- **Images:** Sharp (1080×1440 fit-contain)
- **DB:** lowdb JSON · **Frontend:** plain HTML/CSS/JS served by the API server
- **Monorepo:** pnpm workspaces, Node 24, TypeScript 5.9

## FAQ

**Is it free?** Yes — open source, self-hostable on free tiers.
**Is my WhatsApp safe?** It uses the standard pairing-code flow; disconnect anytime from WhatsApp → Linked Devices.
**Why does the free demo sleep?** Free hosts spin down when idle; first load may take ~30–60s.

## Contributing

Issues and PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). If this helped you, a ⭐ star helps others find it.

## Author

**Muneeb Rehman** — https://github.com/muneebrahmancmd · Creative Developer from Pakistan

## License

MIT — see [LICENSE](LICENSE).
