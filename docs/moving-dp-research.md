# Moving DP research: what WhatsApp and Gmail actually support

Status: research dossier, 2026-12-20. Scope: why the GIF DP shows as a slideshow, what is proven, what is not. No experiment on WhatsApp was run in this pass (see "Experiment matrix"). Every row below cites a source I actually read or a log in this chat. Anything without a primary source is labelled as a hypothesis.

## 0. What was actually screened (honest counts)

I did not screen 500 records. The counts below are what the tool returned.

| # | Query / source | Results returned | Notes |
|---|---|---|---|
| Q1 | WhatsApp animated GIF profile picture support | 5 | Filmora, RetouchMe, ShiftDelete, Quora, BeingGuru |
| Q2 | Baileys updateProfilePicture gif webp animated github issue | 5 | Baileys #2949, #1989; openclaw #227271, #16347; openbot #23118 |
| Q3 | Gmail Google Contacts animated GIF profile photo upload | 5 | Suped, Dyspatch, FluidConvert, ProfilePicLab, Whitespace |
| Q4 | WhatsApp Help Center change profile photo | 3 | WhatsApp FAQ pages (2), Lilach Bullock |
| Q5 | WhatsApp video profile picture animated profile photo rollout 2026 | 5 | Androidayuda, BusinessToday, Huawei Central, WABetaInfo, Skills Factory |
| Q6 | Baileys issues profile picture updateProfilePicture not-acceptable | 3 | Baileys #1989, #2598, #2498 |
| F1 | fetch https://faq.whatsapp.com/1316000392306390 | HTTP 403 | Primary page not readable from sandbox |
| C1 | Local code: Baileys 7.2.4 `lib/Socket/chats.js` lines 251-282, `lib/Utils/messages-media.js` `generateProfilePicture` | read | Primary code |

