# Running Pi Pocket in Docker or Podman

Pi Pocket runs from its source with Node.js, so the container is thin: Node, Chromium for the Browser panel, and the command-line tools the built-in extensions use (`git`, `gh`, `ripgrep`, `fd`, and `cloudflared`).

The image is built from the repository root. [`docker-compose.yml`](../docker-compose.yml) is the usual way to run it; [`docker/Dockerfile`](../docker/Dockerfile) works with plain `docker run` or `podman run` too.

## Start it

```bash
cp .env.example .env    # optional, but it is where the external folders are set
docker compose up -d --build
# or
podman compose up -d --build
```

Then read the owner's sign-in link from the log. It is the key to this server, so keep it private:

```bash
docker compose logs pi-pocket | grep '/login?token='
podman logs pi-pocket | grep '/login?token='
```

The link is printed again on every start. Open it once per browser. The launcher's interactive menu is not available in a container, so the access mode comes from `PI_POCKET_ACCESS` (default `lan`).

In `lan` mode the printed link names the container's own address (often `172.x.x.x`), which other devices cannot reach. Keep its path and token, and change the address to the host's: `http://localhost:8787/login?token=…` on the host, or the host's address on the local network for a phone. Invite links use the address the app is open at, so open it at the host's network address before you invite someone.

Stop it with `docker compose down` or `podman compose down`. `down -v` is not needed for anything here: the state is in the host folders, not in an anonymous volume.

The container's entrypoint clears Chromium's stale `Singleton*` locks in `./data/browser/profile`. Without that, a recreated container can refuse to start the embedded browser, because the old locks name the previous container.

## Folders from the host

Every folder that matters is a bind mount, so it stays outside the container and outside the image. Change the left-hand side in `.env` to use a folder anywhere on the host.

| Variable               | Default             | In the container   | Holds                                                                                             |
| ---------------------- | ------------------- | ------------------ | ------------------------------------------------------------------------------------------------- |
| `PI_POCKET_DATA`       | `./data`            | `/data`            | `pocket.sqlite`, `config.json`, `push.json`, uploads, worktrees, the browser profile, and logging |
| `PI_POCKET_EXTENSIONS` | `./data/extensions` | `/data/extensions` | The owner's drop-in extensions, loaded from this folder                                           |
| `PI_POCKET_THEMES`     | `./data/themes`     | `/data/themes`     | The owner's themes, loaded from this folder                                                       |
| `PI_POCKET_PI_DIR`     | `./data/pi`         | `/home/node/.pi`   | Pi's `agent/` folder: `auth.json`, `settings.json`, skills, prompts, trust, sessions, packages    |
| `PI_POCKET_WORKSPACE`  | `./data/workspace`  | `/workspace`       | The projects Pi works on, and where new sessions start                                            |
| `PI_POCKET_APP`        | `app` (a volume)    | `/app`             | Pi Pocket's own code, a git checkout that the app updates ([Updating](#updating))                 |

The mounts are nested on purpose: `extensions`, `themes`, `pi`, and `workspace` are separate host folders under `./data`, even though the app reads them inside `/data` or `/home/node`. Dropping a `.ts` file into `./data/extensions` makes it appear in Menu → Extensions, off until the owner turns it on. The gallery's **Install** writes there too.

Pi's sign-ins live in `./data/pi/agent/auth.json`, not in Pi Pocket's database. Keeping that folder means a fresh database reuses the same sign-ins, and a Pi CLI on the host can share it (`PI_CODING_AGENT_DIR=/absolute/path/to/data/pi/agent`).

Provider keys can go in `.env` and the `environment:` block of the Compose file instead. Keys are not written to the image.

## Access and ports

`PI_POCKET_BIND` is the host address the port is published on, and `PI_POCKET_PORT` is the port on both sides (default `8787`). For phones on the same network, leave the default `0.0.0.0` and `PI_POCKET_ACCESS=lan`.

For a single machine only, publish the port on the host's loopback address and keep `lan` inside the container:

```dotenv
PI_POCKET_BIND=127.0.0.1
PI_POCKET_ACCESS=lan
```

Do not use `PI_POCKET_ACCESS=local` with the published port: `local` listens on the container's own `127.0.0.1`, which the host cannot reach.

`cloudflare` works in the container: the image already contains `cloudflared`, so the launcher does not need a terminal to download it. The tunnel runs inside the container, and the published port is not used. `tailscale` looks for a Tailscale address in the container, which it usually does not have. Run Tailscale on the host instead: publish the port on `127.0.0.1` as above and point `tailscale serve` at it, or run the container with `network_mode: host`.

`tailscale-serve` does not work from the container as shipped: the image has no `tailscale` command, and it would need the host's `tailscaled` socket as well. Keep Tailscale on the host and mount the port by hand, as above; the launcher's own mode is for a native install.

## Permissions

Compose runs the container as root. With rootless Podman, root inside the container is your own host user, so the bind-mounted folders are writable without extra work. This is why the default is root, despite the Browser panel being a Chromium process.

With Docker, root is root. The app still works, but files created in the mounts belong to root on the host. To run as your user instead, make sure the external folders are owned by that user and add this to the service:

```yaml
user: "1000:1000"
```

