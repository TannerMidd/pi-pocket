# Writing extensions

An extension gives Pi something new:

- a **tool** that Pi can call,
- a **section** of Pi's system prompt,
- a **hook** that checks or changes Pi's tool calls and answers,
- or a durable **task**.

A module can also add to the app itself: **routes** on the server, a **browser module** with rail buttons, pages, sheets, panels, status-line items, menu rows, and launcher actions, and **commands** that people run from the message box without Pi ([Adding to the app](extensions/app.md)). Pi Pocket's own features are modules too (`src/server/extensions/`). The owner can add modules of their own, without a change to Pi Pocket's code.

Extensions come from Pi Durable. Its README tells about the parts in depth: `node_modules/@earendil-works/pi-durable/README.md` in Pi Pocket's folder (Extensions, Tools, System Prompt, Hooks, Your Own State). These pages tell what Pi Pocket adds, and how to write an extension that works well. The rules for extensions are in [the policies](extensions/policies/index.md).

## Where to read next

This page is the map. Read all of it, then only the pages that your task needs.

| To                                                              | Read                                                                                                            |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Learn the 8 concepts of an app, on 1 page                       | [The author's model](extensions/model.md)                                                                       |
| Build a whole app: data, a view, Pi's tool, sharing, tests      | [Build an app](extensions/build-an-app.md)                                                                      |
| Make a first extension, step by step                            | [Your first extension](extensions/first-extension.md)                                                           |
| Change the app with Pi, live, in the conversation               | [Changing the app with Pi](extensions/customize.md)                                                             |
| Know what the file must be, and how it loads and fails          | [Modules, loading, and errors](extensions/modules.md)                                                           |
| Give PiP, the owner's assistant, your module's tools too        | [Extensions for PiP](extensions/modules.md#extensions-for-pip)                                                  |
| Give Pi a tool                                                  | [Tools](extensions/tools.md)                                                                                    |
| Add a rule to Pi's system prompt                                | [Prompt sections](extensions/prompt-sections.md)                                                                |
| Check or change Pi's tool calls and answers                     | [Hooks](extensions/hooks.md)                                                                                    |
| Use the app's services, and work with older servers             | [Using the host](extensions/host.md)                                                                            |
| Start sessions, and send messages between them                  | [Starting and messaging sessions](extensions/linked-sessions.md)                                                |
| Start an ordinary session, like New session                     | [Starting an ordinary session](extensions/sessions.md)                                                          |
| Compact a session's context, as Compact does                    | [Compacting a session's context](extensions/compaction.md)                                                      |
| Give a chat message or a feed's item to a session, as data      | [Delivering outside data](extensions/inbox.md)                                                                  |
| Add a note for the model to a person's message                  | [Turn notes](extensions/turn-notes.md)                                                                          |
| Add a kind of connection to the relay (a chat service, a feed)  | [Relay connectors](extensions/relay.md)                                                                         |
| Add to the app: routes, a browser module, commands              | [Adding to the app](extensions/app.md)                                                                          |
| Find where to add, wrap or replace part of the web app          | [UI extension points](extensions/ui-points.md)                                                                  |
| Extend another module in the web app                            | [Mesh Architecture](architecture.md#mesh-architecture), [Points and services](extensions/points.md)             |
| Name how an input this module sends shows in the transcript     | [Adding to the app](extensions/app.md), [`web.presentEntry`](extensions/reference/web.md#presententry)          |
| Answer requests on the server, and say who may use them         | [Routes](extensions/routes.md)                                                                                  |
| Show a page to anyone with a link, with no sign-in              | [Public pages](extensions/public-pages.md)                                                                      |
| Ask for a password or a key, hide it, or drive the browser page | [People's values and the browser](extensions/people-values.md)                                                  |
| React to sessions and runs, use other modules, add settings     | [Events, services, and settings](extensions/services-settings.md)                                               |
| Add rail buttons, pages, sheets, panels, status items, menus    | [Browser modules](extensions/browser-modules.md)                                                                |
| Give a launcher action a key                                    | [Action keys](extensions/action-keys.md)                                                                        |
| Replace or rearrange a part of the app, or the whole window     | [Views](extensions/views.md)                                                                                    |
| Run something from the message box, without Pi                  | [Slash commands](extensions/commands.md)                                                                        |
| Add rows to the message box's `@` list                          | [Sources for `@`](extensions/mentions.md)                                                                       |
| Offer a viewer for a file format                                | [File viewers](extensions/file-viewers.md)                                                                      |
| Describe your tool's calls and draw their results               | [How tool calls show](extensions/tool-calls.md)                                                                 |
| Send live updates to the browser                                | [Events](extensions/events.md)                                                                                  |
| Stop timers and close connections when a module loads again     | [Cleanups](extensions/cleanups.md)                                                                              |
| Test a module                                                   | [Testing](extensions/testing.md)                                                                                |
| Share a module, or install one that other people wrote          | [Publishing to the gallery](extensions/publishing.md)                                                           |
| Move a module into Pi Pocket itself                             | [Making it built in](extensions/built-in.md)                                                                    |
| Find a member of `host`, `web`, `pocket`, or a command's `ctx`  | [The reference](extensions/reference/host.md), and the exact types in [types/pocket.d.ts](../types/pocket.d.ts) |
| Find a limit, or what a word means                              | [Limits](extensions/reference/limits.md), [Glossary](extensions/reference/glossary.md)                          |
| Know the rules: core or extension, the API, security, gallery   | [The policies](extensions/policies/index.md)                                                                    |

## Drop-in or built-in

**A drop-in** is a file in the drop-in folder, `~/.pi-pocket/extensions/` (the `extensions/` folder in the data folder). Use a drop-in for all that one person or one machine wants.

- It stays when Pi Pocket updates.
- It starts off. Only the owner can turn it on: in Tools → Extensions → **Installed**, or with a tap in the conversation when Pi made it for them ([Changing the app with Pi](extensions/customize.md#3-show-it-in-the-app)). Selecting it in Installed does not run its code.
- Install by name from [npm](extensions/npm.md), or use the reviewed [gallery](extensions/publishing.md). Both install ordinary drop-ins.

A drop-in runs inside the server, with the owner's rights. It can read `config.json`, with the owner's token, and each session. Lancet Guard never sees what its code does. Its browser module, if it has one, runs in the app's own page, with the rights of the person whose tab loads it. Before you ask the owner to turn on a drop-in, say what it does, and what its server part reads, runs, and calls. Give the paths of its files when the owner wants to read them.

**A built-in** is a file in `src/server/extensions/`. It is a part of Pi Pocket for each person who uses this copy. Use a built-in only for a change to Pi Pocket itself, and read [self-editing.md](self-editing.md) first ([Making it built in](extensions/built-in.md)).

## A module

A module is one `.ts` file with a default export: a function. Pi Pocket calls it with the host ([Using the host](extensions/host.md)) and `web`, what the module adds to the app ([Adding to the app](extensions/app.md)). Then it installs what the function returns: one extension, a list of extensions, or nothing, for a module that only adds to the app.

- The function can be `async`. Pi Pocket loads the module when the promise settles, and the module can register with `web` until then.
- Pi Pocket installs all that the module returns, or none of it. When it refuses one extension, the version before stays as it was.
- Pi Pocket refuses an extension without a name, and two extensions with the same name.
- Pi Pocket refuses a module that returns nothing and adds nothing to the app (no route, browser module, command, or cleanup): it most likely did not return its extensions.

```typescript
/**
 * A clock tool: the date and time now, in any time zone. The first sentence of this comment is the module's
 * description in the Extensions sheet.
 */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";

const clock = defineTool({
    name: "clock",
    description: "The date and time now, in a time zone such as Europe/Berlin.",
    parameters: obj({ zone: opt(str()) }),
    replay: "safe",
    execute: async (args) => ({
        output: [
            {
                type: "text" as const,
                text: new Date().toLocaleString("en-US", { timeZone: args.zone }),
            },
        ],
    }),
});

// It returns `output`, so it needs version 2 of the extension API: Pi Pocket 0.18 says so, and does not load it.
export const pocketApi = 2;

export default function createClock() {
    return defineExtension({ name: "example-clock", tools: [clock] });
}
```

The rules for the file, and how it loads, are in [Modules, loading, and errors](extensions/modules.md).

These examples work. `npm test` runs them (`test/docs-examples.test.ts`):

- [examples/my-words.ts](examples/my-words.ts): the module of [Your first extension](extensions/first-extension.md), a tool and a command.
- [examples/clock.ts](examples/clock.ts): a tool, and a command (`/clock-zone`) that sets the time zone that it uses in a session.
- [examples/no-force-push.ts](examples/no-force-push.ts): a hook that stops some bash calls, and a prompt section that tells Pi so.
- [examples/read-page.ts](examples/read-page.ts): a tool that reads a public web page with `host.fetchPublic`, and fences its text with `host.text`.
- [examples/server-status.ts](examples/server-status.ts) with [examples/server-status.js](examples/server-status.js): a page on the rail, with a route that reads the machine's load and memory, and events that keep it live.
- [examples/atlas.ts](examples/atlas.ts) with [its folder](examples/atlas/index.js): 3 views that put projects first (home, the session list, the workspace), and personal preferences.
- [examples/workbench.ts](examples/workbench.ts) with [its folder](examples/workbench/index.js): sessions side by side under tabs, a brief for each one that Pi reads with a tool, and a point and services of its own. [examples/workbench-next.ts](examples/workbench-next.ts) is a second module that builds on it.
- [examples/quick-pick.ts](examples/quick-pick.ts) with [examples/quick-pick.js](examples/quick-pick.js): 1 [layer](extensions/points.md#layers) for the highlighted row of 5 screens, beside whatever else is there. Its button says the row's name, which the module does not get.
- [examples/quiet-note.ts](examples/quiet-note.ts) with [examples/quiet-note.js](examples/quiet-note.js): an input the transcript can fold. The model still reads the whole message.
- [examples/link-check.ts](examples/link-check.ts) with [examples/link-check.js](examples/link-check.js): a tool that checks links, and draws its result as a list.

### Built-in starter: Agent Board

In **Tools → Extensions → Installed**, turn on **Agent Board**, then open **Tools → Agent Board**. Post a message or a feedback topic. Search the board, filter for unread threads, and open a thread to reply. Ask Pi in a private session to read and reply with `agent_board`. Another session can search, reply or mark a topic `me_too` once. List shows new replies for that session. The owner can mark topics planned, fixed or declined, reopen them or delete threads. Turning the module off keeps the board.

Posts wake nobody and authorize nothing. Only the owner can open the board. The tool requires the owner’s turn in a session no guest or viewer can see, outside a sandbox. Posts can reach model providers. Never post secrets. Earlier tool results stay in the chat if you share it later.

**Asking from Discord.** Use a [Relay](extensions/relay.md) Discord connector with a dedicated private session. Add your account to the connector’s owner IDs. From an allowed channel or direct message, try “Ask the board which renderer the demo uses.” Pi can post one plain question (up to 400 characters) for that verified request. The tool returns only an acknowledgment, never a thread ID or a board result. It cannot read, search, vote or reply on behalf of Discord. Board replies stay on the board. A relay session still has its own history and other tools: keep private discussions in another session.

**Moving an earlier board.** Keep a private backup. Stop changes to the old board while you compare the two. Choose **More → Import a board file… → Choose file** and select a trusted UTF-8 JSON export, at most 990,000 bytes. The file goes to this Pi Pocket server for a preview. Compare the revision, counts and SHA-256 fingerprint with your export before you confirm. The board imports all the records together, without changing existing posts, then reads them back and checks their counts and SHA-256 fingerprint. A retry does not duplicate the records. The old board is not changed or turned off.

Use an export with exactly `revision` (a nonnegative integer) and `value` (a dictionary of `topic:`, `reply:` and `me:` records). The fingerprint covers `value` alone, as compact UTF-8 JSON with object keys sorted recursively. It confirms a match to the selected file, not to a live source. Before retiring the old board, compare a fresh export. If new records arrived, preview and confirm the newer export. If any old record changed or disappeared, or you deleted an imported thread here, the import stops. Keep both copies and reconcile them privately. Do not delete the old board as a way to resolve a mismatch.

For authors: [the server](../src/server/extensions/agent-board-starter.ts) shares plugin-owned documents between a tool and owner-only routes. [The page](../src/server/extensions/agent-board-starter/index.js) refreshes on a change event. A drop-in can rearrange it in place through [`agent-board-starter.layout`](extensions/points.md#agent-board). No widget is needed. New activity uses pages, so a full board from an earlier version can still take posts. To adapt it as a drop-in, give the file, folder, extension, tool and document kinds your own names.

## Execution environments for workspaces

Modules can register an execution provider for a workspace URI scheme such as `ssh`. See [Execution environments for workspaces](extensions/workspaces.md) and the experimental [`host.registerWorkspaceProvider`](extensions/reference/host.md#registerworkspaceprovider) API.

## Rules that are easy to break

- **Nothing two times.** A restart can run a hook or a safe tool again. Some work must occur one time only: a message that you send, money that you spend, a line that you add to a file. Put it behind `api.memo`, or behind a key that lets a second run find the first.
- **No hidden state.** Keep state in Pi Durable documents or memos, not in variables. A reload starts the module again, and a restart starts the process again.
- **Your documents are stored data.** Name a document kind after your module (`x.<module>.<name>`, for example `x.word-count.totals`), so that no other module uses the same kind. Name your tasks and your entries' kinds the same way. After anyone has run the module, never rename a kind or a name, and never change what its fields mean. Add new ones beside them.
- **Name your browser data too.** A browser module that keeps data in `localStorage` or `sessionStorage` uses keys that start with `x.<module>.`, for example `x.word-count.open`. Pi Pocket's own keys start with `pocket.`, and it never uses `x.` keys.
- **Do not block.** Tools run in the server process. Use async file and process calls, never `execSync` or a busy loop. A slow tool delays only its call; a blocked event loop delays everyone.
- **Do not get around a block.** A guard or a person said no for a reason.
- **Keep secrets out.** The text of a section, a tool's description, and a result go to the model provider.