Total: 6 queries, 21 results, 25 unique URLs across them (Baileys #1989 appears twice), 1 failed primary fetch, 1 primary code read. Dedupe was manual.

Not done: the 38,100 Gmail / 6,770,000 WhatsApp counts quoted in the brief were search-page totals, not records I read. They are not used as evidence here.

## 1. Gmail / Google profile picture (secondary sources only)

Verdict: an animated GIF can be set as a Google Account photo through the Google Account photo picker. The animation shows only in some places. Google does not publish a guarantee.

| Claim | Evidence | URL | Date | Confidence |
|---|---|---|---|---|
| Google does not publish a minimum size or guarantee GIF playback for user profile uploads | Suped | https://www.suped.com/learn/email-deliverability/what-are-the-correct-image-dimensions-and-steps-to-add-an-animated-gif-profile-picture-to-my-goo | Oct 21, 2026 | Medium (secondary; says Google's own help does not publish this) |
| Account picture path: myaccount.google.com > Personal info > Profile picture > Upload from computer | Dyspatch, ProfilePicLab, FluidConvert | https://www.dyspatch.io/blog/animate-gmail-google-workspace-profile-picture/ ; https://profilepiclab.com/guides/how-to-make-gmail-profile-picture-animated | Oct 2026 – Dec 2026 | Medium (secondary; consistent steps) |
| Animation shows in some surfaces (account menu, large avatar in opened email) and not in others (inbox list, many third-party apps, Outlook/Apple Mail) | ProfilePicLab, FluidConvert, Suped | as above | 2026 | Medium (secondary; vendor blogs, two of them sell GIF tools) |
| Google Contacts upload path animates on contacts.google.com | FluidConvert says "try Google Contacts if the upload converts your GIF to static" | https://fluidconvert.com/blog/animated-gif-profile-picture-gmail-email-stand-out | Mar 30, 2026 | Low (one unverified vendor claim; this is the "GMAIL SECRET" from the brief, not confirmed here) |
| Workspace admin photo uploads accept only JPEG/PNG, so no GIF | Suped, Dyspatch | as above | 2026 | Medium |

Lesson from the brief still holds as a hypothesis: animation depends on (a) the upload path keeping the original GIF bytes and (b) the viewing surface rendering animation. Not tested here.

## 2. WhatsApp profile photo: server, clients, and surfaces

| Claim | Evidence | URL | Date | Confidence |
|---|---|---|---|---|
| WhatsApp profile photo is a static image (JPEG/PNG); no animated DP option in the official profile flow (take/choose/remove photo, AI image) | WhatsApp Help Center "How to edit your profile" (search snippet, not fetched in full) | https://faq.whatsapp.com/859240711908360/?cms_platform=web | Jun 30, 2026 | High for the UI options listed; the page does not mention animation |
| WhatsApp Help says HD media is not used for profile pictures and suggests at least 192 px | Lilach Bullock summary of WhatsApp help | https://www.lilachbullock.com/how-to-change-whatsapp-profile-picture/ | Oct 16, 2026 | Low (secondary summary) |
| Animated GIF DP is not supported; only the first frame is used | Filmora (vendor blog) | https://filmora.wondershare.com/animation-tips/animated-dp-for-whatsapp.html | Oct 13, 2026 | Low (vendor; agrees with our live logs but is not primary) |
| Video profile pictures: "explored", "limited tests", not generally available | Androidayuda | https://en.androidayuda.com/whatsapp-could-launch-the-videos-in-the-profile/ | Nov 14, 2025 | Low (rumour, explicitly says not available). RetouchMe (Oct 29, 2026) says WhatsApp "now supports short video clips" as profile pictures; this contradicts the other sources and has no primary evidence. Treated as unverified. |
| WhatsApp avatar (animated character with flip between photo and avatar) is being discontinued | WABetaInfo, BusinessToday | https://wabetainfo.com/whatsapp-is-officially-ending-support-for-the-avatar-feature/ ; https://www.businesstoday.in/technology/story/whatsapp-to-discontinue-avatar-feature-across-android-ios-529516-2026-05-04 | May 4–9, 2026 | Medium (WABetaInfo is a tracker, not WhatsApp). This is the only "animation" in the profile UI, and it is going away. |
| WhatsApp is testing animated photos (before/after with audio) for chats, not DPs | ShiftDelete | https://shiftdelete.net/en/whatsapp-is-introducing-a-highly-requested-feature | Aug 11, 2025 | Medium (beta report, chat feature only) |
| WhatsApp auto-plays animated GIF messages (chat feature only) | BeingGuru | https://beingguru.com/an-animated-gif-option-is-being-tested-by-whatsapp/ | Apr 19, 2024 | Low (chat, not DP) |

Verdict: no source supports an animated WhatsApp DP. The chat animated-GIF and animated-photo features are separate surfaces and do not change the DP.

## 3. Server acceptance (live evidence from this chat)

| Format sent as DP | Result | Source |
|---|---|---|
| Animated GIF 360×640 (675,648 bytes) | `not-acceptable` | Muneeb log, deployment 06077e81, session 23:01:54 PKT |
| Animated WebP 540/360 | `not-acceptable` | same |
| 1080×1920 frame-cycle | `not-acceptable` | same |
| 405×720 JPEG frames | accepted (frames 1–5 at ~1.1 s apart), then `rate-overlimit` | same |
| 405×720 JPEG frames at 2.75 s, session 23:40 | 5 accepted, 2 rejected at 23:40:39 and 23:41:02, 1 accepted at 23:41:26, then rate-limited | Muneeb log, deployment 37cbc4c7 |
| Stored DP read back | jpeg, animated:false | Muneeb log, every session |

## 4. Baileys flattening (primary code, read locally)

Baileys 7.2.4, `lib/Socket/chats.js` lines 251–282 (`updateProfilePicture`):
- It calls `generateProfilePicture(content, dimensions)` first, then sends the IQ `w:profile:picture` `type=set` with `<picture type="image">` containing that buffer.

Baileys 7.2.4, `lib/Utils/messages-media.js` `generateProfilePicture`:
- Converts the input with Sharp: `.resize(w, h)` (default 640×640) then `.jpeg({ quality: 50 })`. Animation is removed by the library before any bytes reach WhatsApp.

Consequence (primary code): the public `updateProfilePicture` API cannot send raw animated bytes. A raw-bytes experiment needs the internal query path, which is not part of the public API. Not done here.

Known Baileys issues relevant to viewer checks (primary issue tracker):
- #2498 "profilePictureUrl hangs indefinitely" (Apr 26, 2026): closed as fixed in #2607 by nesting the trusted-contact token inside `<picture>`. Our viewer check calls `profilePictureUrl` with a 10 s timeout, so a stale Baileys version can produce `viewer-check unavailable`, not `changed=false`. Check the installed version before reading a viewer result.
- #2598 (May 25, 2026): `contacts.update` `imgUrl='changed'` does not reliably say which contact changed. Useful only as a hint that viewers can be notified; not a way to force a refresh.
- #1989 (Oct 28, 2025): "No image processing library available" with `updateProfilePicture` (closed). Not relevant now that Sharp is installed.

## 5. Rate limits (from logs, not from WhatsApp)

- Observed: ~5 accepted JPEG frame changes in a burst, then `rate-overlimit`. Cooldown seen: ~66–70 s. Logs are the only source; WhatsApp does not publish the number.
- Hypothesis: the limit is per account and per time window, not per frame size. Not tested with different sizes.

## 6. Experiment matrix (NOT RUN in this pass)

Why not run:
- No linked WhatsApp test account is available in the sandbox. The auto-unlink flow removes the companion device after each run.
- The public Baileys path always re-encodes to JPEG (section 4). A raw-bytes test needs an internal query call, which is a separate change to the code.
- Each live attempt counts against the account's rate limit. The brief allows experiments only on Muneeb's own test account, and only with backoff.

Planned matrix (one variable at a time, feature-flagged, off by default): animated GIF, animated WebP, APNG, AVIF, GIF-with-JPEG-header, 96×96 vs 640×640 JPEG, `preview` vs `image` type, user vs group picture. For each: the IQ response verbatim, stored bytes (magic, frames, size, hash), and viewer rendering from a second device. Only the GIF/WebP/1080 rows are already proven rejected (section 3).

## 7. Viewer proof

Not done. Required: a second WhatsApp account or device (Android and WhatsApp Web) watching the profile, with timestamps. The sandbox has no second account and no phone. The `viewer-check` log in our code shows what WhatsApp serves to the own account via `profilePictureUrl`, not what a different viewer sees. Our hash check therefore proves the stored picture changed, not that a viewer saw it. The CDN cache fix (PR #13) reduces one false negative, not the other.

## 8. Conclusions

1. WhatsApp does not support an animated DP in any primary source found. The 2026 "video profile" reports are rumours or contradictory vendor blogs.
2. Our code can only show a sequence of JPEG frames, changed at most about 5 times per burst with about a 70 s cooldown (from logs). That is a slideshow, not continuous motion.
3. "Moving for every viewer" is not proven. Two requirements can't both be met here: continuous motion and no rate-limit hits. The honest option is a stepped story with clear labels.
4. Gmail/Google animation is a separate product path with its own limits. It cannot be used for WhatsApp.

## Next tests (need Muneeb)

1. A second WhatsApp account or Android phone plus WhatsApp Web, watching his profile during a session. Record time, what is seen, and screenshots at 0 s, 5 s, 15 s, 60 s.
2. The `viewer-check` log lines from the next live run, with the Baileys version (`pnpm list @whiskeysockets/baileys`).
