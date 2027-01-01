# Install an extension from npm

Ask Pi in an owner conversation: **“Install the Pi Pocket extension `@publisher/chart` from npm.”** Or, with Pi Pocket running on this machine:

```sh
pi-pocket plugin install @publisher/chart --preview
pi-pocket plugin install @publisher/chart
pi-pocket plugin update @publisher/chart@1.1.0
pi-pocket plugin remove @publisher/chart
```

These are example package names. Use the name from a publisher you trust. Give a name for the latest release, or add an exact version. An optional `npm:` prefix works too. A package must contain a Pi Pocket drop-in. A general npm library will not work.

**Review it first.** The preview names the package, version, local module, files and required extensions. If a requirement is missing, install and turn on that extension separately first. Pi Pocket never installs another package for you. The public npm registry is not the reviewed [gallery](publishing.md). Integrity checks verify the download, not the author. The server part runs with your rights, outside Lancet Guard. The browser part has the rights of each person who loads it. Read the publisher's source before you decide.

- **In chat**, only the owner can accept the app's card. Decline changes nothing. A browser module tries setup in the tab that asked before the release goes live.
- **In the terminal**, type `yes` to accept. `--preview` stops before that. Piped input cannot approve. The command uses the local launcher's numeric loopback address and owner sign-in. If you use a different data folder, set `PI_POCKET_DIR` to the same folder as the launcher. On a remote server or Unix socket, use chat instead. The terminal does not try browser setup in a tab.
- **Both** check the release and requirements again. If anything changed, start with a new preview. Install turns the drop-in on. Update needs a newer version with the same package and module names. The prompt says if it will turn an off extension on again. Files go live together. A failed server setup leaves the prior files in place. Direct effects of approved code cannot be undone.

## Which extension satisfies a requirement?

A string range such as `"@orchard/table": "^1.0.0"` needs that exact package, at a compatible version. For a requirement with both `version` and `contract`, the named package must satisfy **both** ranges. The author also allows another implementation: a different npm package or a local drop-in must satisfy the **contract** range, not the other publisher's package version. The preview names the provider it found. An incompatible or ambiguous installation of the named package stops the change. A [capability contract](#switch-providers-without-changing-the-reader) also lets you turn that package off and use a different module.

For example, a locally maintained `fruit-table.ts` can provide the same typed service through `web.provide`. Put `{"name":"fruit-table","version":"1.0.0"}` in `fruit-table.contract.json` beside it. Use the actual service name and exact version you implement. The name must match the file and the `web.use("fruit-table")` lookup. Review the code and turn the drop-in on separately. Reload it after a change to the declaration. The host checks the running service, declaration and files, not the behavior of every method. The declaration does not prove who wrote the code, confer npm ownership or grant access to data.

In **Tools → Extensions → Installed**, the source line shows the installed npm version and requirements. Before you switch off a provider, the app names enabled npm extensions that need it. Choose **Keep it on** or **Turn off**. Other extensions stay on and may stop working.

## Update, undo or remove

