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

[Build and check the files](authoring.md) in your own project. Add `piPocket` to **package.json**, not a second manifest. For example, a chart from another publisher:

```json
{
    "name": "@terrace/chart",
    "version": "1.0.0",
    "type": "module",
    "files": ["fruit-chart.ts"],
    "devDependencies": { "@orchard/table": "1.0.0" },
    "piPocket": {
        "module": "fruit-chart",
        "api": 2,
        "requires": { "@orchard/table": "^1.0.0" }
    }
}
```

`module` is the [drop-in name](reference/names.md#gallery-entries), without `.ts`. `api` matches `export const pocketApi`. Optional `requires` maps required **extension packages** to npm version ranges. It does not import their code, set a load order, or grant access. Look up the service on every call: its provider can go away.

The [table](npm/table/fruit-table.ts) publishes its own [contract](npm/table/contract.d.ts) through [package.json](npm/table/package.json). The [chart](npm/chart/fruit-chart.ts) imports only that type at development time. It reads counts through `web.use("fruit-table")` as the requesting owner. Two `plum` rows produce `plum ▇▇`. When the table is off the chart asks for it. Removing the chart leaves both rows with the table. These packages are source examples, not public releases.

Use the `files` list for the drop-in's `.ts`, optional `.js` or `.mjs` and its own folder. An optional `contract.d.ts` is for other authors, not for the live folder. README, license and changelog files stay out too. Use regular files with [gallery paths and limits](reference/gallery-entry.md). No links, extra entry points, `node_modules` or tar extensions. Use [public imports](reference/types.md#server-imports). Runtime npm dependencies and library peers must already be provided by Pi Pocket. Put build tools and type-only dependencies in `devDependencies`. No lifecycle script runs during acquisition or installation.

Check the contents with `npm pack --ignore-scripts --dry-run`, then publish the package through your normal npm process. No gallery entry or custom installer is needed. Pi Pocket reads public releases over HTTPS from `registry.npmjs.org` and verifies SHA-512 before reading the archive. It does not read `.npmrc`, use registry credentials, or accept a URL, Git repository or local path as a package name.
