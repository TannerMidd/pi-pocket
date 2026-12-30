# Bookmark a document, a version or a tab

[Folio](examples/folio/) is an owner-only web reader for numbered HTML artifacts in the current session. A second drop-in, **Folio shortcuts**, opens a particular version and can replace just the reader's tabs. Neither changes the server's routes, grants access, shares an artifact or controls browser history.

## Try it

Reserve `folio-7` and `folio-8` for documents with **public, non-sensitive keys** in the sessions where you use this recipe. These are the only two designated keys; a similar name does not opt another document in. Do not use this example unchanged if those keys identify private items. In a test session with Artifacts on, ask Pi to make an HTML bus timetable with id `folio-7`, then to revise that same artifact. Its title and contents are not part of the key.

Stage two ordinary drop-ins. From [examples/folio](examples/folio/), copy the two `.ts` entry files and the two folders as named. Copy `public.d.ts` into both folders. From [app-parts](./), add the files shown below. Do not link folders or import code from another drop-in.

```text
folio.ts
folio/       index.js  address.js  style.css  public.d.ts  app-parts.js  app-parts.d.ts  peer.d.ts
folio-jump.ts
folio-jump/  index.js  public.d.ts  peer.js  peer.d.ts  app-parts.d.ts
```

1. Enable **Folio**. In that session, open **Folio documents** from the launcher. Open the timetable, **Version 2**, then **Preview** or **Facts**. Save the browser address at any step. Back, Forward and reload use Pocket's own history. Facts shows the byte change from the previous version.
2. Enable **Folio shortcuts** independently. Choose its **One-button switch** for **Folio: Version tabs** in this browser (or accept that change from Pi). Open **Folio shortcuts**, enter `2`, press **Read document 7**, then **Check size**. The companion works without the tab replacement too. It calls the reader, not its page or URL.
3. Turn off the companion: the reader keeps its destination and returns to two buttons. Turn off the reader: Pocket returns to the session. Shortcuts offers the regular Artifacts list if available. Turn the reader on and reopen the saved address. The address is not a sign-in or a share link.

## Compose the state, not the URL

A tempting shortcut is to join `doc`, `version` and `sections("preview", "facts").format(tab)`, dropping empty parts. That makes `7.2` both the version and its Preview tab. Put Facts first and the same string now selects Facts. This is a flaw in that **example encoding**, not in `sections` for a single section or in a previously shipped link.

[The codec](examples/folio/folio/address.js) uses two ordinary `PageCodec`s. Each has `null` as its start. The parent parses only its own field, handing the rest to the child. An invalid child invalidates the entire piece. A new child order or a different presentation needs no change in the parent. Neither the caller nor the replacement needs this code.

| Decoded piece       | Destination                         |
| ------------------- | ----------------------------------- |
| empty               | Documents                           |
| `d=7`               | Timetable versions                  |
| `d=7&v=2`           | Version 2 summary, no selected tab  |
| `d=7&v=2&t=preview` | Version 2 in the host preview frame |
| `d=7&v=2&t=facts`   | Version 2 size and change           |

`definePage` registers one addressed page. The reader uses `route.href` for links and `route.go` for explicit choices. Pocket encodes the entire piece once on the current base. Never read, split or set a fragment yourself. No write or peer call results from parsing an address.

- Only positive safe decimal integers without leading zeroes, exact field order and the two named tabs are valid. There is no default tab. Unknown, duplicate, missing or reordered fields, positional `7.2`, delimiters in values, escapes, paths, controls and pieces longer than 256 UTF-16 code units fail. A rejected piece reaching `definePage` shows Documents. A malformed host address may never reach the page.
- The reader checks `core:artifacts.get(pocket.conversationId())` and subscribes to changes. Only a listed HTML artifact at an exact designated key and existing version can mount `artifacts.Frame`. An unavailable target has a link back to Documents. The app owns the sandbox, sign-in, session visibility, safe mode and module eligibility.
- [The public declaration](examples/folio/public.d.ts) names a v1 browser service, not a new host capability. The caller captures the open session when the person chooses. `open({ session, document })` checks a local precondition, **not** a grant or instruction to switch. The reader rejects malformed objects, extra fields, getters, stale sessions and missing targets before requesting its own page. The session is never encoded in the piece. `true` means the request was made, not that it rendered. The caller uses `peer` and does not retry an old choice through a new provider. Both examples dispatch their buttons only for a trusted click, including keyboard activation. That check in the UI is not authentication of other modules.
- A chosen `folio.tabs-v1` view gets only the selected tab in its model. Its `select(tab)` action is bound to the mounted session, document, version and tab. It gets no piece, reader links or artifact frame. These are public API conventions between trusted browser modules, not a sandbox for a malicious script. Retain the literals and semantics for compatible edits. Change the service version or point name for incompatible changes.

## Reproduce in a checkout

Run `node --test --test-concurrency=1 test/app-routes*.test.ts`. The browser test requires Chromium. It publishes real fixture versions with a scripted model, bookmarks all levels, edits the reader while Facts is open, and follows a new previous-version link. It reuses the original bookmarks, selects the independent module through the owner's approval and tries an old choice after switching to a session with the same key. It also exercises removal, restoration, invalid links, non-HTML and unlisted artifacts, safe mode and a single-session guest. No fixture or test needs a live profile.
