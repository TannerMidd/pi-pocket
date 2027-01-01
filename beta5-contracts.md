# Beta 5 contracts (Day 0, Track 0)

Track 0 lands every shared seam of beta 5 ("elegant simplicity") once. After Day 0, each track edits only the files
that it owns (the table at the end). The seam files and the 3 contracts below are frozen. A change to them goes through
the lead as a seam change.

Design: `pocket-malleable/beta5-simplicity.md`, revision 4 (Neon, Astra and Opus: sound). Naming: the typed shared object layer is **Knots** ("knot",
"knot type"). `things.ts`, `ThingsDoc` and `thg_` ids stay as they are.

**Beta 4 stays exact.** With no beta 5 code, the app behaves as 1.0.0-beta.4. Each new member is a stub that refuses
with `feature_unavailable`. No stored document kind changes. No new document kind is written on Day 0.

## `feature_unavailable`

```ts
// src/server/errors.ts
const FEATURE_UNAVAILABLE = "feature_unavailable";
class FeatureUnavailable extends HttpError {
    // status 501, message "feature_unavailable: <feature>: <reason>."
    readonly code: "feature_unavailable";
    readonly feature: string; // such as "web.data.table" or "/api/data"
}
```

- An API answer with this error has the body `{ error, code: "feature_unavailable", feature }` (`src/server/http.ts`).
- A module that calls a member that throws it while the module loads does not load. Its error starts with
  `feature_unavailable:`. There is no silent fallback to another tier or path (design §2.6).
- In the browser, the same error has `code` and `feature` (`web/extension-ui.js`, `featureUnavailable`).

## Contract 1: authorization

Source: design §2.1 "Agent and browser reads", §2.2 (visibility, inspector), §3. Types: `src/server/api/data.ts`.

**Reads by agents and browsers.** No access by default. The manifest declares what each side can read:
`agent.reads.<table>` and `browser.reads.<table>` (`DataReads`). A bare list of fields is `{ fields }`.

| The table has                                                                | Rule (`dataReadRule`) | Who can read                                                                                                                                                                                            |
| ---------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No row grants and no `knot` rule (store, or records without `share: "rows"`) | `owner-alone`         | An agent: only when the audience is the owner alone (the owner asked, and nobody else sees the session). A browser: only the owner's own tabs. In a shared session: refused, also for a declared table. |
| `share: "rows"`, or a `knot` rule in the read                                | `per-row`             | The caller's lowest role must give each row: its grant, or `knot.capability` on the knot in `knot.field`.                                                                                               |

- **Fields.** Only the declared fields come back. An undeclared field never comes back.
- **Tools.** `agent.reads.<table>.tools` names the agent entry's tools that may read the table. A read from another
  tool is refused.
- **When the host checks** (`DATA_READ_CHECKS`): `before-read`, and again `before-answer` (before the result or the
  error goes back). Each check covers: the tool call still runs in that session, the requester may still steer, the
  audience's lowest role, and each row's rule. An error never names a row that the caller cannot read.
- **No `ctx.data` in sections and hooks.** They have no tool call as their caller. They use `ctx.serverCall`.
- **Custom rules** (Wickshade's owner-only rule, Data Lab's SQL admission) stay in the module's routes and
  `agentRpc`. Writes from an agent go through `ctx.serverCall` or a knot action.

**Writes.** `web.data.transaction(caller, writes)` needs a live route request or a running tool call
(`DataCaller`). The host checks access with it before any write, as a direct save does. `web.data.job` has no caller:
it can write only tables with no row grants and no `ref`. For knots, a job can make **summary-only** updates
(`tx.knot(type).summary(id, fields)`, the `knot.upsertSummary` intent) of a knot of a type of this module. The host
checks, at the call and again before a replay, that the knot exists, is of such a type, and that the summary fits the
type. A summary gives no access, so it needs no person's authority. A job never changes grants, places, owners, links
or a knot's life (create, archive, delete).

**Knots.** A knot query takes the union of these index paths:

- `ownerId` = the caller;
- rows of `@pocket:knot-subjects` for the caller and for the caller's groups;
- `placeId` in the places where the caller has a role, and in the places below them (a place passes its roles down);
- for a query `through` a place with `includeAncestors`, `placeId` in the **ancestors** of that place, at most
  `participant` (`knot-mesh.ts`:427-432);
- `conversationId` in the sessions that the caller sees, for knots in no place. A person limited to some sessions gets
  only this path.

The `participate` overlay comes from `pocket.knot-roles`. The host checks `knotRole` again for each row before it
returns it. An index narrows the work; it never grants access. The lowest-role audience rule holds for `ctx.data`, for transactions from tools, and for the knot
inspector. The inspector shows:

- the envelope, the summary and the links, to each caller who can read the knot;
- roles and grant details, only to callers with the manage role;
- an action only when it has `inspector: true` (`KnotActionSpec`, and `knots.<type>.actions.<name>` in the manifest);
- a host confirmation with the text of `danger` before such an action runs;
- a form with scalar widgets only (text, number, true or false, a choice from an `enum`).

## Contract 2: recovery

Source: design §2.1 "Transactions". Types: `DataOutcome`, `DataResult` in `src/server/api/data.ts`.

**Which writes are journaled.** Recovery replays `_pocket_intents` with no request and no module code. So:

| The transaction writes                                                             | Path                                                                                                            |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Only records tables, and 1 or more of them has row grants or a `ref` (either side) | 1 Durable transaction with the request's checks, as `saveRecords`. No intent. Nothing to replay.                |
| A grant or `ref` table and a store table                                           | Refused (400) before any write.                                                                                 |
| Store tables, plain records tables (no grants, no `ref`), knot summaries           | Store rows and host intents (`record.applyChanges`, `knot.upsertSummary`) in 1 store transaction, as in beta 4. |

**The order of a journaled write** (`DATA_WRITE_ORDER`, as beta 4 `owned-store-intents.ts`:6-16). It never changes:

1. `store`: 1 store transaction writes the module's rows and the intent row (`_pocket_intents`).
2. `durable`: 1 Durable commit applies the intent, once by its op, and records it in
   `pocket.store-op-ledger.<module>`.
3. `checkpoint`: the host waits for a Durable checkpoint that started after that commit, so the commit is on disk.
4. `settle`: only then, 1 store transaction removes the intent row and records the op in `_pocket_applied_ops`.

The host never removes a store intent before step 3. After a crash, each intent left is decided by the 4-case rule at
the next open, before anything else reaches the store. The intents are only `DATA_INTENTS`: `record.applyChanges` and
`knot.upsertSummary`.

**Outcomes** (`DataOutcome`):

- `applied`: every write is in, the host intents too.
- `waiting`: the store rows are in. Step 2 failed for a reason that can pass: the intent waits and holds the later ops
  of that store, so Durable takes them in order. Recovery finishes them.
- `set-aside`: step 2 was refused for good. The host sets the intent aside (`_pocket_quarantined_intents`). The store
  rows stay. The promise rejects with `set-aside` and the key. The owner sees it in the app's Data tab with **Retry**
  (the same key and the same 4-case rule, so it never applies twice) and **Discard**.

**Retry identity.** `job(key, …)` takes an optional idempotency key, unique in the module. With no key, the host
makes a UUID. The host records each key once. A second call with a used key never applies again: it answers with the
first outcome.

**Recovery.** After a crash, the host finishes or sets aside each pending intent with no module code, as in beta 4.
Nothing applies twice.

**Load.** `web.data.table(name)` is called while the module loads. Its calls reject at once until the version is live:
"the table opens when the module is live". `web.data.onReady(fn)` runs `fn` after the version is live; the loader never
waits for it. A browser setup that awaits a `pocket.data` read is refused.

## Contract 3: knot migration

