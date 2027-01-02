# Keep old readers working when a service changes

A browser module offers one service with `pocket.provide`. When a method changes its meaning, `peer` stops an old reader before it does the wrong thing ([README](README.md#when-another-module-can-change-under-an-open-page)). That is safe, but the reader loses the action. If the new version can still do what the old one promised, its author can keep both on the same service. No reader has to change.

This is an agreement between authors. Pocket does not read it, check it, or convert anything.

## The provider

```js
const v2 = Object.freeze({ api: 2, read, pin }); // pin(key)
const v1 = { api: 1, read: readV1, pin: pinV1 }; // pin(id), over v2

pocket.provide(Object.freeze({ ...v1, v2 }));
```

- **A version keeps its place.** Version 1 is the service itself, where its readers look. Version 2 is at `v2`, a later one at `v3`.
- **Make fresh frozen objects in each setup**, the nested ones too. A call kept from an earlier setup is then refused.
- **Write each old method by hand.** A session id and a key are both numbers: `pin: v2.pin` passes the type check and pins another session.
- **Keep the whole old promise.** `read` still lists every row it did, not only those that suit version 2. If you cannot keep it, leave version 1 out.
- **Find the target at the call.** Look up the one row with that id, and act in the same turn. With no row, or two, do nothing and say so with `pocket.notify`: an old reader has no words for a new failure, and does not know your error classes.
- **To end version 1**, remove its members and leave `v2` where it is. Its readers then see that it is not there, and version 2 goes on.

## A reader of version 2

```js
/** @type {typeof peer<Shelf>} */
const lookup = peer;
const place = { use: () => /** @type {any} */ (pocket.use("shelf"))?.v2 };

// While drawing:
const shelf = lookup(place, "shelf", 2, { read: true, pin: true });
```

Here `Shelf` is `{ module: "shelf"; api: 2; methods: … }`, as in the README. `any` ends at `peer`, which checks the object. Subscribe with `pocket.onService("shelf", refresh)`, and catch `PeerUnavailableError`, as for version 1.

`peer` compares the service, not its data. Rows can move while Shelf stays the same object. A key is only a place, so keep the session's id with it. Just before the call, check that the id and the key are still one row, and the only one with either. If not, ask the person to choose again.

## Try it

Set up Reading notes and Shelf as in the [README](README.md#try-reading-notes-and-shelf). Add [Numbered notes](examples/numbers/index.js) as `numbers/index.js`, with `peer.js` and `peer.d.ts` beside it, and a `numbers.ts` like `reading.ts`. It says **Needs Shelf v2**. Now save [the numbered Shelf](examples/numbered-shelf.js) over `shelf.js`. Reading notes, not edited, and Numbered notes both pin the session you choose. A choice that was open during the save is refused once.

## What this does not do

- It does not tell an author that a mapping is missing or wrong. The types find a missing method, not a wrong meaning.
- It does not help a reader of version 2 with a Shelf that has only version 1.
- It does not cancel work that has started, or change who can do what.
