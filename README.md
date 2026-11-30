<div align="center">

# Pi Pocket

**Your Pi coding agent, in your pocket.**

Start a coding session on your computer, check its diff on your phone, and invite a teammate to the same conversation. Pi runs on your machine, in your project, with your models. No cloud VM required.

[![Release](https://img.shields.io/github/v/release/TannerMidd/pi-pocket?color=eb927b)](https://github.com/TannerMidd/pi-pocket/releases/latest)
[![Node.js 22.19+](https://img.shields.io/badge/node-%E2%89%A5%2022.19-5f7d44?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![MIT license](https://img.shields.io/badge/license-MIT-7ca3d2)](LICENSE)

<a name="documentation"></a>

[Quick start](#quick-start) · [Highlights](#highlights) · [Feature tour](docs/features.md) · [Website](https://tannermidd.github.io/pi-pocket/) · [Docs](https://tannermidd.github.io/pi-pocket/docs/)

<img src="https://tannermidd.github.io/pi-pocket/shots/desktop.webp" alt="Desktop: review a test diff while another session waits for approval to push." width="74%"> <img src="https://tannermidd.github.io/pi-pocket/shots/pip-phone.webp" alt="Phone: check in on other sessions with PiP." width="21%">

</div>

## Highlights

- **Durable work.** Restart the server mid-run and [Pi Durable](https://earendil.com/posts/pi-durable/) resumes from the last committed step in one SQLite file. Schedule checks with `/schedule`, loop until a command passes with `/until`, watch pull requests with `/watch`, or run background tasks with tracked job attempts.
- **Agent orchestration and Priority.** Delegate focused work to subagents or spin up full **Agent Teams** child sessions with collapse-first tree connectors in the sidebar and a paginated Family Explorer for large trees. **Priority** groups sessions by what needs you (`Needs you`, `Ready to read`, `Working`, `Quiet`), and **PiP** follows runs and reports back.
- **On-device classification with Pulse Nano.** Optional 1-click setup in **Menu → Providers** downloads Pulse Nano (~123 MB INT8 ONNX on CPU, SHA-256 verified, zero cloud calls) — or point classification at any cloud model you already use. Powers automatic memory suggestions, stuck-loop detection, run outcome labels, relay screening, and PiP session search, with live activity in **Classifier Hub**.
- **Relay.** Connect a Discord, Slack, Telegram, or Matrix conversation to a Pi session directly from your machine — no public server required. Optional **Relay triage** screens untrusted inbound messages and holds outbound replies that look like leaked secrets. [Relay setup](docs/extensions/relay.md).
- **Memory.** Short lessons scoped to **This project**, **Everywhere**, or **This session** (plus **PiP only**). Pi proposes lessons when asked or when a standing rule appears; nothing takes effect until the owner approves.
- **Multiplayer.** Invite a teammate to watch or steer with live presence, take-turns driving, queued follow-ups, quote replies, and a side chat Pi does not read.
- **Browser, artifacts, and themes.** Watch Pi drive a real Chromium browser or inspect versioned HTML, Markdown, and SVG artifacts beside the conversation. Fork from any reply into a git worktree. Switch between **Pocket**, **Lantern**, every Omarchy palette, or your own CSS theme folder.

## Quick start

With **Node.js 22.19 or newer**:

```bash
npm install -g pi-pocket
pi-pocket
```

Or try `npx pi-pocket`. Choose how your devices should connect, then open the launcher's sign-in link or scan its QR code. **Keep that link private: it signs you in as the owner.** In the app, open **Providers** to connect a model provider (or use an existing Pi sign-in), optionally install **Pulse Nano** for local classification, and start a session in the folder you want Pi to work in.

**Prefer a desktop app?** Download the [latest stable release](https://github.com/TannerMidd/pi-pocket/releases/latest). Both installers include Node.js and install for your account without admin rights. They are unsigned; the platform guides cover verification and first launch.

- <a name="windows-installer"></a>**Windows:** [`Pi-Pocket-Setup-<version>.exe`](docs/windows.md). Install Git for Windows if you need Pi's shell tools and don't already have Bash.
- <a name="macos-package"></a>**macOS:** [`Pi-Pocket-<version>.pkg`](docs/macos.md) for Apple silicon or Intel, macOS 13.5 or newer.
- <a name="other-ways-to-run-it"></a>**Other setups:** [Android with Termux](docs/running.md#android-termux) · [Docker or Podman](docs/docker.md) · [Nix](flake.nix) (`nix run github:TannerMidd/pi-pocket`) · [Linux systemd service](docs/systemd.md).

**Updates and cleanup:** Menu → **Update Pi Pocket** handles supported installs (including Docker with its persistent npm-global volume). Menu → **Clean up archived sessions** removes old worktrees, uploads, and schedules, with optional next-restart SQLite purge and compaction. See [updates and backups](docs/running.md#updates-and-backups).

## Remote access

Choose `local` for this machine, `lan` for a trusted local network (plain HTTP), `tailscale` or `tailscale-serve` for your tailnet, or `cloudflare` for a public HTTPS tunnel that still requires sign-in. The [launcher guide](docs/running.md#remote-access) lists prerequisites and flags. In the desktop app, use **Menu → Sign in another device**.

> [!WARNING]
> Anyone who can steer Pi can run commands as your user. A session invite limits what someone sees in the app, not which files Pi can reach. Give steering access only to people you would trust at your keyboard. [Security model](SECURITY.md).

### Behind a reverse proxy on a Unix socket

On a shared host, use `--socket` in a protected directory rather than proxying to a TCP port another user could claim during a restart. See [socket permissions, Caddy, and nginx examples](docs/running.md#behind-a-reverse-proxy-on-a-unix-socket).

## Development

```bash
git clone https://github.com/TannerMidd/pi-pocket.git
cd pi-pocket
npm install
npm start
```

There's no build step. Run `npm run check` for types and API references, `npm run lint` for style, and `npm test` for the test suite. Use `node test/serve.ts` to try changes on an isolated copy. See [Contributing](CONTRIBUTING.md), the [code map](docs/map.md), and [safe self-editing](docs/self-editing.md).

## Limitations

One server process owns the database. Git worktrees separate files; they are not sandboxes. The built-in browser needs a Chromium-based browser on the host. Pi Pocket has its own extension API; Pi CLI extensions do not run unchanged. [Full limitations](docs/features.md#limitations).

## Credits and license

Inspired by [Mario Zechner's Pi app demo](https://x.com/badlogicgames/status/2106452296087302173). Pi Pocket is an independent project, not affiliated with Earendil. [MIT](LICENSE); the [bundled fonts](web/fonts/) and dependencies retain their own licenses, including [libheif-js](https://github.com/catdad-experiments/libheif-js) (LGPL-3.0). [Report a security problem privately](SECURITY.md#reporting-a-problem).
