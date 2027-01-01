# Changelog

All notable changes to MiroTalk LK are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- **Lock the meeting** is now a switch in **Room access**, with the waiting room, webinar mode and the password, instead of a 🔒 button at the top right of the meeting. While the meeting is locked, everyone sees an orange **Locked** tag next to its name.
- A room with a password shows a 🔑 **Password** tag instead of "Locked", and the texts about the password no longer call the room locked, so it isn't mistaken for a locked meeting.

### Fixed

- A video file you share can be stopped from where you started it: while it plays, **More options → Share a video file** becomes **Stop the video file**. Before, only the screen share button stopped it, without saying so, and phones, which don't have that button, had no way to stop it.
- While you're sharing, the screen share button says **Stop sharing** instead of "Share screen".
- The **Invite people** button next to the meeting name shows a person with a plus instead of a link, which looked like it would copy the meeting link.
- Raising your own hand no longer adds a number to your **Participants** button, which looked like someone else had raised theirs: it now counts only other people's raised hands.
- The **Raise hand** button shows a raised open hand ✋ instead of a person with an arm up, which looked like the letter "L". The same hand marks raised hands on video tiles and in the **Participants** panel.
- On iPhone and iPad, the **Date** and **Start time** fields in **Invite people** no longer overlap or stick out of the dialog.

## [2.3.0] - 2026-12-29

### Added

