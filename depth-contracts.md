# Depth contracts (Day 0, Track 0)

Track 0 lands every shared seam of the depth work once. After Day 0, each track edits only the files it owns (below). The
seam files are frozen: `types/pocket.d.ts`, `package.json`, `extension-web.ts`, `host.ts`, `app.ts`,
`app/host-factory.ts`, `http/api.ts`, `reload.ts`, `staged-dropins.ts`, `npm-extensions.ts`, `npm-code.ts`,
`npm-package.ts`, `loader-hooks.ts`, `npm-hooks.ts`, `depth-flags.ts`. `docs.ts` goes to Track 5 after Day 0.

Design: `pocket-malleable/depth-design.md`. Naming: the typed shared object layer is **Knots** ("knot", "knot type").
`things.ts`, `ThingsDoc`, and `thg_` ids stay as they are.

## Flags (`src/server/depth-flags.ts`)

All flags are off by default. With all of them off, Pi Pocket is 1.0.0-beta.3: no depth member on `web` or `host`, no
depth route, no hook, no new document kind, and no `server.depth` in `hello`. A flag is read once, when the app opens.

Two known differences stay with every flag off (review finding 8):

- The tool names `knot_list`, `knot_get`, `knot_invoke` and `knot_move` are reserved (`things/plugin.json`), also with
  `universalKnots` off. A drop-in that uses one does not load. Pi Pocket does not offer these tools while the flag is
  off. The reservation stops a drop-in from taking a name that the knot tools need when the flag is on.
- A records collection whose stored history uses the wider `recordsV2` limits (33 to 48 fields or versions, 17 to 24
  indexes, or a history over 64 KiB) cannot go back. With `recordsV2` off, its module does not load, and its error says
  to turn `recordsV2` on again. 1.0.0-beta.3 refuses the same module with "cannot verify stored history". In both, the
  stored rows and history stay as they are, and the module loads again with `recordsV2` on.

```ts
interface DepthFlags {
    recordsV2;
    ownedStores;
    agentFacets;
    depBuilder;
    universalKnots;
} // all readonly boolean
const DEPTH_OFF: DepthFlags;
function depthFlags(config: unknown, env?: NodeJS.ProcessEnv): DepthFlags;
function readDepthFlags(dataDir: string, env?: NodeJS.ProcessEnv): DepthFlags;
function anyDepth(flags: DepthFlags): boolean;
function notImplemented(what: string): HttpError; // 501, for stubs
```

Sources, last wins: `config.json` `experimental.depth.<flag>` (boolean), then `PI_POCKET_DEPTH_RECORDS_V2`,
`PI_POCKET_DEPTH_OWNED_STORES`, `PI_POCKET_DEPTH_AGENT_FACETS`, `PI_POCKET_DEPTH_DEP_BUILDER`,
`PI_POCKET_DEPTH_UNIVERSAL_KNOTS` (`1`/`true`, `0`/`false`).

## Seams every track can rely on

### App (`app.ts`)

```ts
interface DepthServices {
    readonly flags: DepthFlags;
    readonly ownedStores?: OwnedStores; // createOwnedStores(app), flag ownedStores
    readonly agentFacets?: AgentFacets; // createAgentFacets(app), flag agentFacets
    readonly depBuilder?: DepBuilder; // createDepBuilder(app), flag depBuilder
    readonly knots?: Knots; // createKnots(app), flag universalKnots
}
app.depth: DepthServices; // set in #open, before the host and the loader
app.loaderHooks: LoaderHooks; // passed to the loader only when anyDepth(flags)
```

