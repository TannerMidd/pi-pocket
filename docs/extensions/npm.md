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

Under **Tools → Extensions → Installed**, use the ordinary switch to turn it off or on. The source line shows its npm version and requirements. Updates are never automatic. Ask Pi to undo the last staged installation or update to restore the files, not stored data. Removal turns it off and removes its files, not its records or any other extension. The receipt `<module>.npm.json` is part of the same change. Keep your own edits under another name: npm updates and removal stop if files differ from the installed version.

## Publish an ordinary drop-in

In your development folder, with `npm` and TypeScript (`tsc`) on `PATH`:

```sh
pi-pocket plugin new my-title --npm @example/my-title
pi-pocket plugin test my-title --browser --pack my-title.tgz
```

Use your own publisher name. This [starter](authoring.md) shows the latest session title to the owner. **Test runs your code, the supplied peers and the test file with your rights**, in a temporary app, not a sandbox. It checks the owner's route and the guest's refusal. With Chromium, `--browser` also runs the action. Only a passing test writes the exact checked archive to a new file. Review it before publishing through your usual npm process.

For checks without loading the extension, run `pi-pocket plugin check my-title`. A `piPocket` object in `package.json` selects npm mode. Both commands run local `npm pack` offline with scripts disabled, apply the installer's archive and import rules, then run `tsc` on the packed TypeScript and JavaScript marked `// @ts-check`. They use Pi Pocket's public types, not a project tsconfig. They do not build, publish or install dependencies. Build generated files first.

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
- Use regular files within [Gallery limits](reference/limits.md#gallery). No links, extra entry points, `node_modules` or tar extensions. README, license, notices, changelog and `contract.d.ts` stay out of the live folder.
- Use [public server imports](reference/types.md#server-imports). Runtime library dependencies, including optional and peer dependencies, must already be supplied by Pi Pocket. Put build tools and type-only packages in `devDependencies`.

### Bundle a browser library

Use your own build tool on the author machine. For example, with esbuild on your path, import a library from your browser source and run this inside the project:

```sh
esbuild src/client.js --bundle --platform=browser --format=esm --outfile=my-title.js
pi-pocket plugin test . --browser --pack ../my-title.tgz
```

Ship the output, not the build tools. Keep required licenses and notices. One file can contain the entire library. A folder can also contain local chunks. Both the installer and the author check parse code without evaluating it. They check static imports, re-exports, literal dynamic imports, direct `require()` calls and literal `web.client` entries. Missing files, external module URLs, unknown bare imports, computed imports and browser `require()` fail. Browser imports must be inside the served folder or in Pi Pocket's browser import map. For a worker, use `new Worker(new URL("./worker.js", import.meta.url), { type: "module" })` in a folder. Bundle its scripts instead of calling `importScripts()`.

These checks do not prove safety. They do not follow aliases, evaluate generated code, type-check unmarked JavaScript, or predict what approved code can read, start or fetch. Read the output, including bundled code. The host does not run npm, install libraries or run lifecycle scripts to acquire a release.

### Test a service and its consumer

In a copy of `docs/extensions/npm`, give the consumer first and the required peer folders after it:

```sh
pi-pocket plugin test chart table --pack chart.tgz
```

The [table](npm/table/fruit-table.ts) publishes [its types](npm/table/contract.d.ts) through [package.json](npm/table/package.json) as `exports["./contract"].types` and declares `piPocket.contract` with the service's module name and exact version. The [chart](npm/chart/fruit-chart.ts) imports only `Table` from `@orchard/table/contract`. Its [manifest](npm/chart/package.json) declares the package and service versions it can use:

```json
{
    "module": "fruit-chart",
    "api": 2,
    "requires": {
        "@orchard/table": {
            "version": "^1.0.0",
            "contract": { "name": "fruit-table", "version": "^1.0.0" }
        }
    }
}
```

A string such as `"@orchard/table": "^1.0.0"` requires that package. Add a contract only when another provider of that service is acceptable. Neither form grants access. Look up the service on every call with `web.use<Table>("fruit-table")` and pass the original request. A provider can go away.

The command packs both folders. It resolves the public type export from the packed table, not a private source file. Change `table.counts(request)` to `table.counts(42)`: `pi-pocket plugin check chart table` fails before either module loads. Restore the call to run the [paired test](npm/chart/plugin.test.mjs). It checks that a guest cannot add a row. The owner adds two plums and sees `plum ▇▇`. The chart reads authorized rows through the service and stores no copy. Only the chart goes into `chart.tgz`. The examples are not public releases.