Updates are never automatic. Check the record warning in chat or the terminal before approving. The first save in an incompatible format can block **Undo** across sessions. [Recover records](records.md#recover-records) is separate: it keeps only the latest point per scope, discards later edits to affected lists and cannot cover every change.

Both install and update previews read code without running it. After approval, before a browser trial or publication, Pi Pocket checks the actual record registrations against the preview. Use direct `web.records` or `web.adoptRecords` calls with literal collection names. With a server bundle, declare them in the typed entry, not inside the helper. A literal history must match. A dynamic history triggers a warning and covers only the same named collection and storage mode.

After an update in chat, tap **Undo** in the notice in the tab that asked. It restores the previous files and npm receipt. If the update turned the extension on, Undo also turns it off. An already enabled extension stays on. A reload, another switch, a newer edit or leaving the original tab can invalidate that Undo. When the update migrated the extension's owned store, Undo also puts the store back to its snapshot from before the update, and store writes saved since then are lost. So it asks with a card in the session first.

For a terminal update, or after the notice goes away, ask Pi in an owner conversation: **“Undo the last staged update of `fruit-chart.ts`.”** Use your module's file name. This uses `extension_staged` → `undo`, not an npm downgrade. Check that the last staged change is the one you mean. Undo restores files, **not stored data or direct effects**, except an owned store that the update migrated: a card asks first.

Removal turns it off and removes its files, not its records or any other extension. Keep the host's `<module>.npm.json` receipt and `.staged/` journal with the installation. Do not copy them to claim a package name. Keep your own edits separately: npm updates and removal stop if files differ from the installed version.

## Publish an ordinary drop-in

In your development folder, with `npm` and TypeScript (`tsc`) on `PATH`:

```sh
pi-pocket plugin new my-title --npm @example/my-title
pi-pocket plugin test my-title --browser --pack my-title.tgz
```

Use your own publisher name. This [starter](authoring.md) shows the latest session title to the owner. **Test runs your code, the supplied peers and the test file with your rights**, in a temporary app, not a sandbox. It checks the owner's route and the guest's refusal. With Chromium, `--browser` also runs the action. Only a passing test writes the exact checked archive to a new file. Review it before publishing through your usual npm process.

For checks without loading the extension, run `pi-pocket plugin check my-title`. Add `--pack my-title.tgz` to save those checked bytes **without a runtime trial**. A `piPocket` object in `package.json` selects npm mode. Both commands run local `npm pack` offline with scripts disabled, apply the installer's archive and import rules, then run `tsc` on the packed TypeScript and JavaScript marked `// @ts-check`. They use Pi Pocket's public types, not a project tsconfig. They do not build, publish or install dependencies. Build generated files first.

### What to ship

```json
{
    "name": "@example/my-title",
    "version": "1.0.0",
    "type": "module",
    "files": ["my-title.ts", "my-title.js"],
    "piPocket": { "module": "my-title", "api": 2 }
}
```

- `module` is the [drop-in name](reference/names.md#gallery-entries), without `.ts`. `api` matches `export const pocketApi`. For a browser folder, list `my-title/` instead of `my-title.js`, include `index.js` and register `web.client("my-title", { access: "owner" })`.
- Use regular files within the [npm limits](#bundle-a-browser-library). No links, extra entry points, `node_modules` or tar extensions. README, license, notices, changelog and `contract.d.ts` stay out of the live folder.
- Use [public server imports](reference/types.md#server-imports). Runtime library dependencies, including optional and peer dependencies, must already be supplied by Pi Pocket. [Bundled libraries](#build-an-application) ship in your files instead. Put build tools and type-only packages in `devDependencies`.

### Bundle a browser library

Pi Pocket Web supplies exactly these [browser imports](browser-modules.md#browser-imports): `preact`, `preact/hooks`, `htm`, `marked`, `dompurify`, `pele` and `katex`. Prefer those names when they fit. A server package is not automatically available in the browser.

For other libraries, start with a source project **on your development machine**:

```sh
pi-pocket plugin new my-title --npm @example/my-title --bundle
cd my-title
npm install --ignore-scripts
pi-pocket plugin build .
pi-pocket plugin test . --browser --pack ../my-title.tgz
```

Edit `src/client.js`, not `my-title/index.js`. Put browser libraries in `devDependencies` alongside esbuild. Run `build` again after each edit. `plugin check .` checks the packed output without loading the plugin. Neither `check` nor `test` rebuilds it. A failed build can leave a previous version on disk.

**Build runs your project's esbuild with your rights.** Use a trusted project. The command reads `node_modules/esbuild` in this project only. It never downloads tools, invokes npm scripts or loads a JS build config. If esbuild is missing, run `npm install --save-dev --ignore-scripts esbuild` here, with optional packages enabled for your platform. No tool or library installation happens on the recipient's server.

To use `build` in an existing project:

- Keep one entry `src/client.js` or `src/client.ts` (`.mjs`, `.mts`, `.jsx` and `.tsx` also work). Keep the default setup export. JSX uses `h` and `Fragment` from `preact`. esbuild **transpiles**, not type-checks, these sources. Run your own source checks too.
- List `"my-title/"` and `"my-title.ts"` in `files` and register `web.client("my-title", { access: "owner" })` in `my-title.ts`. Use your `piPocket.module` in place of `my-title`. Reserve the entire folder for generated files. Build replaces an unchanged build, removes old chunks and refuses links or edits there.
- The result is browser ESM for ES2022. Only the exact host imports above stay external. A literal `import("./chart")` can split off a lazy chunk. Import CSS from the entry, then call `pocket.style("index.css")` in setup. CSS `url()` can name local images and `.woff2` fonts.
- For images, fonts and WebAssembly, `new URL("./engine.wasm", import.meta.url)` follows the source module, including inside a dependency. With a file import like `import engine from "./engine.wasm"`, use `new URL(engine, import.meta.url)` before `fetch`. A bare relative string would resolve against the **app page**, not the versioned module. Computed paths are not bundled.
- If the browser bundle pushes the install past 2 MiB, request the larger budget below explicitly: `"piPocket": { "module": "my-title", "api": 2, "browser": "large" }`. Build never changes the manifest. Include required licenses and notices with the release.

**Add module workers.** Put `src/worker.ts` or `src/worker.js` beside the client (the same extensions work for both). `plugin build` bundles the worker as `worker.js` beside `index.js`. For more workers, use `src/worker-search.ts`, `src/worker-print.js`, etc. Use up to 16 workers with distinct names. Use the **output** name even for a TypeScript worker. In the client:

```js
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
worker.onmessage = ({ data }) => showResult(data);
worker.postMessage(input);
```

Start it only when needed. Handle errors and call `worker.terminate()` when finished or when the component unmounts. Use ordinary local imports and literal dynamic imports in the worker. It has no page import map. Keep host imports and CSS out of worker code, even in modules shared with the client. The worker needs no default export or manifest field. In every package tier, `plugin check` checks the packed worker URL and follows the worker's imports, including lazy imports. It does not start a worker.

**Try a real worker and WebAssembly.** Copy `docs/extensions/npm/color-pair/` from Pi Pocket to your development folder. It has a [manifest](npm/color-pair/package.json), [server](npm/color-pair/color-pair.ts), [client](npm/color-pair/src/client.ts), [worker](npm/color-pair/src/worker.ts), [CSS](npm/color-pair/src/style.css) and [test](npm/color-pair/plugin.test.mjs). Inside the copy, run the last 3 commands above with `../color-pair.tgz` as the output. The test opens the sheet, presses **Invert color**, and waits for Photon to turn `#336699` into `#cc9966`. Only that click starts the worker and loads the JS chunk and its `.wasm`.

### Build an application

Copy [Poster](npm/poster/package.json) to a development folder. Run the following there, not in your live extensions folder:

```sh
npm install --ignore-scripts
pi-pocket plugin build . --lock
pi-pocket plugin test . --browser --pack ../poster.tgz
```

Press **Alt+Shift+J** in the installed app, type a headline and press **Make poster**. Only the owner sees it. The browser sends the headline to an owner-only route in the [typed entry](npm/poster/poster.ts). Its [server library](npm/poster/src/server.ts) estimates display width. The [client](npm/poster/src/client.ts) starts [an ink worker](npm/poster/src/worker-ink.ts) with a lazy Photon WebAssembly import and [a layout worker](npm/poster/src/worker-layout.ts) with a local JSON palette. In the trial, the [test](npm/poster/plugin.test.mjs) checks the guest's refusal, the rendered size and color, and removal. Other plugins can call `web.use<Measure>("cap:poster-width")` using its [public contract](npm/poster/contract.d.ts). Look it up on every call and handle absence. A different package can implement the same contract.

**Keep the entry readable.** Declare `"server": "bundle"` in `piPocket`, list `poster.mjs` in `files`, and use `import { columns } from "./poster.mjs"` in `poster.ts`. Use your own module name. `build` compiles `src/server.ts` (also `.js`, `.mts`, `.mjs`) and its npm imports to one server-only ESM library beside `poster.ts`. A server-only project needs no client or browser tier. The helper cannot double as a browser file. If you need a client, use the folder, not `poster.js`.

**Declare access.** Keep `web.client`, routes and other registrations in the typed entry. Only declarations there count toward access and migration review when you ship a server bundle. Put `transcript: true` or `editor: true` literally in `web.client` options if needed. These are separate requests to read transcript history or unsent drafts. Approval of a package does not select a reader or editor for anyone.

**Server libraries.** `plugin build` accepts Node.js built-ins such as `fs` or `node:fs`. It turns literal CommonJS calls such as `require("fs")` into static `node:` imports, including calls inside dependencies. A prebuilt ESM helper can use either spelling of a real Node.js built-in. Bundle other packages locally. Do not leave `require()` calls or native addons in the output.

**Native code.** Pi Pocket never installs or builds a native addon for an npm extension. For a trusted, owner-managed local drop-in instead, the owner can separately provision a compatible Node package for bare imports on that machine. A real, owner-managed `extensions/node_modules` directory stays in place. **Do not install into Pocket's generated `node_modules` link**: it points at the host's packages. A local dependency is outside Pocket's receipt, integrity checks and Undo.

**Compose libraries.** Put ordinary build inputs in `devDependencies`, or list a library in `dependencies` and give its exact version in `piPocket.bundled`, for example `"bundled": { "get-east-asian-width": "1.6.0" }`. Up to 32 direct libraries. This is not npm's `bundleDependencies`: never ship `node_modules`. Each declared library must be in the build graph and its version must match. Even a normally external browser library such as `marked` then gets a private bundled copy, useful in a worker without the page's import map. Keep the page's Preact instance for components that use Pocket hooks. An alternative builder must also remove every declared bare import. The owner sees the pins as the author's declaration, not evidence of their origin. Only the release bytes are verified. Use `piPocket.requires` for separately installed, replaceable services. The owner can choose which implementations to run. Pocket still controls approval, routing, user access, service selection, receipts and staged Undo. Uninstalling a library's package does not undo writes made by that code.

**Repeat a build.** Commit `package-lock.json` and `pocket-build.lock` with the source. On another development machine, use `npm ci --ignore-scripts`, then `pi-pocket plugin build . --locked`. The extra lock hashes the consumed dependency files and manifests, esbuild's JS entry and npm's lock when present. Your source stays editable. A mismatch stops replacement of generated files. To change dependencies, move the old build lock aside, run `build . --lock` and review the diff. This is a reproducibility check **after** compilation, not protection against a malicious compiler or project. Use a trusted local esbuild. Build reads at most 4,096 graph inputs and 128 MiB. It reports the packages, output sizes and largest companion. Use literal `new URL("./palette.json", import.meta.url)` for a separate fetchable JSON asset; a normal JSON import inlines data.

**Use your own tools.** A workspace, Rollup, another compiler or a hand-written release can produce the same files. Skip `plugin build`. Give `check` or `test` a folder to pack, or give it a prebuilt tarball with `--archive` to skip npm pack too:

```sh
pi-pocket plugin check . --archive ../poster.tgz
pi-pocket plugin test . --archive ../poster.tgz --browser
pi-pocket plugin test . --archive ../next.tgz --from ../poster.tgz --browser
```

The test file still comes from the folder. The runner checks the exact archive, prints its SHA-512 and exercises [update and Undo](#try-an-npm-update-and-undo) with `--from`. Export `removed({ request, provider, peer })` to test removal after the trial (after Undo with `--from`). The runner checks that the installed files, receipt and registrations are gone before it calls you. This all runs in the disposable app. It grants no approval to install on a live server. A single-file client without a server bundle can still use `web.client("my-title.js", { access: "owner" })` but cannot use relative imports.

**npm size limits** count bytes, not characters:

- **Standard:** 2 MiB (2,097,152 bytes) installed; 4 MiB expanded tar, including headers and padding. Browser scripts share what remains after the other installed files. For example, if the server and assets use 128 KiB, browser code can use 1,920 KiB. Splitting a bundle does not increase the budget.
- **Large browser bundle:** set `"browser": "large"` inside `piPocket` in `package.json` for up to 8 MiB installed, 16 MiB expanded tar and 4 MiB per browser code file. Only browser code gets the extra room. All other installed files together must still fit in 2 MiB. The [Gallery](reference/limits.md#gallery) has no large tier.
- **Standard and large:** at most 4 MiB compressed (`.tgz`), 60 files in the archive and 50 installed. Each file can use 512 KiB (524,288 bytes), except browser code: `.js` or `.mjs` in a literal `web.client` entry or its folder, or `.wasm` in that folder.
- **Application:** set `"browser": "application"` inside `piPocket` for up to 24 MiB installed, 16 MiB compressed, 32 MiB expanded, 266 files in the archive and 256 installed. Only a declared client gets the extra budget. Browser JavaScript files can use 4 MiB each and browser-only images, `.woff2`, JSON and WebAssembly 8 MiB each. CSS keeps the 512 KiB file limit. Keep the files outside the browser budget, including server imports, within 50 files and 2 MiB together. Neither Gallery nor a package without the opt-in gets these allowances.
- **All tiers:** server code (including shared imports and the optional server bundle) and files outside the live folder keep the 512 KiB file limit.

For WebAssembly, ship a valid version 1 module and fetch it with `new URL("./image.wasm", import.meta.url)` from a browser module in the same folder. Pi Pocket checks the binary without running it. The app serves it as `application/wasm` to the same users as the client. The app permits WebAssembly compilation, not JavaScript `eval`.

Before you approve an npm install or update, the terminal and chat show the server bundle size if present, browser bytes, any larger tier, signs of WebAssembly or workers, and who can use the browser module and routes. Check any wider access. The preview uses the files it checked, not an author's description. A different release or different bytes need a fresh preview.

Both the installer and the author check parse code without evaluating it. They check static imports, re-exports, literal dynamic imports, `require()` calls and literal `web.client` entries. Missing files, external module URLs, unknown bare imports and computed imports fail. Browser imports must be inside the served folder or in Pi Pocket's browser import map. For a worker, use `new Worker(new URL("./worker.js", import.meta.url), { type: "module" })` in a folder. Bundle its scripts instead of calling `importScripts()`.

In browser JavaScript, comments and strings that show example imports do not load files. A direct `require("fs")` in a branch like `if (false)` or `!1 && require("fs")` cannot run and is ignored. This exception does not cover computed names, dynamic imports or tests of globals like `typeof module`. If a browser `require()` may run, the error gives its file, line and column. Choose the library's browser ES module and remove Node fallbacks when you build.

These checks do not prove safety. They do not follow aliases, evaluate generated code, type-check unmarked JavaScript, or predict what approved code can read, start or fetch. Read the output, including bundled code. The host does not run npm, install libraries or run lifecycle scripts to acquire a release.

### Test a service and its consumer

Give the consumer's project first. For each required extension, give **a local project folder or a `.tgz` file**. You can mix them on one command. In a copy of `docs/extensions/npm`, try the first command. If you have the table publisher's release archive instead of the source folder, use the second:

```sh
pi-pocket plugin test chart table --browser --pack chart.tgz
pi-pocket plugin test chart ./orchard-table-1.0.0.tgz --pack chart.tgz
```

Use a new output name for each run. `plugin check` accepts the same peers without running their code. Get a trusted archive from the publisher and verify it before testing. For a package on public npm, you can download an exact release separately with `npm pack @publisher/name@1.0.0 --ignore-scripts`. A regular package folder you already have, such as `./node_modules/@publisher/name`, also works as a local project. A live drop-in, a receipt or a link is not a package. The runner never searches an installed profile or downloads missing peers.

The [table](npm/table/fruit-table.ts) publishes [its types](npm/table/contract.d.ts) through [package.json](npm/table/package.json) as `exports["./contract"].types` and declares `piPocket.contract` with the capability and its exact version. The [chart](npm/chart/fruit-chart.ts) imports only `Table` from `@orchard/table/contract`. Its [manifest](npm/chart/package.json) declares the package and service versions it can use:

```json
{
    "module": "fruit-chart",
    "api": 2,
    "requires": {
        "@orchard/table": {
            "version": "^1.0.0",
            "contract": { "capability": "fruit-table", "version": "^1.0.0" }
        }
    }
}
```

A string such as `"@orchard/table": "^1.0.0"` requires that package. Add a contract only when another provider of that service is acceptable. Neither form grants access. Look up the service on every call with `web.use<Table>("cap:fruit-table")` and pass the original request. A provider can go away.

The command packs project folders and reads supplied archives as-is. It checks each archive with the installer's rules. Supply one compatible version of each required peer, including any peers it needs. The type check uses the public export from the packed table, not a private source file. Change `table.counts(request)` to `table.counts(42)`: `pi-pocket plugin check chart table` fails before either module loads. Restore the call to run the [paired test](npm/chart/plugin.test.mjs). It checks that a guest cannot add a row. The owner adds two plums and sees `plum ▇▇`. The chart reads authorized rows through the service and stores no copy. Only the chart goes into `chart.tgz`. The examples are not public releases.

With `--browser`, the owner opens the [table panel](npm/table/fruit-table.js) and a guest opens the [chart panel](npm/chart/fruit-chart.js) in the same session. The owner shares one plum through `pocket.shareRecord`, then revokes it. The guest sees one bar appear and disappear without refreshing. Both panels subscribe with `pocket.onRecords` before reading and stop on unmount. The table watches its own `fruit` collection. The chart watches `module: "cap:fruit-table"` and reads again through its own route. The server test separately uses owner-only routes for programmatic [grants and revocation](records.md#share-individual-rows). A Share button alone needs no such routes.

### Switch providers without changing the reader

The table declares `"contract": { "capability": "fruit-table", "version": "1.0.0" }` in `piPocket` and calls `web.provide(table, { capability: "fruit-table" })`. The chart uses that capability instead of a module name. To require a particular module instead, use `"name": "fruit-table"` in both contracts, `web.provide(table)`, and `"fruit-table"` without `cap:` in both lookups.

For example, `@market/sql` can ship `orchard-sql.ts` with the same capability, the same `fruit` collection and its own `./contract` type export. Try `pi-pocket plugin test chart table`, then `pi-pocket plugin test chart orchard-sql`. The reader and its test stay the same. The isolated type check resolves only `@orchard/table/contract` to the selected provider's packed declaration. This does not install or run an alias for the package.

Turn off `fruit-table.ts` and turn on `orchard-sql.ts`. A local provider can instead put the same exact contract in `orchard-sql.contract.json` beside its code. Install and update checks for the reader need **one** live provider with a matching declaration. At runtime the [first live provider and fallback](reference/web.md#provide) still apply. Switching moves no data, grants or npm ownership. A `name` contract still needs that module, even if a capability has the same spelling.

### Try an npm update and Undo

Keep a previous release, change the project and increase its version in `package.json`. Use the same npm name and `piPocket.module`:

```sh
pi-pocket plugin test my-title --from my-title.tgz --pack my-title-next.tgz
```

The runner uses the npm installer in **one disposable app**. Its only releases are the archives you give it and the projects it just packed. If either version requires peers, give them after the project as above. The same peers must work with both releases.

The current project's [server test](authoring.md#the-test-contract) runs 3 times:

1. `before`: the previous release runs. Write a sample record here.
2. `current`: the staged update runs. Check the old record and write another one. `--browser` checks this phase only.
3. `restored`: staged Undo puts back the previous files and npm receipt. Check that the old code can still read both records.

**Undo does not restore data or reverse direct effects.** Read both releases, the peers and the test before you run them. If setup fails, the runner checks the earlier release still running. If a test fails after the update, the runner still tries Undo. The host can refuse Undo, for example after a write that [needs newer code](records.md#add-a-field). A failed trial exits nonzero and writes no pack.
