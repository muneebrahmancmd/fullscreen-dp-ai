# Launch kit — copy-paste posts (English + Roman Urdu)

Rules for every post below: disclose it's your project, follow each
community's self-promo rules, answer comments, never spam repeated links.
**Never buy stars / use star-exchange or bot services** — GitHub detects
fake engagement and can ban the repo/account (ToS violation). Real users
only. Replace `https://fullscreen-dp-ai-production.up.railway.app` with your live URL after deploying (see `docs/DEPLOY.md`).

Placeholders: `https://fullscreen-dp-ai-production.up.railway.app` = live demo URL · `REPO` = https://github.com/muneebrahmancmd/fullscreen-dp-ai

---

## 1. Product Hunt (launch Tue–Thu, 12:01am PT)

**Name:** Fullscreen DP AI
**Tagline (60 chars):** WhatsApp DP in full size — zero crop, zero cost
**Description:**
> WhatsApp crops every profile picture into a small square. Fullscreen DP AI fixes that: upload a photo, link your number with an 8-digit pairing code, and your DP is set in full 9:16 — no modded apps, no payment, open source (MIT). It runs on a $0 free tier and logs itself out after setting your DP.

**Maker comment (first comment, pinned by you):**
> Hey everyone 👋 I built this after getting frustrated that WhatsApp kept cropping my photos into tiny squares. It's open-source, runs on free hosting, and the whole flow takes under a minute. Would love your feedback — especially feature ideas for the DP viewer (full-HD download) coming next. — Muneeb

**Roman Urdu version (for Pakistani/PH-friendly communities):**
> WhatsApp har DP ko chota square crop kar deta hai — poori photo zaya. Maine Fullscreen DP AI banaya: photo upload karo, number link karo (8-digit code), aur DP full 9:16 mein set — bilkul waise jaisi photo hai. Na modded app, na paisay. Open source hai, khud bhi deploy kar sakte ho free mein.

---

## 2. Hacker News — Show HN (Tue–Thu ~9am ET; one post only)

**Title:** Show HN: Fullscreen DP AI – set WhatsApp profile pics without the square crop

**Text:**
> WhatsApp crops profile pictures to a square, which ruins a lot of photos. I built a small open-source tool (TypeScript, Express, Socket.io, whatsapp-web.js + Puppeteer) that links your number via the official pairing-code flow, processes the image to 9:16 with Sharp, sets it as your DP, then immediately logs out.
>
> No modded WhatsApp, no paid plan — it deploys on a free Docker tier. Code and a live demo here: https://fullscreen-dp-ai-production.up.railway.app · REPO
>
> Happy to answer questions about the Puppeteer/WhatsApp Web quirks (the crop monkey-patch is the fun part).

**Rules:** post once, reply to every comment, don't ask for upvotes, don't repost if it flops — improve and try a different angle weeks later.

---

## 3. Reddit (follow each sub's rules; be a participant first, poster second)

### r/SideProject
**Title:** I built a free tool that sets your WhatsApp DP in fullscreen (no crop) — open source
**Body:**
> Every time I set a WhatsApp DP it got cropped into a tiny square and half my photo disappeared. So I built Fullscreen DP AI: upload photo → enter number → 8-digit pairing code → DP set in full 9:16. No modded apps, no payment.
>
> Live demo: https://fullscreen-dp-ai-production.up.railway.app · Code (MIT): REPO
>
> Built with TypeScript + whatsapp-web.js + Sharp. Deployed on a $0 free tier — happy to share the deploy notes if useful. Feedback welcome!

### r/opensource
**Title:** Fullscreen DP AI — open-source tool to set WhatsApp DPs without cropping (MIT)
**Body:**
> Short version: WhatsApp crops DPs to a square. This app uses the official WhatsApp Web pairing flow to set a full 9:16 DP, then unlinks itself. TypeScript monorepo, Docker deploy (Render free tier / any VPS), Google login + admin access panel included.
>
> Demo: https://fullscreen-dp-ai-production.up.railway.app · Repo: REPO · Deploy guide: REPO/blob/main/docs/DEPLOY.md
>
> Contributions welcome — roadmap includes blur-fill backgrounds and an HD DP viewer.

### r/whatsapp
**Title:** TIL you can set a fullscreen (uncropped) WhatsApp DP — I made a free tool for it
**Body:**
> PSA for anyone tired of WhatsApp cropping their DP into a square: there's a way to set the full vertical photo. I built a small free/open-source tool that does it via the official pairing-code flow (no modded WhatsApp). You upload a photo, get an 8-digit code, enter it on your phone, and it sets the DP fullscreen then logs out.
>
> Demo: https://fullscreen-dp-ai-production.up.railway.app · Source: REPO
>
> Mods: happy to remove if not allowed — just thought people here would find it useful.

