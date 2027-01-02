# Live text

Let people type in the same text of a session at the same time, with no Save button. This is an optional helper for your own new drop-in, for the web. Nothing in Pi Pocket uses it, and it changes nothing until you copy it into a module.

It combines the common case: 2 people change separate places of 1 text at the same moment, also on the same line. It stops and asks about everything that it cannot prove. It is not a general collaborative editor.

- `live-text-server.ts` stores the text and checks each change. [WIRE.md](WIRE.md) has its requests and answers.
- `live-text-client.js` binds 1 `<textarea>` to it.
- `examples/` has 2 independent drop-ins: `dispatch`, a note in a panel, and `agenda`, a list of topics in a sheet. Each also has a private field, which stays private.

It needs Pi Pocket 1.0.0 or later, for [open drafts](../../docs/extensions/browser-modules.md#keep-an-open-draft). It has no dependencies to install.

## Put it in a module

Each module has its own copy of both files in its own folder. The examples do not run from here: they expect those copies. To try `dispatch`, in Pi Pocket's folder:

```sh
to="${PI_POCKET_DIR:-$HOME/.pi-pocket}/extensions"
mkdir -p "$to/dispatch"
cp contrib/live-text/live-text-server.ts contrib/live-text/live-text-client.js "$to/dispatch/"
cp contrib/live-text/examples/dispatch/* "$to/dispatch/"
cp contrib/live-text/examples/dispatch.ts "$to/"
```

For `agenda`, use that name in place of `dispatch`. The module is off until the owner [turns it on](../../docs/extensions/modules.md#turning-it-on-and-off). Then open a session and its panel or sheet, choose **Edit live**, create the text, and choose **Edit live** again.

For a module of your own, change these together:

| What                       | Server                              | Browser module                                    |
| -------------------------- | ----------------------------------- | ------------------------------------------------- |
| The name of the field      | `docKind: "x.<module>.<name>"`      | `field`, the same words                           |
| The first part of its path | `routePrefix`                       | `routePrefix`, and the address of the create      |
| The longest text           | `limit`, in UTF-16 units            | `limit` and the field's `maxLength`               |
| Who can use it             | `scope.access` and the `web.client` | The words beside the field that say who shares it |

`docKind` names stored data: use a new one for each field, and never rename it. Do not lower `limit` later: a stored text that is longer cannot be read until you raise it again.

## Who can use it

- `access: "steer"` is the owner, and guests who can steer every session. `access: "owner"` is the owner alone. Use the audience that your module already has.
- Viewers, and people invited to 1 session, get nothing: no read either.
- When people take turns in a session, only the person who has the turn can change the text. Others can read it.
- The server checks this for each request, and again inside the commit. What the page shows is not a permission.
- Each session has 1 text for each field. A fork starts without one. A subagent's own session has none.

## What the page must have

Start from an example. Its component calls the hook and draws what comes back:

```js
const live = useLiveText({
    pocket,
    useDraft, // from the props of a page, sheet or panel with a `draftVersion`
    fieldRef, // of 1 plain textarea
    conversationId,
    actorId: pocket.me().id,
    routePrefix: "note",
    field: "x.dispatch.live-note",
    noteId, // when the page knows it, for example after it created the text
    limit: 4000,
});
```

- **Say who shares it, before anyone turns it on.** Name the field and its audience beside **Edit live**, and say that changes save as people type.
- **Off at each opening.** Bind `live.start` and `live.stop` to buttons. The helper reads and sends nothing before the first press, and it takes only real clicks. Do not call its actions from an effect.
- **Creating is a press of its own.** The phase `missing` says that there is no text yet. The helper never makes one.
- **1 plain textarea.** Give it `ref`, `readOnly=${live.readOnly}` and a `maxLength`, but no `value`, `defaultValue` or children. Nothing else may write to it. Never bind a private draft, a proposal or the message box.
- **A private box beside it keeps its own text.** Give it its own `useDraft` name and ref, apart from the shared field, as the examples do. Then an edit of your module does not clear it. The text is only in the memory of this opening: it ends on close, reload, or a change of person, role or session. Never give it to `useLiveText`, a request, storage or a log.
- **1 place.** Draw the textarea in the same place in each phase. Key its component by session, person, role, field and `noteId`, never by the revision or the text.
- **Show `live.message`** in a `role="status"` element. Show `live.latest` with its 2 actions when it is there.

| `phase`     | It means                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `off`       | Not shared from here. An unsent text can still be in the field                                          |
| `loading`   | It reads the shared text                                                                                |
| `live`      | Typing is shared. `dirty` says that something is not confirmed yet                                      |
| `missing`   | There is no text yet. Create it, then choose **Edit live** again                                        |
| `conflict`  | Sharing is paused. The field has the person's version, and `latest` the shared one, `{ rev, text }`     |
| `resolving` | It sends the reviewed text                                                                              |
| `denied`    | Access stopped, or this opening is for another person, session or text. It cannot go on in this opening |

## What it combines, and what stops it

**Typing that it shares:** letters, line breaks, paste, cut, a selection that someone types over, Backspace and Delete, and words from an input method once they are complete.

**Changes that it does not follow:** undo and redo, deleting a whole word or line with a shortcut, drag and drop, autocorrect and other replacements by the browser, and text that a script puts in. The change stays in the field, sharing pauses, and the person reviews it.

**2 changes at the same time** combine only when all of this is true:

- Exactly 1 other change came first.
- The 2 places do not overlap and do not touch. An insertion at the edge of a changed word touches it.
- The helper knows both places exactly.

Everything else becomes a conflict. Nothing is merged by guessing, and no version is dropped in silence.

## Conflicts

A conflict is settled in the browser of the person who has it. Others keep working and do not see it.

- The field keeps that person's text. More typing there stays local.
- `resolve` replaces the **whole** shared text with the field's text, only at the revision that `latest` shows. So first copy into the field what must stay from the shared one. If someone changes it in the meantime, the server refuses, and the person reviews again. When both versions are the same, there is nothing to send: use `useLatest`.
- `useLatest` drops the person's own text and takes the shared one.
- "An earlier submission may have committed" means that an answer got lost. Compare with the shared text before you replace it.

**The caret.** The helper moves the caret and the selection past a change from someone else. When it missed a change, or an answer got lost, it can have the right text but not know the right place. Then `needsPosition` is true and the field is read-only. A click or an arrow key in the text puts the caret, and typing goes on. It never types at a guessed place.

## How it stays up to date

It asks. While the field shows and is live, it reads 3 s after the last read, after each change, and when the browser comes back online or to the front. A hidden field asks nothing. So another person's words can take a few seconds.

Leave `scope.ping` out. This client does not listen for it, and the event goes to everyone who has the module, for every session, so it tells them that someone is typing somewhere.

## What is stored

For each session, in Pi Pocket's own database: the text, its id, its revision, and 1 receipt for the last change. The receipt has the place and length of that change, the **id of the person** who made it, the id of the request and its revision, and a **SHA-256 hash** of the change.

- Each change overwrites the receipt, whoever makes it. It is there so that a retry of the last change is not applied twice. It is not a history, and it cannot tell what happened to an older request.
- Pages get the place and the length. They do not get the person's id or the hash.
- The hash covers the inserted text. Who can read the database can guess a short one.
- Only the newest revision is kept, but this does not erase: free pages of the database, its log and backups can still have removed text.
- Turning the module off, or deleting its files, does not delete the text.

Do not use it where you may not keep these. Tell people what the field is for, and do not use it for secrets.

## Limits

| What                    | Limit                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| Length                  | Your `limit`. Each change stores the whole text again, and each read sends it: keep it to some thousand units |
| 1 request               | 1,000,000 bytes, by the app                                                                                   |
| Sending                 | After 300 ms without typing, or after 1 s of typing. 1 change at a time                                       |
| Waiting                 | 1 more connected change. A second separate one, while a change is on its way, becomes a conflict              |
| A change with no answer | 3 attempts, 10 s each, then a conflict                                                                        |
| A read that fails       | Again after 1.5 s, then longer each time, up to 30 s                                                          |
| Text                    | Well-formed UTF-16 with `\n` line ends                                                                        |

**What ends with the opening.** An edit of your module, or its Undo, can keep the unsent text of an opening. Sharing is then off. The page reads the shared text once, to compare, and the person reviews before anything is sent. Nothing else keeps it:

- Closing the page, sheet or panel, reloading, or changing the person, role or session drops unsent text. There is no copy in the browser and no way back to it.
- When someone loses access, the app can take the module away at once, with the text in the field. Do not promise that it can be copied.
- **Stop live**, closing and lost access do not take back a change that was already sent. It can still be stored.
- When the owner undoes the module's code, the shared text stays as it is.

## Tests

In the repository, `test/live-text-server.test.ts` runs the server half with 2 modules on the real routes and storage. `test/live-text-client.test.ts` runs the browser half with made events and answers. Try your own module in the browsers and with the input methods that your people use.