Source: design §2.2 (owner's decision 2: by backup only, no dual writes). Names: `KNOT_STORE` in
`src/server/api/data.ts`.

**Tables** (host, app scope, records tier, `large`):

| Table                   | Indexes                                                     | Authority                   |
| ----------------------- | ----------------------------------------------------------- | --------------------------- |
| `@pocket:knots`         | `type`, `placeId`, `ownerId`, `conversationId`, `updatedAt` | Envelopes, after the switch |
| `@pocket:knot-subjects` | (`kind`, `subject`), `knot`                                 | Grants, after the switch    |
| `@pocket:knot-links`    | `from`, `to`, `rel`                                         | Links, after the switch     |

A records field is a scalar, and a string field holds at most 4,096 bytes (`SIZE`, `record-fields.ts`:4). So the 2
grant maps (`grants`, `groupGrants`) leave the envelope row. A row of `@pocket:knot-subjects` (`KnotSubjectRow`):
`knot`, `kind` (`person` or `group`), `subject`, `role`. It is the only authority for grants after the switch. The host
writes it in the same Durable transaction as the envelope (1 `saveRecords` batch over both tables).

The envelope row keeps the scalar fields of `KnotRow` (`docs.ts`:1528-1545) as fields. `summary` (at most 8 fields)
and `storageRef` are JSON strings. Each of them, and `name` and `description`, holds at most 4,096 bytes
(`KNOT_STORE.maxFieldBytes`). A write over a limit is refused with the limit's name.

**Limits** (`KNOT_STORE`): each of the 3 tables holds at most 100,000 rows (`maxRows`) and 32 MiB (`maxBytes`). A2
measures the row size and can set the knot count lower. For each knot: 256 links (`maxLinks`, as beta 4) and 256
grant rows (`maxGrants`, new). A save holds at most 10,000 changes.

**Steps.**

1. **Backup marker.** `pi-pocket backup --verify`, with the server stopped, copies the data folder, opens the copy
   read-only and checks it. It writes `KNOT_STORE.backupMarker` (`backup-verified.json`, `BackupMarker`) into the live
   data folder: the knot, link and grant counts, and a SHA-256 of each Durable document. The desktop updater runs the
   same step. With no verified marker, knots stay **read-only** on the old catalog, and a notice asks for the backup.
2. **Limits.** Check the envelopes, the grant rows and the links against the limits above. **If the beta 4 catalog
   does not fit** (for example a knot with more than 256 grants, or a summary over 4,096 bytes), the move does not
   start. `pocket.knot-catalog` stays the readable and writable authority, with the beta 4 code path and limits, and
   knots work as in beta 4. The owner sees 1 notice and a line in Tools → Extensions → Knots: "Knots stay in the beta 4
   catalog: 3 knots do not fit the new limits." It lists each knot (name, type, what is over, by how much:
   `KnotMoveHeld`) with **Open**. After the owner fixes them, **Try again** (or the next start) runs the check again.
   Nobody else sees the notice.
3. **Copy in pages** of at most `KNOT_STORE.pageChanges` (10,000) changes. Until step 4, the old catalog is the only
   authority, and the new tables are ignored. A crash before step 4 drops the new tables; the next start copies again.
4. **Switch.** 1 Durable transaction writes the marker document `pocket.knot-store` (new, additive;
   `KnotStoreMarker`: `version: 2` and the counts). From this commit, `@pocket:knots`, `@pocket:knot-subjects` and
   `@pocket:knot-links` are the only authority for envelopes, grants and links.
5. **Old catalog.** `pocket.knot-catalog` keeps its shape and its last content. Beta 5 never writes it again.

| Item                | Authority before the switch | After the switch        |
| ------------------- | --------------------------- | ----------------------- |
| Envelopes           | `pocket.knot-catalog`       | `@pocket:knots`         |
| Grants              | `pocket.knot-catalog`       | `@pocket:knot-subjects` |
| Links               | `pocket.knot-catalog`       | `@pocket:knot-links`    |
| `participate` roles | `pocket.knot-roles`         | `pocket.knot-roles`     |
| Cleanup jobs        | `pocket.knot-retire`        | `pocket.knot-retire`    |

