# File viewers

A [browser module](browser-modules.md) can offer a different way to read a file. For example, show a CSV as a table where the file opens, in the Files panel or in a sheet. The app still finds the file, checks access and draws the toolbar. There is no new route.

[`pocket.fileViewer`](reference/pocket.md#fileviewer) is experimental since 1.0.0. On an older app, check for it first.

## Try the table

1. Read [table-viewer.ts](../examples/table-viewer/table-viewer.ts) and [table-viewer.js](../examples/table-viewer/table-viewer.js). Copy both files into `extensions/` in a [test copy](testing.md). The server file registers only the browser file, for the owner.
2. Turn on the module in **Tools → Extensions → Installed**. Open a `.csv` or `.tsv` file. The app still shows **Source**.
3. Choose **Table** in the file's toolbar. The first row heads the columns. Quoted fields can contain separators, line breaks and doubled quotes. The table shows complete rows only, up to 2,000 cells. If it cannot draw a table, the source shows instead.
4. Open another file of the same type. The choice stays for this person in this browser, even across a reload or a change of layout. Choose **Source** to go back. The choices for CSV and TSV are separate.

The example works on the preview alone. It never asks for a download, runs a formula or reads a cell as HTML.

## Offer a viewer

In the browser module's default export, register a component:

```js
pocket.fileViewer?.({
    id: "table",
    title: "Table",
    extensions: ["csv", "tsv"],
    reads: "text",
    component: Table,
});
```

Use a short title and a stable `id`. Only the last extension of the file's name counts, without its dot and ignoring case. A name like `.env` has no extension. Folders and non-regular files get no viewer.

- `reads: "text"` offers the viewer only when the app read the file as text. That includes Markdown and HTML.
- `reads: "bytes"` also offers it for images and binary files. It does **not** start a download.
- Text, Markdown, HTML and images open in the app's own view until the person chooses yours. Where there is a **Preview**, the picker includes both **Preview** and **Source**. An HTML preview does not run scripts by itself.
- A link to a line, such as `report.csv:42`, opens the source at that line if it is in the preview. This does not change the saved choice.
- For a binary file the app has no preview. It uses the chosen viewer if available, then the first matching viewer in module order. With none, it says “Binary file.”

Turning a module off does not forget a choice. The viewer can return when the module does. In [safe mode](browser-modules.md#safe-mode), no browser module loads.

## Draw the file

The component gets [`{ pocket, file, bytes, BuiltIn }`](reference/pocket.md#fileviewerprops). `file` is a frozen copy with `name`, `path`, `size` in bytes if known, `line` if requested, `text` and `truncated`. A new read gives a new object. You can use `[file]` as the dependency of `pocket.useMemo`.

`file.text` is the text preview (at most the first 512 KiB), or `null` for an image or binary file. If `file.truncated` is true, the preview can end inside a character or a record. Make that clear. Bound the number of elements you draw even for a small file.

Return `` pocket.html`<${BuiltIn} />` `` for a format you cannot read. If your component throws while drawing, the app shows its own view and reports the failure. Catch errors in event handlers yourself.

### Read the whole file only when needed

If the preview is not enough, let the person ask for the whole file. Call `await bytes()` from that action, not on each draw. It returns an `ArrayBuffer` through the usual download route. The server checks the person's right to steer and access to this file again. A file can change between the preview and the download.

- The viewer refuses more than 25 MiB. The toolbar's **Download** still works for larger files.
- A request can fail or be cancelled when the file or viewer changes or closes. Discard late results. Revoke any object URL you made when it is no longer in use.
- Treat names and contents as untrusted data. Draw text with `pocket.html` substitutions, not raw HTML. Do not run file contents, fetch other paths or send data to another site. A [browser module](policies/security-model.md#s2-a-browser-module-runs-with-the-rights-of-the-person-whose-tab-loads-it) runs in the person's own page.
- The page permits `blob:` for images and media, not for frames. It permits WebAssembly compilation but not JavaScript `eval`. A viewer does not change these rules.
