<p align="center">
    <img src="docs/assets/hero.jpg" alt="MiroTalk LK: a video meeting with six participants in grid view" width="100%" />
</p>

# MiroTalk LK

Simple, production-ready WebRTC video meetings powered by [LiveKit](https://livekit.io). Self-host it with Docker, or point it at LiveKit Cloud.

- 🎥 HD video, audio and screen sharing, in grid or speaker view, and a shared whiteboard
- 💬 Chat with private chats, an emoji picker and file sharing, emoji reactions and raised hands
- 👑 Host controls, co-hosts, moderation settings, room passwords, a waiting room, webinar mode and optional host sign-in (password or single sign-on)
- ⏺️ Recording on the server (optional) or in the host's browser, live captions (self-hosted Whisper or cloud) and webhooks
- 🌄 Virtual backgrounds and AI noise suppression, right in the browser
- 📱 Responsive UI for desktop and mobile, installable as an app (PWA) without an app store

See [all features](https://docs.mirotalk.com/mirotalk-lk/features/).

## Quick start

Requirements: Node.js ≥ 22.18 and Docker (for a local LiveKit server).

```bash
npm install
cp .env.example .env

# terminal 1 – LiveKit dev server (devkey / secret)
npm run livekit:dev

# terminal 2 – app
npm run dev
```

Open http://localhost:3030, then open the invite link in another tab or browser.

> Using [LiveKit Cloud](https://cloud.livekit.io)? Skip the LiveKit server and set `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` from your project settings.

For a server, see [Self-hosting](https://docs.mirotalk.com/mirotalk-lk/self-hosting/) (one-script install on Ubuntu with Nginx and HTTPS) or [Production deployment](https://docs.mirotalk.com/mirotalk-lk/deployment/).

> [!TIP]
> **Recommended for production: [Netcup Root Server](https://www.netcup.com/en/?ref=309627)**. Dedicated CPU cores, plenty of RAM, and fast storage at the best price-to-performance. It's our top pick for running MiroTalk in production.

## Documentation

The user guides live at **[docs.mirotalk.com/mirotalk-lk](https://docs.mirotalk.com/mirotalk-lk/)**:

| Guide                                                                               | What's inside                                                                            |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [Features](https://docs.mirotalk.com/mirotalk-lk/features/)                         | Full feature list, layouts, chat, picture-in-picture, backgrounds                        |
| [Host controls & room access](https://docs.mirotalk.com/mirotalk-lk/host-controls/) | Host and co-host roles, moderation, passwords, waiting room, webinar mode, sign-in & SSO |
| [Configuration](https://docs.mirotalk.com/mirotalk-lk/configuration/)               | All environment variables                                                                |
| [Self-hosting](https://docs.mirotalk.com/mirotalk-lk/self-hosting/)                 | Install, update and uninstall scripts for Ubuntu, Nginx + Let's Encrypt                  |
| [Production deployment](https://docs.mirotalk.com/mirotalk-lk/deployment/)          | Docker Compose, HTTPS, firewall, checklist, monitoring, TURN/TLS                         |
| [Scaling](https://docs.mirotalk.com/mirotalk-lk/scaling/)                           | Several app instances with Redis, LiveKit clusters & regions, Egress / captions workers  |
| [Recording](https://docs.mirotalk.com/mirotalk-lk/recording/)                       | Recording with LiveKit Egress or in the host's browser, locally or to S3                 |
| [Live streaming](https://docs.mirotalk.com/mirotalk-lk/streaming/)                  | Stream meetings to YouTube, Twitch, Facebook or any RTMP server                          |
| [Live captions](https://docs.mirotalk.com/mirotalk-lk/captions/)                    | Captions agent with self-hosted Whisper, OpenAI or Deepgram                              |
| [Webhooks](https://docs.mirotalk.com/mirotalk-lk/webhooks/)                         | `room.started`, `room.ended`, `recording.finished` and `stream.finished` events          |
| [HTTP API](https://docs.mirotalk.com/mirotalk-lk/api/)                              | Token, host, waiting room and webhook endpoints                                          |
| [FAQ](https://docs.mirotalk.com/mirotalk-lk/faq/)                                   | Short answers to common questions and troubleshooting                                    |

For contributors, in this repository:

| Guide                              | What's inside                                      |
| ---------------------------------- | -------------------------------------------------- |
| [Development](docs/development.md) | Architecture, scripts, tests and project structure |
| [Roadmap](docs/roadmap.md)         | What could come next                               |

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md); what changed in each release is in [CHANGELOG.md](CHANGELOG.md). Please report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

Copyright © 2026 Miroslav Pejic

Licensed under the [GNU Affero General Public License v3.0](LICENSE) ([AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html)). If you run a modified version as a network service, you must offer its source code to its users.
