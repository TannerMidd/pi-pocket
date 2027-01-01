# Build a plugin outside the app

Start in your own project directory, **outside the live extensions folder**. Use the installed `pi-pocket` command, or `node <pi-pocket>/bin/pi-pocket.js`. No checkout, app sign-in or running server is needed.

**For npm**, put `npm` and TypeScript (`tsc`) on your development machine's `PATH`. Give the package its own name, then test and pack it in one step:

```sh
pi-pocket plugin new my-title --npm @example/my-title
pi-pocket plugin test my-title --browser --pack my-title.tgz
```

[The npm workflow](npm.md#publish-an-ordinary-drop-in) checks the real archive, including its manifest and types. Use `pi-pocket plugin check my-title` for those checks alone. Skip `--browser` to test just the server. [Test two extensions together](npm.md#test-a-service-and-its-consumer) by giving the consumer's folder first.

**For a browser build**, add `--bundle` to `new … --npm …` above. This puts your editable client in `src/`. In the project, run `npm install --ignore-scripts` once, then `pi-pocket plugin build .` before `check` or `test`. Only `build` loads your local esbuild, with your rights. [Bundle libraries, CSS, fonts, WebAssembly and module workers](npm.md#bundle-a-browser-library), or keep your own bundler. [Build an application](npm.md#build-an-application) adds a server ESM library, locked builds and checks of prebuilt archives.

**For a local drop-in or Gallery**, omit `--npm`. No package tools are needed:

```sh
pi-pocket plugin new my-title
pi-pocket plugin check my-title
pi-pocket plugin test my-title --browser --pack first
```

This makes an owner-only **Show latest session title** action. The [server](../examples/plugin-starter/last-title.ts) reads the sessions the requester can see. The [browser](../examples/plugin-starter/last-title.js) asks its route for the latest title. The [test](../examples/plugin-starter/plugin.test.mjs) checks the answer and a guest's refusal, presses the shortcut in headless Chromium and waits for the notice.

- **`new`** needs a new folder with a [Gallery name](reference/names.md#gallery-entries). `tsconfig.json` points the editor at this installation's public types and packages. The paths are machine-local, so Git ignores that file. If you have TypeScript, use `tsc -p my-title` for the server.
- **`check`** reads files only. It checks one `.ts` drop-in, its browser file and its own subfolder with Gallery's file and import rules, syntax and literal API versions. It lists literal server service lookups and possible network, key, program and file use. A scan can miss dynamic code and report false positives. It does not check types, grant permissions or prove safety.
- **The manifest.** `new` also writes `my-title/pocket.json`, the [manifest](model.md#1-module) that the owner's card is drawn from. `check` checks its keys and prints it. For a module with no manifest, `check` prints the one that its beta 4 literals give (`pocketApi`, `web.client`, `web.agentFacet`, `web.use`), so you can save it there. An npm package keeps the manifest in `package.json` as `piPocket`.
- **`test` runs code with your rights.** Read the plugin, any previous pack and the test first. The [throwaway runner](testing.md#try-it-on-a-throwaway-copy) uses a temporary home, data and Pi folder, one scripted session called `Water schedule`, and a loopback server. No code runs on the live app. This is not a sandbox. Omit `--browser` for server tests only. `--browser` needs Chromium (`PI_POCKET_BROWSER` can name it).
- **`--pack first`** writes a new folder only after the checks you requested pass. It contains the exact module files tested and a [Gallery draft](reference/gallery-entry.md) in `entry.json`: sizes, SHA-256 hashes, API version and actual registrations. Check it with `pi-pocket plugin check first`. The author, version and repository fields are placeholders. A draft is not a published entry, a signature or an installer.

## Change a Gallery pack and go back

Change `Latest:` to `Most recent:` in both `my-title.js` and `plugin.test.mjs`. Then run:

```sh
pi-pocket plugin test my-title --from first --browser --pack second
```

`--from` checks the earlier pack against its draft, loads it, tries the current files and puts the earlier files back, **all in one disposable server**. The current project's server test runs at `before`, `current` and `restored`. Browser checks cover `current` only. The runner restores the earlier code even if the update fails. It does not undo data writes. A failed check exits nonzero and does not create a pack.

Try a failure: add `throw new Error("broken update");` inside `setup` in `my-title.ts`. Repeat with `--pack third`: expect `broken update`, a passing `restored` test, and no `third`. Remove the throw. For a file-only failure, add `import "missing-package";` and run `check`. Use a [public server import](reference/types.md#server-imports) or a relative file under `my-title/` instead. Do not import Pi Pocket's private code.

## The test contract

`plugin.test.mjs` stays outside the pack. Export a default function (async is fine). Throw or use `node:assert/strict` to fail. It receives:

- `request(path, { as, method, body })`: a relative path of **your module**, a trial user (`"owner"` by default, `"guest"`, `"guest2"` or `"viewer"`), an HTTP method (`"GET"` by default) and an optional JSON body. It answers `{ status, data }` for [JSON routes](routes.md), including error statuses. No token or app object is passed to your test.
- `userIds`: the account IDs for those same names, shared by all peers and phases of this trial. The 2 guests have the same role but different IDs. In the [chart test](npm/chart/plugin.test.mjs), the owner picks `userIds.guest` from the table's recipients and shares 1 of 2 rows. `{ as: "guest" }` sees `plum ▇`, `{ as: "guest2" }` sees no bars, and revoking the grant clears the first guest's chart too.
- `declares`: a copy of [what the module registered](reference/gallery-entry.md#what-an-entry-declares). `phase` is `"current"` unless testing an update as above.
- `provider(name)`: the name of the current server service provider, or `undefined`. An optional peer can be absent. For a required one, assert `assert.ok(provider("cap:formatter"), "Needs a formatter")`. [Discovery](reference/web.md#provide) never gives access.
- `sessionId`: the scripted session. `peer(packageName)` returns `{ request }` for a supplied npm peer or `undefined`. These requests use the same trial users and [route access checks](routes.md#who-may-use-it) as `request`.

With `--browser`, the optional named export `browser` runs after the owner's registration and view checks. It gets the same helpers as the server test, plus `press("Alt+Shift+J")`, `click({ label: "…" })` and `waitFor({ text: "…" })` in the owner's tab. Assert the boolean from `waitFor`; a registered action alone does not prove that it works.

### Test sharing in Chromium

`await as("guest")` opens a tab for the same account as `request(path, { as: "guest" })`. Use `"owner"`, `"guest"`, `"guest2"` or `"viewer"`. Each has separate cookies and storage. Asking again returns the same tab. Its `available` is false if the server did not offer this person your browser module. No extra tab opens unless you ask.

```js
export async function browser({ as, press, click, waitFor }) {
    const reader = await as("guest");

    await reader.press("Alt+Shift+B");
    assert.ok(await reader.waitFor({ text: "No books shared yet" }));
    await press("Alt+Shift+B");
    assert.ok(await waitFor({ text: "The Secret Garden" }));
    await click({ label: "Share The Secret Garden" });
    assert.ok(await waitFor({ text: "Share with" }));
    await press("Tab"); // Close
    await press("Tab"); // Share with
    await press("g"); // Guest
    await click({ label: "Share" });
    assert.ok(await reader.waitFor({ text: "The Secret Garden" }));
    await click({ label: "Revoke access for Guest" });
    assert.ok(await reader.waitFor({ text: "No books shared yet" }));
}
```

Run `pi-pocket plugin test docs/examples/plugin-sharing --browser` from the Pi Pocket folder. The [complete test](../examples/plugin-sharing/plugin.test.mjs) opens the [reading list](../examples/plugin-sharing/book-club.js) in each tab. The owner uses the [host sharing sheet](records.md#share-individual-rows). The test checks the [server's grant](../examples/plugin-sharing/book-club.ts) against `userIds.guest`, confirms the second guest sees nothing, then revokes access. The first guest stays on the page. `pocket.onRecords` triggers a fresh read on grant and revoke. The test checks both the empty state and that the old title is gone (`timeoutMs: 0` checks once). Revocation cannot recall an earlier response.

Nothing here installs or turns on a plugin for anyone. For distribution, [publish to npm](npm.md#publish-an-ordinary-drop-in) or [share in the Gallery](publishing.md#sharing-yours). The owner still decides what to install, enable and update.
