# Modules, loading, and errors

A module is one file that Pi Pocket loads. This page tells what the file must be, and how Pi Pocket loads it, loads it again, and reports its errors. For the default export and what it returns, see [A module](../extensions.md#a-module).

## The file

- **TypeScript that Node runs as it is.** Use only erasable syntax: no `enum`, no `namespace`, and no constructor parameter properties. Give a local import its file ending.
- **Packages by name.** Import `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-mcp` (Pi's MCP client), and the other packages of Pi Pocket by name. Pi Pocket resolves a package that a drop-in does not have of its own from its own packages, so a drop-in gets the same modules that the server runs. This needs no link: it also works where the system refuses links. A package in the drop-in's own `node_modules` folder comes first. Where links work, the drop-in folder also has a `node_modules` link to Pi Pocket's packages, for tools that read the folder.
- **A name of its own.** The file name must be different from the name of each built-in module. For example, Pi Pocket does not load a drop-in named `browser.ts`. Give each extension and tool in it a name with a prefix of your own, for example `my-words` and `my_word_count`. Pi Pocket does not load a module that takes a name that Pi Pocket keeps (such as `pocket-…`, or a built-in tool's), or a name that another module has. See [Names](reference/names.md).
- **A description.** Start the file with a `/** … */` comment. Its first sentence says what the module does. The Extensions sheet shows it.

Files that start with `_`, or end in `.test.ts`, are not modules. Use them for helpers and tests. For example, `clock.ts` can import `./clock/format.ts`, or `./_format.ts` to share the code with another drop-in. These helpers [load again when you edit them](#loading-it-again).

To change a shipped module itself, use [a draft](customize.md#edit-a-shipped-module), not a drop-in of the same name. A draft never loads on save. An approved revision keeps the module's identity, data and switch.

## Turning it on and off

Open **Tools → Extensions → Installed**. Select a name to inspect it: the [desktop library](../../site/shots/extensions-desktop.webp) shows its details beside the list. On a phone, the [library](../../site/shots/extensions-phone-list.webp) and [inspector](../../site/shots/extensions-phone-detail.webp) share one screen. **Back to Installed** returns to the same place.

- A drop-in appears in Installed when its file is there. It is off.
- When the owner turns it on, Pi Pocket loads it.
- When the owner turns it off, Pi Pocket removes all that it installed, its routes and browser module too. If enabled [npm extensions](npm.md) require it, the switch names them first. Choose **Keep it on** or **Turn off**. The other extensions stay on.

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
- For a **drop-in**, saving an imported server helper also reloads the drop-ins that use it and are on. Use relative ES imports (`./` or `../`) of `.ts` or `.js` files in the module's own folder, or of `_` helpers with those endings beside the module. The folder can also have `.mts` and `.mjs` helpers. This includes imports from those helpers. A `.js` file that the server imports and the browser module serves, such as `clock/format.js` or `clock.js`, waits for the server reload too. Use ES module syntax: a CommonJS file does not get this reload. A missing file can be put back in the same folder. If the folder itself went, save the module again too.
- Each load gets its own copy of the helpers, even when 2 modules import the same file. Keep lasting state in documents. Do not start work at the top level of a helper: start it in the module and register a [cleanup](cleanups.md).
- For a new drop-in, [versioned records](records.md) give a conversation a list. The host checks that later code can use it before the module goes live, even after a restart.
- A new version of your own drop-in can add fields to records that it stores, and an older version can still rebuild those records. For records with ids that are never used again, not names such as tags, the optional [record-fields helper](../../contrib/record-fields/README.md) keeps the new fields beside them.
- Packages, links, tests, declarations, hidden folders, files elsewhere, and helpers of built-in modules are not part of this reload. A change to one can still need a restart.
- A tool call that runs at that time finishes with the old version. The next call uses the new version.
- When you save a file of the browser module, the tabs load its new version ([Browser modules](browser-modules.md)).
- The server's part and the browser module go live together. When you save both, tabs keep the old browser module until the new server's part loads. Then both change in one step.
- Each load of the server's part also gives the browser module a new address, so the tabs load it again and ask its routes again. Other modules do not load again.
- For several files, ask Pi to [begin a draft](customize.md#change-several-files-as-one) before writing. Apply tries them together. Direct saves are separate: a browser module that you save alone goes live at once. If a later server save does not load, that new browser module stays with the old routes.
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
- When an edit does not load, the previous version continues to run, with its routes and browser module. An edit of the browser module that you saved with it, or that you save after it, waits until the module loads. A page that opens in the meantime also gets the previous browser module. A restart of the server does not keep it: then only the files on disk count.

## Deprecated members

A member of the API that will go is marked **Deprecated** in the reference and in `types/pocket.d.ts`, with what to use instead, and when it goes. Nothing is deprecated now. The first release that deprecates a public member also adds a warning that the owner sees when a module uses it. [API stability](policies/api-stability.md) gives the rules: what is public, what is a breaking change, and how long a deprecated member stays.

## Restarts

A restart installs again each module that is on. Work that the module's tasks did not finish continues when the module is installed.
