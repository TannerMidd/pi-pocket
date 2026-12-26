# Releases

Pi Pocket ships a stable release every Friday. Between two Fridays, the next release comes out as betas that people can choose to run.

**Latest beta: [0.37.0-beta.9](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.0-beta.9) · Your Claude plan, through your own Claude Code.** Pi can work with the Claude models of your Claude plan. Install Claude Code on the computer that runs Pi Pocket, run `claude auth login` there, and open **Providers** ([features](features.md)).

> [!WARNING]
> **0.37.0 deletes the worktree folders** of linked workers that their lead accepted or archived, after 2 hours, with ignored files, uncommitted `.env` files, and the worker's scratch folder. **Clones and other repositories in those folders go too, also with work that is on no remote.** Conversations stay, and other uncommitted work of the worktree is saved on the worker's branch first. That branch is deleted only when its last commit is on a local branch of yours and nothing was saved on it. Workers that were finished before the update keep their folders until you tap **OK** in the bar at the top. The betas up to 0.37.0-beta.9 do not ask: their time starts at the first start. To keep all folders, turn off **Clean up finished workers' worktrees** in **Menu → App settings → Worktrees**, for those betas before you update.
>
> On a Mac, some system programs that detach themselves go on after you stop the background job that started them. Use of your Claude plan counts at API prices for the spend limits.

**[0.37.0-beta.8](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.0-beta.8).** On a large touch screen, a slim bar at the left has your places and widgets, and the session list is beside the chat. It was not tested on a real phone yet. If Pi Pocket freezes for a minute, it now starts again by itself. A server that a worker starts for its work is closed when the worker is finished. When the disk is full, a file that Pi edits keeps its old text in most cases.

**[0.37.0-beta.7](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.0-beta.7).** The report of a linked worker reaches its lead once nothing that was started in its session still runs. Programs that a worker leaves running are closed. After its lead accepts a worker, the rest is automatic: at the set time its folders go, and it is archived. When you stop a background job, it shows as stopped only once its programs have ended, except for some system programs on a Mac that detach themselves.

**[0.37.0-beta.6](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.0-beta.6).** Commands and file work of each agent run in a process of its own, so one that hangs or crashes holds up only itself. Each linked worker gets a scratch folder for its temporary files, which goes after its work is accepted. A project folder that does not answer (iCloud, a network) no longer freezes the app: only the sessions in it wait.

**[0.37.0-beta.5](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.0-beta.5).** Widgets now stay open when you change sessions: dock them, let them float, fold them, or give them a window of their own. Find one from the launcher, with `@`, or in **Tools → Widgets** ([guide](widgets.md)). The app is calmer on a computer, and a finished worker leaves only its chat and, when needed, its branch.