**Names that never change** (design §6): `@pocket:knots`, `@pocket:knot-subjects`, `@pocket:knot-links`, the
`pocket.knot-store` marker and the backup marker are new and additive. `pocket.knot-catalog`, `pocket.knot-roles`,
`pocket.knot-retire`, `knt_` and `kln_` keep their shape.

`knt_` and `kln_` ids stay. Widgets stay `pocket.html-widget` knots over `ThingsDoc`. The release notes and the notice
warn: do not start beta 4 on migrated data. To go back, restore the backup.

## Seams every track can rely on

### `web` (`extension-web.ts`, `host.ts` `ExtensionWeb`, `types/pocket.d.ts` `Web`)

```ts
readonly data: WebData;             // every web; webData(seam, webs.data) in data-web.ts (A1)
native<T = unknown>(addonName: string): T; // every web; webs.native(web, name), else feature_unavailable
```

- `WebData` (`api/data.ts`): `table(name)`, `transaction(caller, writes)`, `job(key, writes)`, `onReady(ready)`.
  Day 0: `table` and `onReady` throw `feature_unavailable`; `transaction` and `job` reject with it.
- `web.native` is an alias of `host.loadNativeAddon(web, name)`. The app sets `webs.native` from the host. With no
  machine builds, it throws `feature_unavailable`.
- `data` and `native` are in every `web`, API 2 too (see open point 1).

### `ExtensionWebs`

```ts
webs.data: DataService | undefined;     // set by the app (createDataService in data-web.ts); none on Day 0
webs.native: ((web, addonName) => unknown) | undefined; // set by the app from host.loadNativeAddon
```

### Agent entry tools (`reload.ts`, `module-manifest.ts`; design §2.5, Neon final b1)

The agent entry's tools are the module's own tools. Their names come from the manifest (`agent.tools`), not from the
agent entry: the staged trial builds and runs the browser client before the agent entry loads.

```ts
// src/server/module-manifest.ts (B1 owns it after Day 0)
readManifest(source: ManifestSource): ModuleManifest | undefined; // Day 0: always undefined (the beta 4 path)
manifestAgentTools(source: ManifestSource): string[]; // `<module>__<name>` for each name of `agent.tools`
```

- `ExtensionLoader` (`reload.ts`) adds `manifestAgentTools(...)` to the version's tools in 3 places: the tools that
  `#client` gets for the staged trial (`staged.ready`), the tools that a group member holds, and the tools of
  `webs.commit` when the version goes live (at start, and after each load). It runs no agent entry code for this. A
  staged change reads the manifest from its staged files.
- When the agent entry loads (Track D), the host compares. A tool that the entry serves but the manifest does not list
  is not offered, and the entry version fails its load check. A listed name that the entry does not serve stays in the
  list: a call to it answers `feature_unavailable`, and the owner hears it once.
- A module with no manifest cannot list its agent entry's tools. It keeps the beta 4 behavior: those tools are not its
  own in the browser, and their tool cards use the tool card point.

### App (`app.ts`)

```ts
app.data: DataService | undefined; // createDataService(app), before the host; close() after the modules' cleanups
```

`DataService` (`data-web.ts`) has `close()` on Day 0. Track A1 adds what its engine needs, in its own file.

### Routes (`http/api.ts`)

| Path          | Handler (stub file)                                        | Day 0                                                                 |
| ------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `/api/data/*` | `dataRoutes(route, parts, app.data)` `http/data-routes.ts` | 403 for a person who is not the owner, else 501 `feature_unavailable` |

### Browser (`web/extension-ui.js`, `types/pocket.d.ts` `Pocket`)

```ts
readonly data: PocketData; // get(table, key), query(table, query), watch(table, query, listener)
```

Day 0: `get` and `query` reject, and `watch` throws, with `feature_unavailable`. Track A1 lands it (new
`web/data-watch.js`); Track E then owns `extension-ui.js`.

`DecisionsAnchor` (exported by `web/extension-ui.js`): a component that draws a hidden `<i data-part="decisions-anchor">`.
In the types, `ViewMap["workspace"]` gets the optional part `parts.DecisionsAnchor` and the optional model fields
`waiting` (decisions waiting, by session id) and `needsYou` (session ids). Track E wires them (see open point 3).