- Lock the meeting: hosts and co-hosts have a 🔒 button next to the theme button in the meeting header. Clicking it locks the meeting, and the button turns orange: nobody new can join, even with the room password, until a host clicks it again. Hosts still get back in with their host key, and guests already in the waiting room can still be let in (`POST /api/host/close`, `403 ROOM_CLOSED` from `/api/token`).
- Admin API (optional, off unless `ADMIN_API_KEY` is set): other servers, like an LMS or a CRM, can manage meetings without joining them. With the key as a bearer token, `/api/admin/meetings` lists the running meetings and shows who is in one and whether it's recorded, removes someone, mutes them or turns off their camera, changes the meeting's settings (password, lock, waiting room, webinar mode, moderation), starts and stops server recordings, and ends the meeting. It also makes join links that say who is the host: a guest link never makes anyone host, even when they open it first, and once a room has links, only a host's link (or a signed-in host) starts its meeting. `/api/admin/recordings` lists the saved recordings, on the server's disk and in S3, gives download links that expire, and deletes recordings. `/api/admin/docs` is a page to read about it and try requests with the key, and `/api/admin/openapi.json` describes it all (OpenAPI 3.0) for Postman or code generators ([#21](https://github.com/miroslavpejic85/mirotalk-lk/issues/21)).
- `RECORDING_QUALITY=360p` and `480p` for server recordings: 20 frames per second and a low video bitrate, for much smaller files (at most about 200 and 230 MB an hour, against 1.4 GB at 720p), e.g. for long online classes. The default stays 720p ([#18](https://github.com/miroslavpejic85/mirotalk-lk/issues/18)).
- `CLIENT_RECORDING_QUALITY=360p` and `480p` for recordings in the host's browser: a smaller picture, 20 frames per second and lower bitrates, for hosts who upload over a slow connection and to save storage (about 180 and 300 MB an hour at most, against 1.3 GB at 720p). The default stays 720p ([#20](https://github.com/miroslavpejic85/mirotalk-lk/issues/20)).
- `recording.started` webhook, sent once a recording has really started, with the same recording `id` as the `recording.finished` that follows: for server recordings, and for browser recordings uploaded to the server (one kept only on the host's device sends neither). It's on by default; if you set `WEBHOOK_EVENTS`, add it to the list ([#22](https://github.com/miroslavpejic85/mirotalk-lk/issues/22)).
- The home page can show MiroTalk LK's license prices (`LANDING_PRICING=true`, off by default): a Pricing section, linked in the header, with the free AGPL-3.0 license and the one-time Regular and Extended licenses, in all 19 languages.

### Fixed

- On phones and tablets, tapping the QR code button in the "Your meeting's ready" card and the Invite people dialog now shows the QR code, so others can scan it from your screen. Before, nothing happened.
- The home page's header links no longer wrap onto two lines or push the page wider than a small laptop or tablet screen: the ones that don't fit are left out.
- With Docker Compose, recordings could fail to save ("The server could not save the recording", or a server recording that failed) because Docker creates `./recordings` as root. A small `recordings-init` service now makes the folder writable by the app and LiveKit Egress when the stack starts, so `chmod 777 recordings` is no longer needed.

### Security

- A host or co-host of an earlier meeting could come back to a later meeting with the same name, using their old token or one LiveKit had refreshed, and still have their role: host actions and the attendance report. A co-host whose role was taken away could get it back the same way. Each meeting now keeps its own list of hosts and co-hosts, and a role from a token only counts for the people on it. The attendance report also no longer shows a former host the meeting that starts right after theirs. Reported by Ugur Celik.

## [2.2.0] - 2026-12-20

### Added

- AI meeting summary (optional, `SUMMARY_ENABLED=true` on the captions agent): when a host turns live captions off, the agent sends what was said to an OpenAI-compatible LLM (OpenAI, Groq, or self-hosted with Ollama or vLLM: `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`) and posts a summary with action items in the chat, shown as "AI summary" even when the host turned chat off. Everyone is told when captions turn on that the meeting will be summarized.
- `transcript.ready` webhook: everything said while captions were on (who said what, and when) and the AI summary, when captions are turned off or the meeting ends. It's not sent unless `WEBHOOK_EVENTS` lists it. The captions agent sends it to the app at `APP_URL` (set in `docker-compose.yml`), signed with the LiveKit API key.
- Translated captions (optional, `TRANSLATION_ENABLED=true` on the captions agent): everyone reads captions in their own UI language. Each browser tells the agent its language, and the agent translates every finished line once per language in use (through the same OpenAI-compatible LLM as the summary, `LLM_*`) and sends it only to the people reading that language, where it replaces the original a moment later. Lines still being spoken, and the downloaded transcript, stay in the language spoken.

### Changed

- Turning live captions off asks the captions agent to stop, so it can post the summary before it leaves; an agent that doesn't answer within 5 seconds (an older version) is removed as before.

- The home page's winter snow is calmer: fewer, softer and slower flakes, which fade out after 20 seconds so nothing moves while you start a meeting. The Santa hat on the logo stays.
- The home page also mentions private notes (on the whiteboard card) and embedding meetings or the support widget in your own site (under "Host it yourself").

### Security

- The Docker image installs Alpine's latest security fixes when it's built, so it no longer waits for a new Node image to get them (busybox CVE-2026-124747).

## [2.1.0] - 2026-12-17

### Added

- Hosts who sign in with single sign-on show their profile picture in meetings, like in Google Meet or Zoom: on their tile, in People, in chat and in browser recordings. It's the provider's picture (e.g. the Google account photo), or else the Gravatar of their verified email; everyone else keeps their initials. A picture only ever comes from a sign-in, so nobody can show someone else's face by typing their name or email. `OIDC_AVATARS=false` turns it off.
- With your camera off, the lobby preview and Settings show your initials, as the others will see you in the meeting (in the lobby they follow the name you type; in a meeting, Settings shows your tile's avatar, with your picture if you signed in with single sign-on). Avatar colours now come from the name, so yours is the same in the lobby, on your tile, in People and in chat.
- With your camera off, Settings offers to turn it on, so you can check your camera and background without leaving it.
- Attendance report: hosts and co-hosts download who joined and left, and when, as a CSV file, from the People panel's "More actions" menu during the meeting, or from the lobby once they've left it. It comes from LiveKit's participant webhooks and is kept for a day (in Redis with `SCALING_MODE=distributed`); `ATTENDANCE_ENABLED=false` turns it off. If you run your own `livekit.yaml`, add `participant_joined` and `participant_left` to its webhook's `include_events`.
- `participant.joined` and `participant.left` webhooks, with the participant's name, identity, role and when they joined and left. They're not sent unless `WEBHOOK_EVENTS` lists them.
- Data saver, for slow or metered connections, in Settings (off by default, remembered in the browser): receive video from others in low quality or not at all (screen shares always show), and hide your own video from yourself while others still see it. When your connection gets poor, a hint offers to turn off video from others in one click, once a meeting.
- `EMBED_ALLOWED_ORIGINS` takes subdomain wildcards like `https://*.codepen.dev`, for sites that show the iframe from changing subdomains (CodePen's previews run on a new `*.codepen.dev` host each time).

### Changed

- The lobby's connection test lists the TURN relay last, after connection quality, matching the order the checks run in (and the copied report follows the same order).

### Fixed

- Leaving a meeting no longer shows the lobby for an instant before the home page opens (`LANDING_ENABLED`).

## [2.0.0] - 2026-12-14

### Added

- An Embed API for sites showing meetings in an iframe (`EMBED_ALLOWED_ORIGINS`): with `postMessage`, the site can join, leave, and turn the microphone and camera on or off, and hears when you join or leave, when others come and go, and when your microphone, camera or screen share changes. Try it with `examples/embed.html`.
- Push-to-talk: while your microphone is muted, hold Space to talk and let go to mute again (the microphone button's tooltip says so). Space keeps its usual meaning in text fields, on buttons and in the whiteboard.
- Prebuilt Docker images on Docker Hub for `amd64` and `arm64`: `mirotalk/lk` and `mirotalk/lk-agent` (live captions), published by CI as `:latest` from `main` and with the version from each release tag. `docker-compose.yml` now names its images after them, so `docker compose pull && docker compose up -d` runs them without building; `up -d --build` still builds from the checkout.
- A TURN relay for networks that block WebRTC's own ports: coturn runs with the optional `turn` profile next to your Nginx (TURN over UDP/TCP on 3478 and TLS on 5349, relaying only to this server's LiveKit), and LiveKit gives each participant short-lived credentials for it (`TURN_DOMAIN`, `TURN_SECRET`). It can also use a coturn you already run, e.g. for MiroTalk P2P or SFU. `scripts/lk-install.sh` asks whether to set it up.
- LiveKit's own TURN server as an option, off by default: add `docker-compose.livekit-turn.yml` (e.g. `COMPOSE_FILE=docker-compose.yml:docker-compose.livekit-turn.yml`) and set `LIVEKIT_TURN_DOMAIN`. It serves TURN over UDP on 443 and over TLS on 5349 (`LIVEKIT_TURN_UDP_PORT`, `LIVEKIT_TURN_TLS_PORT`), relays only to this LiveKit, and works alone or beside coturn: participants get both and use whichever gets through.

### Changed

- The lobby's connection test now also tries the TURN relay when media gets through without it, whenever the server has one: a broken relay shows as "Blocked, but not needed on this network" instead of going unnoticed until someone behind a strict firewall needs it. The verdict still depends only on the direct connection.
- Nginx everywhere, like the other MiroTalk projects: `docker-compose.scale.yml`'s load balancer is now Nginx, and `nginx.conf.example` (the site `lk-install.sh` writes) replaces `Caddyfile.example`.
- The "Live captions are on" notice now also says that anyone in the meeting can download a transcript, so speakers know their words may be saved. It stays on screen a little longer to be read.

### Removed

- `docker-compose.turn.yml`, whose Layer-4 Caddy took over ports 80/443 (so it couldn't share a server with Nginx or other projects): use the TURN relay above instead.

### Fixed

- On small screens, the connection test's Done button stays on the right when it wraps onto its own line.
- Stats no longer lists every camera value as "Unavailable" when nobody else watches your camera: it now says the camera is not being sent, since LiveKit stops sending video nobody receives.

## [1.4.0] - 2026-12-11

### Added

- Copy a localized diagnostic report from the lobby's connection test, including when a check fails ([#9](https://github.com/miroslavpejic85/mirotalk-lk/issues/9)).
- More options → Stats shows the microphone and camera tracks this browser sends and receives, including bitrate, codec, packet loss and video dimensions ([#10](https://github.com/miroslavpejic85/mirotalk-lk/issues/10)).
- During a meeting, anyone receiving live captions can use **More → Download transcript** to save the finished lines and speaker names as a text file ([#7](https://github.com/miroslavpejic85/mirotalk-lk/issues/7)).
- With the home page on (`LANDING_ENABLED=true`), the lobby's MiroTalk LK logo links back to it, also for people who arrived by an invite link.
- Six more virtual backgrounds, named in all 19 languages: Living room, Café, Minimal wall, City skyline, Soft gradient and Dark studio (12 built-in images in all).
- Your own branding for self-hosted instances, from `.env` instead of patching the source: `BRAND_NAME`, `BRAND_TAGLINE` and `BRAND_LOGO` replace MiroTalk LK's name, the lobby's tagline (in every language; empty hides it) and the logo in the lobby, the browser tab, the favicon, the offline page, the installed app's name and icon, and the home page's header and footer (its texts about MiroTalk LK and the attribution stay). `BRAND_NAME` is also the default link preview title. The logo is a path on the server, e.g. a `./brand` folder mounted at `/app/public/brand` ([#6](https://github.com/miroslavpejic85/mirotalk-lk/issues/6)).

### Changed

- The home page's Join button stays greyed out until a meeting name or link is typed, rather than showing an error for an empty field.
- Settings are grouped under Video, Audio and General headings, in the lobby and in the meeting.
- Bigger virtual background thumbnails, 3 per row in the lobby and the meeting's settings (4 before), so the images are easier to tell apart.
- On desktop, the lobby's Settings open as a panel on the right, like in the meeting, so the camera preview stays in view; small screens keep the centered dialog.
- The "How was your meeting?" dialog dims and blurs the page behind it, so the rating stands out after leaving.

### Fixed

- The lobby's network check works with a LiveKit server that doesn't create rooms on join (`room.auto_create: false`, common when the server is shared with other apps): the check's room is now created up front, like a meeting's ([#5](https://github.com/miroslavpejic85/mirotalk-lk/issues/5)).
- No more `express-rate-limit` deprecation warning (`WRN_ERL_DEPRECATED_DEFAULT_EXPORT`) on server start.
- Vendor assets now load when the project is in or under a dot-prefixed directory ([#11](https://github.com/miroslavpejic85/mirotalk-lk/issues/11)).

## [1.3.0] - 2026-12-08

### Added

- An optional home page at `/`, in the app's dark and light themes and all 19 languages: Start a meeting, Join by a meeting name or invite link, the features, how it works, self-hosting and an FAQ. Off by default; set `LANDING_ENABLED=true` to turn it on. Invite links (`/?room=...`) still open the lobby directly, and so does the installed app.
- Snow on the home page, and a Santa hat on its logo, from December 1 to January 6. It stays behind the content, pauses in background tabs and is off when the system asks for reduced motion; set `LANDING_SNOW=false` to turn both off.
- With the home page on, leaving a meeting (or ending it for everyone) takes you back to it rather than to the lobby, after the rating dialog if it asks; Back in the browser returns to the meeting's lobby. Being removed, a dropped connection or a meeting ended by someone else still lands in the lobby, to rejoin.
- A support widget for other websites, like MiroTalk SFU's: add `<script src="https://your-server/widget.js">` and a `<div data-mirotalk-auto data-room="support">`, and visitors get a "Need help?" card with Audio call, Video call and Join buttons. The call opens inside the widget when the site is in `EMBED_ALLOWED_ORIGINS` (or is the app's own), otherwise in a new tab. Position, theme, texts, expert photos and buttons can be set, and it can be dragged or minimized. With `data-check-online="true"` it shows whether someone from your team (a host or co-host) is in the room, for rooms listed in `WIDGET_ONLINE_ROOMS`.
- Links can set the lobby's name, microphone and camera: `/?room=...&name=Alex&mic=0&cam=1` (for that visit only). Inside an iframe, `join=1` also joins right away.

### Fixed

- Virtual backgrounds no longer restart themselves, or change their quality, when the camera pauses or is switched (longpipe 0.0.28).

## [1.2.0] - 2026-12-07

### Added

- An Install app button in the lobby: it opens the browser's install dialog (Chrome, Edge, Samsung Internet...), and on iPhone and iPad explains how to add the app from the Share menu.
- Screenshots in the app's manifest, for a richer install dialog on phones and desktops.
- Meeting feedback: after leaving, people are asked "How was your meeting?" (1-5 stars and an optional comment, anonymous). Ratings are sent as the new `meeting.feedback` webhook and counted in `/metrics` (`mirotalk_meeting_rating`). `FEEDBACK_URL` adds a link to your own survey (QuestionPro, Google Forms...). On by default; set `FEEDBACK_ENABLED=false` to turn it off, or `FEEDBACK_MIN_SECONDS` to skip short visits (60 by default).

### Fixed

- The lobby's microphone button now shows the microphone as off when the browser blocks it, like the camera button already did.

## [1.0.4] - 2026-12-05

First public release. The full list is in [Features](https://docs.mirotalk.com/mirotalk-lk/features/); the highlights:

### Meetings

- Video, audio and screen sharing on [LiveKit](https://livekit.io), with a lobby (camera preview, microphone check, network check), grid and speaker layouts, pinning and picture-in-picture.
- Chat with private messages and files, emoji reactions, raise hand, private notes, drawing on screen shares and a shared [Excalidraw](https://excalidraw.com) whiteboard.
- Virtual backgrounds and noise suppression, invite links with a QR code, and Add to calendar.
- Optional end-to-end encryption per meeting, with the key only in the invite link.
- An installable app (PWA), 19 languages (including right-to-left Arabic), dark and light themes, and accessibility (screen readers, keyboard, WCAG AA contrast).

### Hosts

- Host and co-host roles: mute, remove, spotlight, room passwords, a waiting room, moderation settings and webinar mode. See [Host controls](https://docs.mirotalk.com/mirotalk-lk/host-controls/).
- Optional host sign-in with passwords (`HOST_USERS`, plain or hashed) or single sign-on (OpenID Connect).
- An optional time limit per meeting (`MAX_MEETING_MINUTES`).

### Recording, streaming and captions

- Recording on the server ([LiveKit Egress](https://docs.mirotalk.com/mirotalk-lk/recording/)) or in the host's browser, saved locally or to S3.
- [Live streaming](https://docs.mirotalk.com/mirotalk-lk/streaming/) to YouTube, Twitch, Facebook or any RTMP / RTMPS server.
- [Live captions](https://docs.mirotalk.com/mirotalk-lk/captions/) by a LiveKit Agents worker, with self-hosted Whisper, OpenAI or Deepgram.

### Running it

- Docker Compose setup and [install, update and uninstall scripts](https://docs.mirotalk.com/mirotalk-lk/self-hosting/) for Ubuntu, plus a [production checklist](https://docs.mirotalk.com/mirotalk-lk/deployment/).
- Several app instances sharing Redis ([Scaling](https://docs.mirotalk.com/mirotalk-lk/scaling/)), signed [webhooks](https://docs.mirotalk.com/mirotalk-lk/webhooks/), Prometheus metrics, health checks, and optional analytics and error tracking.

### Development

- Strict TypeScript everywhere with no build step: Node runs the server's `.ts` files directly, and the browser's modules are served type-stripped. See [Development](docs/development.md).
- A layered client (`common` → `infrastructure` → `core` → `features` → `app`) whose rules are checked by tests, with unit, API and Playwright end-to-end tests in CI.

[Unreleased]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v2.3.0...HEAD
[2.3.0]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v1.4.0...v2.0.0
[1.4.0]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/miroslavpejic85/mirotalk-lk/compare/v1.0.4...v1.2.0
[1.0.4]: https://github.com/miroslavpejic85/mirotalk-lk/releases/tag/v1.0.4
