# Live text: wire contract, protocol 1

What `live-text-server.ts` takes and answers. `live-text-client.js` already does all of this for a page: read on only to check it, or to write another client. [README.md](README.md) has the use, the audience and the limits.

## Register it (server)

Copy `live-text-server.ts` into the module's own folder. Call it once for each shared field, while the module loads.

```ts
import { registerLiveText } from "./dispatch/live-text-server.ts";

web.client("dispatch", { access: "steer" }); // the module does this itself
registerLiveText(web, {
    docKind: "x.dispatch.live-note", // x.<module>.<name>, a new kind for this field alone. It is `field` on the wire
    routePrefix: "note", // a-z, 0-9 and -
    limit: 4000, // UTF-16 units, 1 or more. Your choice. Do not lower it later
    scope: { access: "steer" },
});
```

- `scope.access`: `"steer"` or `"owner"`. Use the audience that the module already has. There is no default.
- `scope.ping`: optional, off without it. `true` sends `web.send("changed", {})` after each change. The host sends it to **every** person whom the module's `web.client` lets in, for all sessions. So use it only when `web.client` has the same `access` as `scope`, or `"owner"`. The helper cannot check this. Leave it out with `live-text-client.js`, which reads at an interval and does not listen.
- `limit`: the helper sets no maximum of its own. The host takes a request of 1,000,000 bytes at most, and answers a larger one with `413`. Each change stores the whole text again, and each read sends it.
- It returns nothing. It stores 1 document for each conversation, for this kind, only after `create`.

## Guards: on every read and change

| Name     | Value                                                    |
| -------- | -------------------------------------------------------- |
| `v`      | `1`                                                      |
| `source` | the conversation id, the same as in the address          |
| `field`  | the `docKind`                                            |
| `actor`  | the id of the person that the page believes is signed in |
| `mount`  | a UUID that the page makes for each mount                |

- The server compares `actor` with `request.user.id`. It never uses `actor` as authority.
- `mount` comes back in each `200`. Drop an answer whose `mount` is not the current one. The server does not store it.
- All UUIDs are lowercase, 8-4-4-4-12. `crypto.randomUUID` is missing on plain `http` addresses other than loopback: use `crypto.getRandomValues` there.
- Send exactly the names on this page. One name too many or too few is a `409`.

Addresses below are for `pocket.api`, so they start after `/api/x/<module>/`.

## Read

`GET <routePrefix>/<source>?v=1&source=<source>&field=<docKind>&actor=<id>&mount=<uuid>[&noteId=<uuid>]`

Send `noteId` when the page knows it, also after a remount. Leave it out when it does not.

```ts
200 {
    mount: string,
    noteId: string | null, // null: not created yet. Then rev is 0, text is "" and last is null
    rev: number,
    text: string,
    last: { fromRev: number, toRev: number, start: number, end: number, insertLen: number } | null
}
```

`last` is the change that made `rev`: `toRev === rev` and `fromRev === rev - 1`. `[start, end)` counts in the text of `fromRev`. It does not say who made the change. A read needs no turn.

## Create

`POST <routePrefix>/create/<source>` with the guards `v`, `source` (a number), `field` and `actor`, and no `mount`. `200 { noteId }`. A second create gives the same `noteId` and changes nothing. The module calls it from an explicit press. `live-text-client.js` does not. Then read.

## Change

`POST <routePrefix>/<source>`

```ts
{
    v: 1, source: number, field: string, actor: string, mount: string, // the guards; source is a number here
    noteId: string,
    baseRev: number,         // the revision that start and end count in
    opId: string,            // new for each change, the same for each retry of it
    start: number, end: number, // [start, end) in UTF-16 units
    insert: string,          // LF only, well-formed
    mode: "edit" | "resolve"
}
```

```ts
type Span = { start: number, end: number, insertLen: number };

200 { mount, rev, result: "direct", applied: Span }
200 { mount, rev, result: "disjoint", intervening: Span, applied: Span, text: string }
200 { mount, rev, result: "repeat", applied: Span, directRepeat: boolean, text: string }
```

- `direct`: `baseRev` was the latest revision.
- `disjoint`: `mode` is `"edit"`, exactly 1 other change came first, and the 2 do not overlap or touch: `end < intervening.start` or `start > intervening.end`. `intervening` counts in the text of `baseRev`. `text` is the text of `rev`.
- `repeat`: this change is already the latest one. Nothing was written now. `text` is the text of `rev`. `directRepeat: false` means that another change came before it: its span is no longer known.
- `applied` counts in the text of `rev - 1`. For `disjoint` it can differ from what was sent.
- The server matches a repeat first: the same person, `opId`, `baseRev`, `start`, `end`, `insert` and `mode`. The same `opId` with a difference is a `409`.
- `resolve` needs `baseRev` to be the latest revision. It is never moved.
- A change may replace the whole text, but only on the latest revision.
- A change that changes nothing (`insert` equals what it replaces) is a `409`. Do not send it. This includes a `resolve` whose text is the latest text already.

## Refusals

The body is `{ error: string }`, with fixed words. It never has text of the note. Decide on the status only. `pocket.api` rejects.

| Status                            | Meaning                                                                                                                                    | The page                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `409` on a change                 | **This attempt** did not commit: stale, overlap, touch, wrong note, person or field, not valid, too long, or the turn went to someone else | Stop. Read once. Show the conflict. Do not send this change again                         |
| `409` on a read                   | The page is for another person, note, field or protocol, or what is stored is not valid                                                    | Stop. Do not repeat the read                                                              |
| `413`                             | The request is larger than the host takes. It did not commit                                                                               | As a `409` on a change                                                                    |
| `400`, `401`, `403`, `404`, `405` | No access now, no such session, or the module is off                                                                                       | Stop. Do not retry                                                                        |
| `5xx`, no answer, abort           | Not known: it can have committed                                                                                                           | Retry the same body, a few times. The answer is then `repeat`, a normal `200`, or a `409` |

- A `409` says nothing about an **earlier** attempt of the same change with no answer. That one can have committed, with another change after it. Say that the result is not certain, and compare with the fresh read.
- An abort is not an undo.
- One receipt is kept: the last change of all people. An older retry gets a `409`.

## Event

Only with `ping: true`. `live-text-client.js` does not use it.

`pocket.on("changed", run)`, with `{}` as data. It only says: read again. It is for the whole module, so it can be about another session or field. It can get lost. Read again on a reconnect, and at a slow interval while the field shows. The person who made the change gets it too.

## What is stored

`{ noteId, rev, text, last }` for each conversation, and `last` has the receipt `{ actorId, opId, submittedBaseRev, reqHash }`. So 1 person id and 1 hash of the last change stay stored. No old text is in `last`. `history: "latest"`, `fork: "initial"` (a fork starts with no note), and a complete base at each change. This is a bound on logical revisions. It is not a promise about pages on disk or backups.