### `Decisions` and the approval cards (`web/transcript-approvals.js`)

Frozen props (`ApprovalCardProps`):

```js
<ApprovalCard approval={entry} section={`decision-${index}`} />;
// approval: 1 entry of a session's `approvals` as the server sends it (with conversationId; form for a question or a ui wait)
// section: the card's place in the review order: decision-<index>, as in approvalIndex(approvals, column)
approvalIndex(approvals, column);
pendingLabel(approvals);
```

Track B2 owns what the card says and does. Track E owns `web/decisions.js`, which only imports and mounts the card
with these props. E never edits `transcript-approvals.js`, and B2 never edits `decisions.js`.

### Agent entry (`api/agent-facet.ts` `AgentFacetContext`)

```ts
use?<T extends object = AgentServiceProxy>(service: string): T; // each method an async call (payload?, signal?)
readonly data?: AgentData; // table(name).get(key) and .query(query): declared reads only (contract 1)
serviceCall(...) // @deprecated: use ctx.use
```

Both are optional: absent until Track D lands them, and `data` is absent with no `agent.reads`.

### Manifest (`api/manifest.ts`)

`ModuleManifest`: `name`, `app`, `api` (`MANIFEST_API` = 3), `server`, `browser` (`entry`, `access`, `transcript`,
`editor`, `screens`, `reads`), `agent` (`entry`, `subagents`, `tools`, `uses`, `reads`, `timeoutMs`), `data` (`DataSpec`:
`quotaMiB`, `tables`, `retired`), `knots` (`liveHub`, `actions.<name>.inspector`, `actions.<name>.danger`), `requires`,
`provides`, `companions` (member name → exact source), `build` (`native.<addon>.platforms.<platform>.{package, binary,
libraries}`), `pip`. `MANIFEST_FILE` is `pocket.json`; `MANIFEST_KEYS` lists the top-level keys.

The table schema (`DataTableSchema`): `version`, `key`, `fields` (`str`, `int`, `num`, `bool`, `json`, or
`{ type, optional }`, or `{ ref, optional }`), `indexes`, `share: "rows"`, `scope`, `live: "deltas"`. The tier rule is
`dataTier(schema, { stored, targeted })`: stored data wins; else records for row grants, a conversation scope, row
deltas, a `ref` field, or the target of a `ref`; else store.

Pi's tool input (`CustomizationToolInput`): `{ kind: "change", action: begin | apply | undo | off | list, app | file |
package }` and `{ kind: "look", action: show | hide | earlier | later, theme | slot and id }`. The old kinds stay
accepted, not advertised. Track B2 wires them in `extensions/customization.ts`.

### Build cards (design §2.4 rule 3, Neon final b2)

- **On every platform, as in beta 4:** before the first card, Pocket fetches the source, resolves the tree and
  downloads the tarballs, with the count, size and time caps of beta 4. It verifies every input (the pinned commit,
  the lockfile integrity hashes). Beta 4 does this in `#plan()` before card 1 (`dep-builder.ts`:649, 719, 731). No
  package code runs.
- **Where an OS network sandbox exists** (macOS, and Linux with user namespaces): Pocket also unpacks and bundles with
  its pinned esbuild in the sandbox, offline, before the card. No install script runs, and no package code runs in the
  bundler. Then 1 card shows the lockfile and the built bytes together.
- **In `env-only-fallback`** (Windows, and Linux without user namespaces): the unpacking and the bundling wait for the
  owner's tap on the first card (the lockfile). The second card shows the built bytes, as in beta 4.

### Package (`package.json`)

`"./testing": "./src/server/api/testing-entry.ts"`. Day 0 stub: `testWeb`, `startTestServer` and `mapSource` throw
(or reject with) `feature_unavailable`. Track F owns it.

### Deprecation aliases

`@deprecated` in the types and "Deprecated" in the reference: `web.records`, `web.saveRecords`, `web.adoptRecords`,
`web.store`, `web.agentFacet`, `host.loadNativeAddon`, `ctx.serviceCall`. Each stays a working alias (design §6).
The owner's quiet line for each module in the Extensions inspector is Track E's.