Then set `HOME` to a writable folder (`HOME: /home/node` works when the uid is `1000`, the image's `node` user) and make `./data` writable by it. A new `app` volume belongs to the `node` user, so it is writable by uid `1000`. A volume that root filled first is not: remove it, as [Updating](#updating) says, after you change the user. Leave `--no-sandbox` in `PI_POCKET_BROWSER_ARGS` in that case too, unless you have added the kernel's user-namespace permissions the Chromium sandbox needs.

The service sets `no-new-privileges`: no process in the container can gain privileges through setuid programs or file capabilities. Chromium runs with `--no-sandbox` in the container, so this, and not running as root, are what limit a page that breaks out of the browser.

On an SELinux host, add `:Z` to bind mounts, or run `chcon` on the folders yourself.

## Updating

Pi Pocket in the container is a git checkout, so it updates itself as a native checkout does: **Menu → Update Pi Pocket**, or by itself when **Install new versions by themselves** is on (Menu → Extensions → Installed → Pi Pocket updates). The update and the restart happen inside the running container.

### Where the code is

The image keeps Pi Pocket in `/opt/pi-pocket`. The container runs it from `/app`, which Compose mounts from the named volume `app` (`pi-pocket_app`), so an update stays when the container is made again. Before the launcher starts, the entrypoint ([`docker/app-volume.ts`](../docker/app-volume.ts)) decides what `/app` holds:

| `/app` is                                                                  | The entrypoint                                                  |
| -------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Empty (the first start)                                                    | Copies the image's Pi Pocket into it                            |
| From this same image                                                       | Keeps it, with the updates the app made                         |
| From an older build, and the new image has the same version or a newer one | Replaces it with the image's Pi Pocket                          |
| Updated by the app past the new image's version                            | Keeps it                                                        |
| In the middle of an update, or with changes someone made in its files      | Keeps it, and says so in the log                                |
| A Pi Pocket that no image copied (no `.pocket-image.json`)                 | Runs it as it is: [your host checkout](#run-your-host-checkout) |
| Not empty, and not Pi Pocket                                               | Stops, without changing it                                      |

The log says which one happened, and whether updates from the app are on:

```bash
docker compose logs pi-pocket | grep -A1 '/app'
```

To start again from the image, remove the volume. The external folders and the database are not in it:

```bash
docker compose down
docker volume rm pi-pocket_app
docker compose up -d
```

`PI_POCKET_APP` in `.env` puts the copy in an empty host folder instead (`PI_POCKET_APP=/srv/pi-pocket-app`). With `docker run`, mount a volume at `/app` yourself (`-v pi-pocket-app:/app`): without one, updates last only until the container is removed.

### Run your host checkout

By default, the container's copy and the checkout you build from are separate: an update from the app changes the volume, never the host folder. To have the app update the host checkout itself, mount the checkout at `/app`:

```dotenv
PI_POCKET_APP=.
```

The container then runs the host's files, and an update moves the host checkout forward. The image gives only Node.js, Chromium, and the tools. A rebuild does not change the checkout. When the checkout has no `node_modules`, the entrypoint installs the packages once (`npm ci --omit=dev`).

This is optional, and it has costs:

- **Owners of the files.** With Docker, root in the container writes root-owned files into the checkout, and `git pull` as your own user then fails. Run the container as your user (`user: "1000:1000"`, as [Permissions](#permissions) says), or use rootless Podman.
- **One server per checkout.** The container installs Linux packages into the checkout's `node_modules` and keeps its update state in `.pocket-update/`. Do not run Pi Pocket from the same folder on the host at the same time.
- **The rules of a native checkout.** An update needs a checkout with no changes that are not committed and no commits that the release does not have. The update sheet says what is in the way.
- **Docker Desktop (Windows, macOS).** Bind mounts are slower there, and file changes made on the host may not reach the container's file watchers. A Linux host has neither problem.

To go back to the default, remove `PI_POCKET_APP` from `.env` and run `docker compose up -d`.

### What makes the image updatable

The build ([`docker/checkout.ts`](../docker/checkout.ts)) clones the repository that `package.json` names, with commits and trees but no file contents until they are needed (`--filter=blob:none`). It looks for the commit with the same files as the build context: the tag of the context's version (`v0.31.0`), then the default branch. It checks that commit out, so the image is the release you built, with its git history. New files of the context's own, which the commit does not have and its `.gitignore` does not leave out, are copied in too, and the build log names them. They do not stop an update, since an update leaves files that git does not track alone.

Updates from the app are off, and the log and the update sheet say why, when:

- **The build could not reach the repository.** The image is a plain copy of the context, without git. Rebuild with network access.
- **The context has changes that no commit there has**: your own edits, or a branch that is not pushed. The image is the nearest commit with your files copied over it, and the update sheet lists them as changes that are not committed. Commit and push them, then set `PI_POCKET_REF` in `.env` to a tag, a branch, or a full commit hash that has them, and rebuild. To build from a fork, set `PI_POCKET_REPOSITORY` to its address too.

### What still needs a rebuild

An update from the app moves only Pi Pocket's code and packages. Node.js, Chromium, `git`, `gh`, `ripgrep`, `fd`, and `cloudflared` stay as the image was built, and the log says so at each start once the code is newer than the image. The update sheet checks only the Node.js version a release needs. When a new version does not start, the launcher goes back to the version before. Rebuild from a newer checkout to bring the rest up to date:

```bash
git pull
docker compose up -d --build
```

The new image replaces `/app` when its version is the same as the one there or newer, as the table says. The external folders and the database are untouched. Extensions in `./data/extensions` are live-edited without a rebuild.

## Security

Anyone who can steer a session can run commands in this container as its user. With the default root user that means every file in the mounted folders, and every provider key in the environment. Mount only the projects you would trust Pi with, keep the port off the public internet unless you use a tunnel, and read [SECURITY.md](../SECURITY.md) before inviting other people.
