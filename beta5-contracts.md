# Beta 5 contracts (Day 0, Track 0)

Track 0 lands every shared seam of beta 5 ("elegant simplicity") once. After Day 0, each track edits only the files
that it owns (the table at the end). The seam files and the 3 contracts below are frozen. A change to them goes through
the lead as a seam change.

Design: `pocket-malleable/beta5-simplicity.md`, revision 3. Naming: the typed shared object layer is **Knots** ("knot",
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
it can write only tables with no row grants and no `ref`, and no knot envelope or grant.

**Knots.** The host checks `knotRole` again for each row before it returns it. An index narrows the work; it never
grants access. The lowest-role audience rule holds for `ctx.data`, for transactions from tools, and for the knot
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

**Outcomes** (`DataOutcome`):

- `applied`: every write is in, the host intents too.
- `waiting`: the store rows are in. The host intents wait for the Durable barrier. Recovery finishes them.
- `set-aside`: an intent was refused for good. The store rows stay. The promise rejects with `set-aside` and the key.
  The owner sees it in the app's Data tab with **Retry** (the same key) and **Discard**.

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

| Table                   | Indexes                                                     | Authority                                                                                         |
| ----------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `@pocket:knots`         | `type`, `placeId`, `ownerId`, `conversationId`, `updatedAt` | Envelopes, after the switch                                                                       |
| `@pocket:knot-links`    | `from`, `to`, `rel`                                         | Links, after the switch                                                                           |
| `@pocket:knot-subjects` | (`kind`, `subject`), `knot`                                 | None: an index. The envelope's `grants` and `groupGrants` are the truth; the host can rebuild it. |

A row of `@pocket:knot-subjects` (`KnotSubjectRow`): `knot`, `kind` (`person` or `group`), `subject`, `role`. The host
writes it in the same Durable transaction as the envelope.

**Steps.**

1. **Backup marker.** `pi-pocket backup --verify`, with the server stopped, copies the data folder, opens the copy
   read-only and checks it. It writes `KNOT_STORE.backupMarker` (`backup-verified.json`, `BackupMarker`) into the live
   data folder: the knot, link and grant counts, and a SHA-256 of each Durable document. The desktop updater runs the
   same step. With no verified marker, knots stay **read-only** on the old catalog, and a notice asks for the backup.
2. **Limits.** Check envelopes, subject rows and links against 32 MiB and 10,000 changes for each save.
3. **Copy in pages** of at most `KNOT_STORE.pageChanges` (10,000) changes. Until step 4, the old catalog is the only
   authority, and the new tables are ignored. A crash before step 4 drops the new tables; the next start copies again.
4. **Switch.** 1 Durable transaction writes the marker document `pocket.knot-store` (new, additive;
   `KnotStoreMarker`: `version: 2` and the counts). From this commit, `@pocket:knots` and `@pocket:knot-links` are the
   only authority for envelopes and links.
5. **Old catalog.** `pocket.knot-catalog` keeps its shape and its last content. Beta 5 never writes it again.

| Item                | Authority before the switch | After the switch                      |
| ------------------- | --------------------------- | ------------------------------------- |
| Envelopes, links    | `pocket.knot-catalog`       | `@pocket:knots`, `@pocket:knot-links` |
| `participate` roles | `pocket.knot-roles`         | `pocket.knot-roles`                   |
| Cleanup jobs        | `pocket.knot-retire`        | `pocket.knot-retire`                  |
| Grant subjects      | none (index only)           | none (index only)                     |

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
webs.addTools(part: WebPart, names: readonly string[]): void;  // design §2.5
webs.dropTools(part: WebPart, names: readonly string[]): void;
```

`addTools` adds the agent entry's tool names to `part.tools` of the live version, and the tabs hear the new list
(`clientKey` has the tools). `dropTools` takes them out, when the agent entry fails or goes. Both do nothing for a
version that is not the live one. Track D calls them from the facet host each time a facet version loads (`host.sync`,
the start, and after a direct save).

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
`editor`, `screens`, `reads`), `agent` (`entry`, `subagents`, `uses`, `reads`, `timeoutMs`), `data` (`DataSpec`:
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
| `test/beta5-seams.test.ts`        | F                 |

Frozen after Day 0 (seam changes through the lead): `beta5-contracts.md`, `types/pocket.d.ts`, `package.json`,
`src/server/api/data.ts`, `src/server/api/manifest.ts`, `src/server/extension-web.ts`, `src/server/host.ts`,
`src/server/app.ts`, `src/server/app/host-factory.ts`, `src/server/http/api.ts`, `src/server/http.ts`,
`src/server/errors.ts`, and the props of `web/transcript-approvals.js`.

Track 0 also changed, on Day 0 only: `src/server/api/agent-facet.ts` (D), `src/server/api/knots.ts` (A2),
`web/extension-ui.js` (E), `web/transcript-approvals.js` (B2), `docs/extensions/reference/*.md` (F) and
`test/extension-ui.test.ts`. The tracks of design §5 own them from now on.

## Open points (decided on Day 0)

1. **`web.data`, `web.native` and `pocket.data` are in every module**, API 2 too, not only in API 3. This keeps 1 shape
   for `web`, and matches "in API 3, every member is there" (§2.6). A beta 4 module does not call them, so it behaves
   as before. `POCKET_API` stays 2: Track F raises it to 3 with the release, when the manifest and the engine land.
2. **Deprecations are marked now** in the types and the reference, because `types/pocket.d.ts` is frozen after Day 0.
   The old members keep working.
3. **`parts.DecisionsAnchor` is optional in the types** until Track E wires it in `web/workspace-parts.js` and
   `web/views.js`. E must exempt it from the rule "Render BuiltIn or individual parts, not both" in `views.js`: a view
   that draws `BuiltIn` can still ask for the anchor.
4. **Knot summaries from a job.** `DataJobWrites` is `DataWrites`: a job can change a knot summary through a host
   intent, as `withDurable` does in beta 4. It never reaches a knot envelope or a grant.
5. **`pi-pocket backup --verify`** needs a command in `bin/`, which no track owns in §5. Proposal: A2 owns a new
   `bin/backup.js` and its line in `bin/pi-pocket.js`.
6. **The beta 4 fixture** (`test/fixtures/beta4-folder/`) is not in Day 0. See the Track 0 report.