A factory runs once, in `PocketApp.#open`, before `createPocketHost` and the `ExtensionLoader`. Register loader hooks and
npm hooks in it. `close()` of each service runs when the app closes: after the modules' cleanups, before the storage
closes. Take npm hooks out there (the npm registry is the process's).

### `web` (`extension-web.ts`)

`ExtensionWebs.stage` calls the register functions before it freezes `web`, each only when its flag is on and its
service exists:

```ts
registerOwnedStoreOnWeb(web: ExtensionWeb, seam: DepthWebPart, stores: OwnedStores): void; // owned-store-web.ts
registerAgentFacetOnWeb(web: ExtensionWeb, seam: DepthWebPart, facets: AgentFacets): void; // agent-facet-web.ts
registerKnotsOnWeb(web: ExtensionWeb, seam: DepthWebPart, knots: Knots): void; // knot-web.ts

interface DepthWebPart {
    readonly module: string;
    readonly file: string;
    readonly directory: string;
    readonly part: WebPart; // keep a track's state in part.depth (Map<string, unknown>)
    open(what: string): void; // throws unless the module still loads
    readonly webs: ExtensionWebs; // request checks: webs.request, webs.identity
}
```

`WebPart.depth` counts in `WebPart.empty`. `ExtensionWebs.depth` (the app's services) and `ExtensionWebs.loaderHooks` are
set by the app and the loader. Use `web.onDispose` for per-version cleanup.

### Public types (`types/pocket.d.ts`)

`Web` and `Host` get optional members. Each is absent while its flag is off, so an extension must check that it is there.

```ts
// Web
store?<Q extends Record<string, OwnedQueryDef>>(spec: OwnedStoreSpec<Q>): OwnedStore<Q>;
agentFacet?(entry: string, options?: AgentFacetOptions): void;
agentRpc?(handlers: Readonly<Record<string, AgentRpcHandler>>): void;
defineKnotType?<S extends KnotSummary = KnotSummary>(spec: KnotTypeSpec<S>): KnotTypeHandle<S>;
defineKnotInterface?(spec: KnotInterfaceSpec): void;
readonly knots?: KnotsApi;
// Host
loadNativeAddon?<T = unknown>(web: Web, addonName: string): T;
readonly knots?: KnotsApi;
```

The real types (`ExtensionWeb`, `PocketHost` in `host.ts`) point at these, so `test/public-types.ts` holds them equal. The
reference pages (`docs/extensions/reference/web.md`, `host.md`) have a heading for each ("Unreleased · Experimental").
Each track evolves its own types in its `src/server/api/*.ts` file; `pocket.d.ts` imports them with `import type`.

### Host (`app/host-factory.ts`)

`host.loadNativeAddon = nativeAddonLoader(app)` (`dep-native.ts`) when `app.depth.depBuilder` exists.
`host.knots = app.depth.knots.api` (`knot-mesh.ts`) when `app.depth.knots` exists.

### Routes (`http/api.ts`)

| Path                      | Handler (stub file)                                                   | When                    |
| ------------------------- | --------------------------------------------------------------------- | ----------------------- |
| `/api/extension-stores/*` | `ownedStoreRoutes(route, parts, stores)` `http/owned-store-routes.ts` | `app.depth.ownedStores` |
| `/api/extensions/build/*` | `depRoutes(route, parts, builder)` `http/dep-routes.ts`               | `app.depth.depBuilder`  |
| `/api/knots/*`            | `knotRoutes(route, parts, knots)` `http/knot-routes.ts`               | `app.depth.knots`       |

`parts` is the path after the prefix. Each handler gets the signed-in `ApiRequest` and checks access itself.

### Loader hooks (`loader-hooks.ts`)

```ts
interface StageEvent { directory: string; file: string; module: string; change: Staged }
interface LoaderHook {
    extraDigests?(stage): Readonly<Record<string, JsonValue>> | undefined; // kept in applied/change.json extra.<name>
    reviewLines?(stage): readonly string[]; // lines on a drop-in's approval card (turn on, staged first activation)
    onBeforeStageActivate?(stage): void | StageRollback | Promise<void | StageRollback>; // throw to refuse
    onAfterStagePublish?(stage): void | Promise<void>;
    onStageUndo?(stage): void | Promise<void>; // stage.change.recorded = what extraDigests kept
    onModuleDispose?(event: { module; file; reason: "reload" | "off" | "stop" }): void | Promise<void>;
}
app.loaderHooks.register(name: string, hook: LoaderHook): () => void;
```

Order in `ExtensionLoader.applyStaged`: setup runs from memory → `checkService` → `onBeforeStageActivate` → files go live
(`putLive`, with `extraDigests`) → `onAfterStagePublish` → on Undo, `onStageUndo`. When the change fails after
`onBeforeStageActivate`, its rollbacks run. `onModuleDispose` runs for every module version that goes
(`ExtensionWebs.#dispose`).

Staged group changes (`ExtensionLoader.applyGroup`): `onBeforeStageActivate` for each member before the group goes live
(rollbacks in reverse order when it fails), `extraDigests` for each member in the group journal (`extra.<file>.<name>`;
its Undo gives it back as `recorded`), and `onAfterStagePublish` for each member once it is live. The withdrawal of a
first activation (`withdrawStaged`) runs `onBeforeStageActivate` with the Undo change (`recorded` set) after the module
goes off and before the files from before come back, then `onStageWithdraw`. `LoaderHooks.reviewLines` joins the lines
of every hook; a drop-in's card shows them, and the tap checks them again.

### npm hooks (`npm-hooks.ts`)

```ts
interface NpmHook {
    manifestKeys?: readonly string[]; // piPocket.<key> accepted (checkNpmArchive)
    library?(input: { name; library; constraint; field; manifest }): string | undefined; // supply a dependency
    reviewCode?(file: NpmCodeFile): void; // each parsed code file (checkNpmCode, npm and gallery)
    review?(input: { module; manifest; files }): NpmReview | undefined; // { lines, facts? } for the preview
    checkPart?(input: { file; part: WebPart; facts }): void; // npm-extensions checkService
}
npmHooks.register(name: string, hook: NpmHook): () => void;
```

`checkNpmArchive` and `npmPackage` return `depth?: NpmReviews` (by hook name). `prepareNpm` adds the review lines to the
preview summary, so they are in the approval digest.

### Documents (`docs.ts`)

`docs.ts` ends with `export * from "./owned-store-docs.ts";`. Day 0 defines no document kind.
`OWNED_STORE_DOC_KINDS` reserves the prefixes `pocket.store-op-ledger.` and `pocket.store-mirror.`.

### Package (`package.json`)

`"./store": "./src/server/api/owned-store-entry.ts"`: `pi-pocket/store` re-exports Chord 1.11.0's table vocabulary
(`table` = `defineTable`, `evolveTable`, `str`, `int`, `num`, `bool`, `obj`, `opt`, `json`, `query`, `and`, `or`, `not`,
`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `inArray`, `isNull`, `prefix`) and the store types. No `esbuild` yet (see below).

## Per track

### Track 1: Tier A records v2

- Owns: `src/server/api/records-v2.ts` (stub: `RecordJoinSpec`, `RecordQueryV2`, `RecordQueryResultV2`, `QueryDeltaOp`,
  `RecordQueryDeltaEvent`, `PocketQueryWatchHandle`, `RecordChangeSet`, `MAX_QUERY_WATCHES`), and the record files of the
  design (`record-*.ts`, `http/record-routes.ts`, `web/record-watch.js`).
- Relies on: `app.depth.flags.recordsV2`, `webs.depth.flags.recordsV2`. No other seam: Track 1 owns its routes.
- Not landed: `pocket.watchQuery` (see Open points).

### Track 2: Tier B owned stores

- Owns: `api/owned-store.ts`, `api/owned-store-entry.ts`, `owned-store-web.ts`, `owned-store-docs.ts`,
  `http/owned-store-routes.ts`, and the new `owned-store-*.ts`, `npm-store-review.ts`.
- Stubs: `createOwnedStores(app): OwnedStores`, `registerOwnedStoreOnWeb(web, seam, stores)` (sets `web.store`, throws
  501), `ownedStoreRoutes(route, parts, stores)` (501), `OWNED_STORE_DOC_KINDS`.
- Relies on: `web` seam, `/api/extension-stores/*`, loader hooks (`extraDigests` for `storeSnapshotId`,
  `onBeforeStageActivate` for the fenced snapshot and eager probe, `onStageUndo`), npm hooks (`reviewCode`, `review`,
  `checkPart`), the `docs.ts` barrel, `pi-pocket/store`.

### Track 3: agent facets

- Owns: `api/agent-facet.ts`, `agent-facet-web.ts`, and `agent-facet-*.ts`, `agent-frames.ts`, `agent-process.ts`,
  `agent-worker.ts`.
- Stubs: `createAgentFacets(app): AgentFacets`, `registerAgentFacetOnWeb(web, seam, facets)` (sets `web.agentFacet`,
  `web.agentRpc`, both throw 501).
- Relies on: `web` seam, loader hooks (`onAfterStagePublish`, `onStageUndo` for `facet:reload`, `onModuleDispose`), npm
  hooks (`reviewCode` for the import lint).

### Track 4: machine-built dependencies

- Owns: `api/dep-builder.ts`, `dep-npm-bridge.ts`, `dep-native.ts`, `http/dep-routes.ts`, and the new `dep-*.ts`.
  Track 4 is the only track that may add `esbuild` to `package.json` and `package-lock.json`.
- Stubs: `createDepBuilder(app): DepBuilder`, `nativeAddonLoader(app)` (throws 501), `depRoutes(route, parts, builder)`
  (501).
- Relies on: `host.loadNativeAddon`, `/api/extensions/build/*`, npm hooks (`manifestKeys: ["build"]`, `library`,
  `review`), loader hooks (`extraDigests` for before and after build digests, `onStageUndo`).

### Track 5: Knots

- Owns: `api/knots.ts`, `knot-web.ts`, `knot-mesh.ts`, `http/knot-routes.ts`, `docs.ts`, and `knot-*.ts`, `things.ts`,
  `thing-hub.ts`, `extensions/things.ts`, `web/knot-points.js`.
- Stubs: `createKnots(app): Knots` (`api` rejects with 501), `registerKnotsOnWeb(web, seam, knots)` (sets `web.knots`,
  `web.defineKnotType`, `web.defineKnotInterface`), `knotRoutes(route, parts, knots)` (501).
- Relies on: `web` and `host.knots` seams, `/api/knots/*`, Track 1's `api/records-v2.ts`.

### Track 6: integration

- Owns: `test/depth-*.test.ts`, `test/fixtures/depth-*`. Turns flags on with the `PI_POCKET_DEPTH_*` variables.

## Open points (decided on Day 0)

1. **Optional members.** `web.store` and the other depth members are optional and absent while their flag is off. This
   keeps "flags off = beta 3" exact, and tells extension authors to check for them.
2. **`host.loadNativeAddon(web, addonName)`.** The design has `host.loadNativeAddon(addonName)`. One host serves every
   module, so it cannot know the caller. It takes `web`, as `host.relay` does (`app.webs.identity(web)`).
3. **Facet file place.** The design names `<module>.agent.ts` beside the module. The loader loads every top-level `.ts`
   in the drop-in folder as a module, and `siblingOf` leaves `.ts` siblings out of the staged files and digests. Put
   the facet in the module's own folder (`<module>/agent.ts`): then it is in the digests, staged changes, and Undo with
   no seam. The same holds for Track 4's built agent entry.
4. **`Pocket` is not extended on Day 0.** `pocket.watchQuery` needs a runtime member in the browser and changes
   `test/extension-ui.test.ts` (keys of `pocket` must equal `Pocket`). The `pocket.knot.*` points have no typed props in
   the design. Both need one later coordinated change of `types/pocket.d.ts` and `web/`.
5. **No `esbuild` yet.** Only Track 4 needs it, and the disk is near full. Track 4 adds it with its builder.
6. **Flags off by default.** The design says several default on in the beta. Day 0 keeps all off; Track 6 turns them on.

## Beta 5

`beta5-contracts.md` holds the beta 5 seams and contracts (design revision 4). These points touch the contracts above:

1. **Recovery order.** The order of `withDurable` stays as it is, and beta 5 freezes it (`DATA_WRITE_ORDER` in
   `api/data.ts`): 1 store transaction writes the rows and the intent; 1 Durable commit applies the intent; the host
   waits for a Durable checkpoint that started after that commit; only then 1 store transaction removes the intent.
2. **Knot migration.** A beta 4 catalog over the new limits stays the readable and writable authority, with the beta 4
   code path, until the move succeeds. The owner sees 1 notice. `@pocket:knot-subjects` is a new, additive name that
   never changes, with `@pocket:knots` and `@pocket:knot-links`.
3. **Machine builds.** The bounded, verified fetch runs before card 1 on every platform, as in beta 4. Only unpacking
   and bundling wait for the tap; in `env-only-fallback` they wait for the first tap, and the second card shows the
   bytes.
4. **Owners.** `bin/pi-pocket.js` and `src/server/backup.ts`: A2. The updater's backup check (`extensions/updates.ts`,
   `updates/`, `src/server/updates.ts`, `src/launcher/main.ts`, `packaging/`): C. `staged-group-paths.ts` and
   `staged-group-sources.ts`: B2.
5. **Showcase continuity.** A critical test: an update of Wickshade's shell does not stop a render that runs in its
   unchanged core module.