With Lancet Guard off, commands that a lead sends to a linked session run without an approval card ([#657](https://github.com/TannerMidd/pi-pocket/pull/657)). Tool search is off unless you chose a setting. An update in the app does not replace Node.js: the new [Windows](windows.md#updates) or [macOS](macos.md#updates) installer does.

**Latest release: [0.36.12](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.12).** Ask Pi to save a plan, even with **Strict delegation** on. Open **Plan · v1** by the message box to copy it or request changes. In Plan mode, approve the revision you reviewed. Saving a draft does not change files or approve work ([#644](https://github.com/TannerMidd/pi-pocket/pull/644)).

The web app uses smaller corners across panels, menus and buttons. You can undo an extension setting reset before saving ([#645](https://github.com/TannerMidd/pi-pocket/pull/645)). The website and docs now link to [Pi Pocket Desktop](desktop-app.md) ([#643](https://github.com/TannerMidd/pi-pocket/pull/643)).

**[0.36.11](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.11).** With **Lead-only cards** on by default, linked workers report questions to the lead instead of asking you in a separate session. Subagents always report to their parent. To let linked workers ask you directly, turn off **Lead-only cards** in **Menu → Extensions → Agent Teams**. **Strict delegation** always keeps it on. Existing cards and tool approvals do not change ([#641](https://github.com/TannerMidd/pi-pocket/pull/641)).

**[0.36.10](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.10).** With **Strict delegation** on, leads can now delegate tasks to **Antigravity** and manage its runs when the owner enables it and asks for it. Leads still cannot run commands or edit files directly.

**[0.36.9](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.9).** With **Strict delegation** on, leads now get relay instructions and can reply to messages and fetch attachments through their session’s connector. They can still search and read earlier messages with **Total Recall**. Leads cannot edit files or run commands. Linked workers handle those tasks ([#638](https://github.com/TannerMidd/pi-pocket/pull/638)).

**[0.36.8](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.8).** Two new options are off by default. With **Strict delegation** in Agent Teams, leads can only read and coordinate. Workers keep their usual tools for edits, commands, and checks ([#635](https://github.com/TannerMidd/pi-pocket/pull/635)). **Freehand (experimental)** gives ordinary sessions a short prompt and only `bash`. It pauses **Done when** checks and leaves PiP unchanged ([#634](https://github.com/TannerMidd/pi-pocket/pull/634)). Freehand takes precedence over strict delegation. Turn Freehand off to restore the **Strict lead** label and restrictions ([#636](https://github.com/TannerMidd/pi-pocket/pull/636)).

Slash command suggestions no longer flicker on short screens ([#622](https://github.com/TannerMidd/pi-pocket/issues/622), reported by [@I4son](https://github.com/I4son), [#633](https://github.com/TannerMidd/pi-pocket/pull/633)).

**[0.36.7](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.7).** The browser's `theme-color` and `color-scheme` now follow the background Pi Pocket actually shows, including CSS overrides and live palette previews. Paired palettes follow your system's light or dark mode. Cached first paint and late stylesheet loads use the correct colors, and one tab no longer overwrites another tab's theme cache ([#629](https://github.com/TannerMidd/pi-pocket/pull/629), by [@nikau-herewini](https://github.com/nikau-herewini)). This patch includes all changes from 0.36.6.

**[0.36.6](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.6).** When a linked worker reaches the model's output limit, automatic reports and `team read` keep the reply text and add `Output limit reached. This reply may be incomplete.` Normal replies are unchanged ([#627](https://github.com/TannerMidd/pi-pocket/issues/627), [#630](https://github.com/TannerMidd/pi-pocket/pull/630)). This patch includes all changes from 0.36.5.

**[0.36.5](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.5).** The Windows and macOS installers include Node.js 26.15.1 to fix a [critical JSON.parse vulnerability in Node.js 26](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability). **An in-app update does not replace Node.js.** Run the new [Windows](windows.md#updates) or [macOS](macos.md#updates) installer over the old installation. For npm or source installs, update Node.js separately, then quit and relaunch Pi Pocket. Node.js 22 and 24 are not affected by this issue. The launcher also warns about missing [December security fixes](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases) on those lines.

A stale tab no longer shows a black strip beside the update notice ([#624](https://github.com/TannerMidd/pi-pocket/issues/624), [#625](https://github.com/TannerMidd/pi-pocket/pull/625)). Thanks to Bugasu for the report.

**[0.36.0](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.0) · Pocket workspace, Changes, and worktrees.** The Pocket theme puts your messages on the right and Pi's replies on the left, above a floating message box. The Sessions sidebar starts at 376 px instead of 432 px. You can interrupt a panel transition by opening another panel. In **Appearance → Motion**, **Auto** follows your system setting. Choose **Reduced** to limit motion in this browser.

Opening chats and scanning Changes do less work under concurrent sessions, and large diffs stay responsive with accurate **Viewed** state while responses stream. When Files docks beside the conversation, typing stays in **Go to file** instead of changing your draft. In Changes, rotating your phone keeps the line you were reading in view, and clearing a temporary filter restores your place if the diff has not changed. A slow symbolic link no longer holds up the folder picker.

Worktrees use project-drive placement (or an explicit `--worktrees` / `PI_POCKET_WORKTREES_DIR` override), pre-creation space checks, and owner controls in **Menu → App settings → Worktrees** (see **Worktrees** in [Features](features.md)). **Allow new worktrees** is on by default while creation stays opt-in per session. **Clean up finished workers' worktrees** is on by default for newly created owner-owned linked workers: after explicit lead acceptance or manual archive, a clean worktree is released after a configurable inactivity delay (default 2 hours), while the branch and read-only history remain (start a new session or worker to continue). Completion, agent archive, or idleness alone do not start release, and follow-up activity cancels a pending release. Session cleanup's separate **Automatic worktree cleanup** for idle archived sessions remains off by default.

Updating from 0.35.0 does not change stored sessions. See [Updates and backups](running.md#updates-and-backups) for installation steps.

**[0.35.0](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.35.0) · Desktop dialogs, phone editing and worktree cleanup.** Dialogs fit their contents on desktop. On a phone, you can keep reading an earlier reply as new text arrives. Owners can inspect worktrees and remove eligible ones by hand. Automatic cleanup is off by default. It removes only clean worktrees from their own archived sessions after a period of inactivity.

**[0.34.0](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.34.0) · Total Recall and Pi 1.10.** Pi can reread earlier messages after a long chat is summarized. This release also fixes cases where a stop, restart, or crash could lose a message, report, or notice.

> [!WARNING]
> **0.34.0 changes stored data one way.** Pi 1.10 upgrades stored conversation documents (`pi.live` 3 → 4) the first time it writes them. Pi Pocket 0.33, on Pi 1.8, then cannot start on that data. Back up `~/.pi-pocket` before you update. To go back to 0.33, restore that backup: do not install 0.33 over the upgraded data.

**[0.33.2](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.33.2).** Set an optional per-model auto-compaction threshold from the context meter, and download the viewed artifact version from its Share menu.

## The week

| When                    | What happens                                                                                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Friday, after a release | The branch of the next release opens: `release/X.Y.0`, from `main`.                                                                                                                                |
| Saturday to Thursday    | Ready pull requests merge into the release branch. A beta comes out when something worth trying lands.                                                                                             |
| Thursday, end of day    | Code freeze: from now on, only fixes go into the release branch. The last beta comes out.                                                                                                          |
| Friday                  | The review and live-test rounds run on the release branch, and their fixes go in. Then the release pull request merges into `main`, and the tag `vX.Y.0` and the GitHub release publish it to npm. |

A week with nothing to ship has no release. A change that is not ready by the freeze waits for the next week.

## Versions

- **A weekly release is a minor version**: 0.26.0, then 0.27.0. Pi Pocket is before 1.0, so a minor version can also change behavior. The notes say so.
- **A beta is the next release with a number**: `0.27.0-beta.1`, `0.27.0-beta.2`. Its commit is "Version 0.27.0-beta.N", and only `package.json` and `package-lock.json` change in it.
- **A fix that cannot wait for Friday is a patch release** (0.27.1), from the last release's tag, on any day. It goes into the open release branch too.

## Pull requests

- Open pull requests against `main`. A maintainer merges a ready one into the open release branch, with a merge commit that names the pull request and its author: `Merge PR #186: … (@Haichiu)`. Your commits keep your name.
- A maintainer's follow-up commits on a pull request name it too: "Follow-up to PR #186 by @Haichiu".
- GitHub marks the pull request merged when the release branch merges into `main`.

## Publishing a beta

1. On the release branch, set the version: `npm version 0.27.0-beta.1 --no-git-tag-version`, then commit "Version 0.27.0-beta.1".
2. Run `npm run check`, `npm run lint`, and `npm test`.
3. Push the branch and the tag `v0.27.0-beta.1`.
4. Make a GitHub release from the tag and mark it as a pre-release. Its notes are short: what is new since the last beta, with credits, written as [release-notes.md](release-notes.md) says.
5. Publishing the release runs `.github/workflows/publish.yml`. A version with a pre-release part goes to npm's `beta` dist-tag, never to `latest`.

A pre-release on GitHub is not the repository's latest release, and the version tag of a beta is not a release tag for updates. So people who do not choose betas never get one.

## Running betas

- **From the app**: turn on **Beta updates** in Menu → Extensions → Installed → Pi Pocket updates (since 0.27.0). Menu → Update Pi Pocket then offers betas too, marked **Beta**. Turn it off to wait for the next stable release: the app never offers an older version. With **Install new versions by themselves** on too, betas install by themselves.
- **A global npm install**: `npm install -g pi-pocket@beta`. To switch to stable, run `npm install -g pi-pocket@latest` when the stable version is at least as new as your beta. If you downgrade, restore a compatible backup before starting Pi Pocket.
- **A git checkout**: `git checkout v0.27.0-beta.1`, then `npm install`.

A beta is tested less than a release. Back up `~/.pi-pocket` before you run one: a beta can change stored data one way, and then the version before it cannot read the data.