## Files for each track

Track 0 made these files on Day 0 as stubs. The track named owns them after Day 0:

| File                              | Owner after Day 0 |
| --------------------------------- | ----------------- |
| `src/server/data-web.ts`          | A1                |
| `src/server/http/data-routes.ts`  | A1                |
| `src/server/api/testing-entry.ts` | F                 |
| `src/server/module-manifest.ts`   | B1                |
| `test/beta5-seams.test.ts`        | F                 |

Owners that revision 4 adds (design §5):

| File                                                                                                                                         | Owner |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `bin/pi-pocket.js` (the new `backup` command), new `src/server/backup.ts` (copy, verify, marker)                                             | A2    |
| The updater's backup check: `src/server/extensions/updates.ts` and `updates/`, `src/server/updates.ts`, `src/launcher/main.ts`, `packaging/` | C     |
| `src/server/staged-group-paths.ts`, `src/server/staged-group-sources.ts`                                                                     | B2    |
| `web/view-choices.js` (the look choice and its Undo)                                                                                         | E     |

Frozen after Day 0 (seam changes through the lead): `beta5-contracts.md`, `types/pocket.d.ts`, `package.json`,
`src/server/api/data.ts`, `src/server/api/manifest.ts`, `src/server/extension-web.ts`, `src/server/host.ts`,
`src/server/app.ts`, `src/server/app/host-factory.ts`, `src/server/http/api.ts`, `src/server/http.ts`,
`src/server/errors.ts`, and the props of `web/transcript-approvals.js`.

Track 0 also changed, on Day 0 only: `src/server/reload.ts` (B2; the merge of the manifest's agent entry tools, as
§5 gives to Track 0), `src/server/api/agent-facet.ts` (D), `src/server/api/knots.ts` (A2), `web/extension-ui.js` (E),
`web/transcript-approvals.js` (B2), `docs/extensions/reference/*.md` (F) and `test/extension-ui.test.ts`. The tracks
of design §5 own them from now on.

## Critical tests that the contracts require

Each track keeps these green (design §5). The ones that come from the final reviews:

- **B2 (Astra detail 5):** an update of Wickshade's shell alone does not reload or dispose its unchanged core module,
  and a render that runs in the core goes on to its end.
- **A1:** a kill at each of the 4 steps of a journaled write: recovery finishes or sets aside each intent, with no
  module code, never twice, and no store intent goes before its checkpoint. A job can update a knot summary of its own
  module's type, and is refused for grants, places, owners, links and another module's knot.
- **A2:** a catalog over the new limits stays the authority, with the owner's notice, and knots work as in beta 4.
- **D:** the staged trial of a module whose manifest lists its agent entry's tools can call them with
  `pocket.toolCall`. A served tool that is not listed fails the load check. A listed tool that is not served answers
  `feature_unavailable`.
- **C:** the fetch before card 1 stays in its caps and verifies every input, on every platform. In `env-only-fallback`,
  nothing is unpacked or bundled before the first tap.

## Open points (decided on Day 0)

1. **`web.data`, `web.native` and `pocket.data` are in every module**, API 2 too, not only in API 3. This keeps 1 shape
   for `web`, and matches "in API 3, every member is there" (§2.6). A beta 4 module does not call them, so it behaves
   as before. `POCKET_API` stays 2: Track F raises it to 3 with the release, when the manifest and the engine land.
2. **Deprecations are marked now** in the types and the reference, because `types/pocket.d.ts` is frozen after Day 0.
   The old members keep working.
3. **`parts.DecisionsAnchor` is optional in the types** until Track E wires it in `web/workspace-parts.js` and
   `web/views.js`. E must exempt it from the rule "Render BuiltIn or individual parts, not both" in `views.js`: a view
   that draws `BuiltIn` can still ask for the anchor.
4. **The beta 4 fixture** (`test/fixtures/beta4-folder/`) is not in Day 0. See the Track 0 report.
