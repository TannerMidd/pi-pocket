# Modules, loading, and errors

A module is one file that Pi Pocket loads. This page tells what the file must be, and how Pi Pocket loads it, loads it again, and reports its errors. For the default export and what it returns, see [A module](../extensions.md#a-module).

## The file

- **TypeScript that Node runs as it is.** Use only erasable syntax: no `enum`, no `namespace`, and no constructor parameter properties. A local import ends in `.ts`.
- **Packages by name.** Import `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-mcp` (Pi's MCP client), and the other packages of Pi Pocket by name. Pi Pocket resolves a package that a drop-in does not have of its own from its own packages, so a drop-in gets the same modules that the server runs. This needs no link: it also works where the system refuses links. A package in the drop-in's own `node_modules` folder comes first. Where links work, the drop-in folder also has a `node_modules` link to Pi Pocket's packages, for tools that read the folder.
- **A name of its own.** The file name must be different from the name of each built-in module. For example, Pi Pocket does not load a drop-in named `browser.ts`. Give each extension and tool in it a name with a prefix of your own, for example `my-words` and `my_word_count`. Pi Pocket does not load a module that takes a name that Pi Pocket keeps (such as `pocket-…`, or a built-in tool's), or a name that another module has. See [Names](reference/names.md).
- **A description.** Start the file with a `/** … */` comment. Its first sentence says what the module does. The Extensions sheet shows it.

Files that start with `_`, or end in `.test.ts`, are not modules. Use them for helpers and tests. For example, `clock.ts` can import `./clock/format.ts`, or `./_format.ts` to share the code with another drop-in. These helpers [load again when you edit them](#loading-it-again).

## Turning it on and off

Open **Tools → Extensions → Installed**. Select a name to inspect it: the [desktop library](../../site/shots/extensions-desktop.webp) shows its details beside the list. On a phone, the [library](../../site/shots/extensions-phone-list.webp) and [inspector](../../site/shots/extensions-phone-detail.webp) share one screen. **Back to Installed** returns to the same place.

- A drop-in appears in Installed when its file is there. It is off.
- When the owner turns it on, Pi Pocket loads it.
- When the owner turns it off, Pi Pocket removes all that it installed, its routes and browser module too.

An agent cannot turn on a drop-in by itself. For a change that the owner asked for, call `apply_customization`: the owner allows it with 1 tap in the conversation ([Changing the app with Pi](customize.md#3-show-it-in-the-app)). Else, the owner turns it on in **Tools → Extensions → Installed**.

## Extensions for PiP

PiP, the owner's assistant, runs with a fixed set of Pi Pocket's own extensions. The extensions of other modules do not go to PiP's conversation. A module can send its extensions to PiP too:

```typescript
export const pip = true;
```

- The module's extensions go to every other session as before, and also to PiP's conversation. They come after PiP's own.
- The owner's on and off apply as for each module. While the module is off, PiP does not have its extensions. When the owner turns it on, each PiP gets them a moment later, with no restart.
- A new version without `pip = true` takes them out of PiP again.
- PiP still goes without `bash`, `write`, and `edit`, and Lancet Guard checks the module's tool calls in PiP as it does elsewhere.
- An extension with an `afterRun` hook cannot go to PiP: Pi Pocket does not load such a module. PiP's runs must end in the commit that settles their inputs.
- `pip` must be `true` or `false`. Pi Pocket does not load a module with another value.
- Once the module is loaded, the Extensions sheet says it in the module's technical details: "Its extensions run in PiP too."

PiP works for one person, as that person. Give it only tools that suit an assistant: PiP hands hands-on work to sessions. A tool's result in PiP is left out of PiP's own summaries when its context is compacted, as all text from outside is.

`pip` came in 0.33.0, and is experimental. An older Pi Pocket ignores it: the module loads, but PiP does not get its extensions.

## Loading it again

- When you save a module that is on, Pi Pocket loads it again a moment later ([limits](reference/limits.md#loading)).
- For a **drop-in**, saving an imported server helper also reloads the drop-ins that use it and are on. Use relative ES imports (`./` or `../`) of `.ts` files in the module's own folder, or of `_` files beside the module. This includes imports from those helpers. A missing file can be put back in the same folder. If the folder itself went, save the module again too.
- Each load gets its own copy of the helpers, even when 2 modules import the same file. Keep lasting state in documents. Do not start work at the top level of a helper: start it in the module and register a [cleanup](cleanups.md).
- Packages, links, tests, declarations, hidden folders, files elsewhere, and helpers of built-in modules are not part of this reload. A change to one can still need a restart.
- A tool call that runs at that time finishes with the old version. The next call uses the new version.
- When you save a file of the browser module, the tabs load its new version ([Browser modules](browser-modules.md)).
- The latest choice and the latest version win. A load can wait, at the top level of the module or in an `async` default export. When the owner turns the module off, removes it, or saves it again during that wait, the load installs nothing when it ends. Pi Pocket does not report a failure of that load.
- Some editors remove a file for a moment when they save it. This does not remove the module: Pi Pocket removes a module only when its file is still gone a moment later.

## Time limits

- A load has a time limit ([limits](reference/limits.md#loading)): the import, and an `async` default export. A load that takes longer fails.
- When the server starts, all the modules share one time limit. After it, each module has a short limit of its own. So modules that hang delay the start, but not by the full limit for each module.
- Pi Pocket does not stop a load that fails this way. What it started, such as a timer or a connection, continues until the server restarts, but nothing that it registers counts.

Do slow work after the module loads, not while it loads.

## Errors

- When a module does not load (a syntax error, or an error that it throws while it sets up), Pi Pocket tells the owner. The Extensions sheet shows the error. A notice also shows it, when the module failed at the server's start or after an edit.
- Other people see only that the module failed. The error can name the server's folders, or quote a model provider.
- When an edit does not load, the previous version continues to run, with its routes and browser module.

## Deprecated members

A member of the API that will go is marked **Deprecated** in the reference and in `types/pocket.d.ts`, with what to use instead, and when it goes. Nothing is deprecated now. The first release that deprecates a public member also adds a warning that the owner sees when a module uses it. [API stability](policies/api-stability.md) gives the rules: what is public, what is a breaking change, and how long a deprecated member stays.

## Restarts

A restart installs again each module that is on. Work that the module's tasks did not finish continues when the module is installed.
