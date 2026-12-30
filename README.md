<div align="center">

# Pi Pocket

**Your Pi coding agent, in your pocket.**

Start a coding session on your computer, check its diff on your phone, and invite a teammate to the same conversation. Pi runs on your machine, in your project, with your models. No cloud VM required.

[![Release](https://img.shields.io/github/v/release/TannerMidd/pi-pocket?color=eb927b)](https://github.com/TannerMidd/pi-pocket/releases/latest)
[![Node.js 22.19+](https://img.shields.io/badge/node-%E2%89%A5%2022.19-5f7d44?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![MIT license](https://img.shields.io/badge/license-MIT-7ca3d2)](LICENSE)

<a name="documentation"></a>

[Quick start](#quick-start) · [Pi Pocket Desktop](#pi-pocket-desktop) · [Highlights](#highlights) · [Feature tour](docs/features.md) · [Website](https://tannermidd.github.io/pi-pocket/) · [Docs](https://tannermidd.github.io/pi-pocket/docs/)

<img src="site/shots/hero/desktop.webp" alt="Pi Pocket in a desktop browser: Pi fixes the $50 free shipping rule and runs the tests." width="74%"> <img src="site/shots/hero/phone.webp" alt="The same session on a phone, showing the one-line diff and three passing tests." width="24%">

</div>

## Highlights

- **Durable work.** Restart the server mid-run and [Pi Durable](https://earendil.com/posts/pi-durable/) picks up where it left off from one SQLite file. Schedule checks with `/schedule`, loop until a command passes with `/until`, watch pull requests with `/watch`, or run background jobs you can inspect and resume.
- **Agents and Priority.** Hand focused tasks to subagents, or use **Agent Teams** to start linked child sessions that report back. Linked sessions start collapsed in the sidebar and expand inline with connectors. **Priority** groups sessions by what needs you (`Needs you`, `Ready to read`, `Working`, `Quiet`), and **PiP** follows runs for you.
- **Local classification with Pulse Nano.** Install Pulse Nano from **Menu → Providers** (~123 MB ONNX model on CPU, no cloud API calls), or pick a cloud model instead. It handles memory suggestions, stuck-loop checks, run outcome labels, relay screening, and PiP session search. View verdicts in **Classifier Hub**.
- **Relay.** Connect Discord, Slack, Telegram, or Matrix to a Pi session from your machine, with no public server. Optional **Relay triage** screens messages from unknown senders and holds replies that contain secrets. [Relay setup](docs/extensions/relay.md).
- **Memory.** Save short lessons for a project, a session, PiP, or everywhere. Pi proposes lessons when asked or when you state a standing rule; nothing takes effect until the owner approves it.
- **Multiplayer.** Invite teammates to watch or steer. See who is in the session, take turns driving, queue follow-ups, quote replies, or talk in a side chat Pi does not see.
- **Browser, artifacts, and themes.** Watch Pi test a page in Chromium or open versioned HTML, Markdown, and SVG artifacts beside the chat. Fork any reply into a git worktree. Pick from **Pocket**, **Lantern**, any Omarchy palette, or your own CSS theme.
- **[Mesh Architecture](docs/architecture.md#mesh-architecture).** Web extensions can extend each other. The Workbench example puts sessions side by side. A second extension, Next up, adds a panel to Workbench that shows which sessions need you.

## Quick start

With **Node.js 22.19 or newer**:

```bash
npm install -g pi-pocket
pi-pocket
```

Or try `npx pi-pocket`. Choose how your devices should connect, then open the launcher's sign-in link or scan its QR code. **Keep that link private: it signs you in as the owner.** A short walkthrough then opens: connect a model provider (or use an existing Pi sign-in), and turn on the features you want. **They all start off**, except update checks; Menu → **Set up features** opens it again. Then start a session in the folder you want Pi to work in. If you update an existing Pi Pocket, your features stay as they are.

**Web app in its own window.** Download the [stable Windows or macOS installer](https://github.com/TannerMidd/pi-pocket/releases/latest). Both installers include Node.js and install for your account without admin rights. They are unsigned; the platform guides cover verification and first launch.

- <a name="windows-installer"></a>**Windows:** [`Pi-Pocket-Setup-<version>.exe`](docs/windows.md). Install Git for Windows if you need Pi's shell tools and don't already have Bash.
- <a name="macos-package"></a>**macOS:** [`Pi-Pocket-<version>.pkg`](docs/macos.md) for Apple silicon or Intel, macOS 13.5 or newer.
- <a name="other-ways-to-run-it"></a>**Other setups:** [Android with Termux](docs/running.md#android-termux) · [Docker or Podman](docs/docker.md) · [Nix](flake.nix) (`nix run github:TannerMidd/pi-pocket`) · [Linux systemd service](docs/systemd.md).

**Updates and cleanup:** Menu → **Update Pi Pocket** handles supported installs (including Docker with its persistent npm-global volume). Menu → **Clean up archived sessions** removes old worktrees, uploads, and schedules, with optional next-restart SQLite purge and compaction. See [updates and backups](docs/running.md#updates-and-backups).

## Pi Pocket Desktop

[**Pi Pocket Desktop**](https://github.com/TannerMidd/pi-pocket-desktop) is a separate native app. Connect to your existing Pi Pocket server or let Desktop start one locally. **Back up `~/.pi-pocket` before first launch**: the local server shares your sessions and settings.

[Download v0.1.0-alpha.9](https://github.com/TannerMidd/pi-pocket-desktop/releases/tag/v0.1.0-alpha.9) for Linux x86_64, Windows x64 or Apple silicon. Intel Mac builds ended at alpha.2. [All Desktop releases](https://github.com/TannerMidd/pi-pocket-desktop/releases).

This is an alpha. Expect rough edges. The [feature comparison](https://github.com/TannerMidd/pi-pocket-desktop/blob/a72b428b9d38c138fe64d7181a1d7cc0e289e3ed/docs/parity.md) reports 97% feature coverage against the 0.36.7 web app. That measures what is in the source, not what passed live tests. Use the web app for interactive HTML and third-party JavaScript extension interfaces.

## Remote access

Choose `local` for this machine, `lan` for a trusted local network (plain HTTP), `tailscale` or `tailscale-serve` for your tailnet, or `cloudflare` for a public HTTPS tunnel that still requires sign-in. The [launcher guide](docs/running.md#remote-access) lists prerequisites and flags. In the web app, use **Menu → Sign in another device**.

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