**Roman Urdu Reddit/X version:**
> WhatsApp DP crop se pareshan ho? Maine Fullscreen DP AI banaya — photo upload karo, 8-digit code daalo, DP full size mein set, crop khatam. Tez, free, open source. Try karo: https://fullscreen-dp-ai-production.up.railway.app · Code: REPO

**Reddit etiquette:** r/whatsapp no-spam rules apply — one genuine post, answer questions, never repost the same link in multiple threads the same day. Spend a week commenting helpfully in these subs before posting if your account is new.

---

## 4. Dev.to / Hashnode article

**Title:** How I set a fullscreen WhatsApp DP (and deployed it for $0)
**Tags:** `showdev`, `typescript`, `docker`, `opensource`

> ## The annoying problem
> WhatsApp crops every profile picture into a square… *(continue with your story: upload → pairing code → Sharp 360×640 + 96×96 → Puppeteer sets DP → logout)*
>
> ## The stack
> TypeScript monorepo · Express 5 · Socket.io · whatsapp-web.js + Puppeteer · Sharp · lowdb · one Docker container.
>
> ## The fun hack
> WhatsApp Web's own `cropAndResizeImage` does the square crop. We temporarily replace it in the page so the normal set-profile-picture flow sends our 9:16 images instead — then restore it. Details + code: REPO
>
> ## Deploying for $0
> Full breakdown (Render free vs Oracle Always Free vs why serverless can't run Chromium) in `docs/DEPLOY.md`. TL;DR: one Docker image, health endpoint, keep-alive ping.
>
> Try it: https://fullscreen-dp-ai-production.up.railway.app

(Split into two posts if you like: Part 1 the hack, Part 2 the $0 deploy.)

---

## 5. X / Twitter thread

**Tweet 1:** WhatsApp crops your DP into a tiny square. I built a free tool that sets it FULLSCREEN — no crop, no modded apps. 👇 (attach hero-before-after.png + demo video)

**Tweet 2:** How it works: upload photo → 8-digit pairing code on your phone → DP set in full 9:16 → bot logs itself out. Under a minute.

**Tweet 3:** It's open source (MIT) and runs on a $0 free tier. Code: github.com/muneebrahmancmd/fullscreen-dp-ai · Try it: https://fullscreen-dp-ai-production.up.railway.app

**Tweet 4:** Roadmap: HD DP viewer/download, blur-fill backgrounds, status maker. ⭐ if useful — feedback welcome!

**Roman Urdu X post:**
> WhatsApp DP crop khatam! 📱 Maine Fullscreen DP AI banaya — DP full size mein, zero crop, bilkul free. Try karo: https://fullscreen-dp-ai-production.up.railway.app #WhatsApp #DP

---

## 6. YouTube Shorts / Instagram Reels / TikTok (60-second script)

- **0–3s (hook):** "Your WhatsApp DP is cropped. Watch this." — show close-up of cropped square DP.
- **3–10s:** Open https://fullscreen-dp-ai-production.up.railway.app, upload a vertical photo. "Free tool, no modded WhatsApp."
- **10–25s:** Type number → pairing code appears → enter code on phone (screen-record both).
- **25–40s:** Progress steps complete → "Profile Updated" + share card.
- **40–55s:** Open WhatsApp profile → tap DP → full photo fullscreen. "Full photo. Zero crop."
- **55–60s:** "Link in bio — open source, free forever. Follow for the HD viewer update."
Caption: `Fullscreen WhatsApp DP — no crop 📱 Link in bio #whatsapp #dp #techtok #pakistan`

---

## 7. WhatsApp / Telegram communities (only where promo is allowed)

**WhatsApp broadcast/status (Roman Urdu):**
> Assalamualaikum! 👋 Maine aik free tool banaya hai — WhatsApp DP full size mein set karo, crop khatam. Photo upload karo, code daalo, ho gaya. Try karke dekho: https://fullscreen-dp-ai-production.up.railway.app — pasand aye to star ⭐ karna: REPO. Shukriya!

**Telegram (English):**
> Built a free, open-source tool that sets your WhatsApp DP in fullscreen 9:16 — no crop, no modded apps, runs on $0 hosting. Demo: https://fullscreen-dp-ai-production.up.railway.app · Code: REPO — feedback welcome!

**Rules:** ask admin permission first, post once, never blast groups repeatedly, always disclose you're the maker.

---

## 8. Awesome lists (proper PRs — see AWESOME-LIST-PRS.md)

Submit one entry per list, follow each list's contribution format exactly,
disclose authorship in the PR description. Lists: awesome-whatsapp
(if it accepts tools), awesome-typescript (apps section), awesome-selfhosted
(eligible: self-hostable web app; entry under "Photo albums/tools" style
categories per their rules — check current structure before submitting).
