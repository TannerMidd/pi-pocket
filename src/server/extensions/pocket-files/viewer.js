// The file viewer: a file's text, an image, or a folder's entries, in the Files panel and in the file sheet alike. Any
// module can add a viewer for a type of file (the point `pocket-files.viewer`) and a button to the bar over it (the
// point `pocket-files.action`). The app's own buttons there are such contributions too.
import { APPLE, copyText, focusLost } from "./kit.js";
import { extensionOf, formatBytes, isMarkdown, isPage, mentionText, nameOf } from "./paths.js";

/** How many lines of a file show at first: a long file draws the rest on request. */
const FILE_LINES = 3000;
/** Past this many characters, a file shows without colors: coloring it would hold up the page. */
const COLOR_LENGTH = 256 * 1024;

const VIEWERS = "pocket-files.viewer";
const ACTIONS = "pocket-files.action";
const EXTENSION = /^[a-z0-9][a-z0-9_+-]{0,23}$/i;
const READ = ["text", "image", "binary"];

const isList = (value) =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 32 &&
    value.every((each) => typeof each === "string" && EXTENSION.test(each));

/** What a contribution to `pocket-files.viewer` must be. */
export function checkViewer({ keys, data }) {
    if (!isList(keys)) {
        return 'key is 1 to 32 file extensions with no dot, such as "csv"';
    }

    return ["text", "bytes"].includes(data?.reads) || 'data.reads is "text" or "bytes"';
}

/** What a contribution to `pocket-files.action` must be. */
export function checkAction({ data, draws, runs }) {
    if (!draws && !runs) {
        return "give it a component or a run function";
    }

    return (
        data?.extensions === undefined ||
        isList(data.extensions) ||
        'data.extensions is 1 to 32 file extensions with no dot, such as "csv"'
    );
}

/** What a viewer and a button get of a file: a frozen copy, made once for each answer of the server and line. */
const copies = new WeakMap();

function copyOf(file, line) {
    let copy = copies.get(file);

    if (copy === undefined || copy.line !== (line ?? null)) {
        copy = Object.freeze({
            name: nameOf(file.path),
            path: file.path,
            /** Its path from the session's folder, when it is in it. */
            display: file.display ?? file.path,
            kind: file.kind,
            size: file.size ?? null,
            line: line ?? null,
            text: file.kind === "text" ? file.text : null,
            truncated: file.truncated === true,
        });
        copies.set(file, copy);
    }

    return copy;
}

export function createViewer(pocket, kit) {
    const { html, Icon, Loader, Markdown, useEffect, useLayoutEffect, useMemo, useRef, useState } =
        pocket;
    const { files, session, useSession } = kit;

    pocket.definePoint("viewer", { mode: "keyed", title: "File viewer", validate: checkViewer });
    pocket.definePoint("action", { mode: "list", title: "File action", validate: checkAction });

    // ─── The buttons ─────────────────────────────────────────────────────────────────

    const copy = (text) => copyText(text).then(() => pocket.notify("info", "Copied."), kit.failed);

    /** The app's own buttons, in their order. Each draws itself only for the files it can do something with. */
    for (const [id, title, component] of [
        [
            "copy",
            "Copy",
            ({ file }) =>
                file.kind === "text" &&
                html`<button
                    class="icon-button"
                    title="Copy"
                    aria-label="Copy"
                    onClick=${() => copy(file.text)}
                >
                    <${Icon} name="copy" size=${16} />
                </button>`,
        ],
        [
            "download",
            "Download",
            ({ file }) =>
                READ.includes(file.kind) &&
                html`<a
                    class="icon-button"
                    href=${files().url(session().id, file.path, { download: true })}
                    download
                    title="Download"
                    aria-label="Download"
                >
                    <${Icon} name="download" size=${16} />
                </a>`,
        ],
        [
            "mention",
            "Mention",
            ({ file, leave }) =>
                html`<button
                    class="button small"
                    title="Mention it in the message box"
                    onClick=${() => {
                        pocket.insertText(`${mentionText(file.display)} `, {
                            inline: true,
                            mention: true,
                        });
                        leave();
                    }}
                >
                    @ Mention
                </button>`,
        ],
        [
            "reveal",
            "Show in the file manager",
            // For the owner at the server's machine, with a mouse. Ctrl+click (⌘+click) on a path does the same.
            ({ file }) =>
                session().owner &&
                matchMedia("(pointer: fine)").matches &&
                html`<button
                    class="icon-button"
                    title=${`Show in the file manager (${APPLE ? "⌘" : "Ctrl"}+click a path)`}
                    aria-label="Show in the file manager"
                    onClick=${() => kit.revealFile(file.path)}
                >
                    <${Icon} name="folder" size=${16} />
                </button>`,
        ],
    ]) {
        pocket.contribute(ACTIONS, { id, title, component });
    }

    /** The buttons that modules contribute, the app's own first. */
    function Actions({ file, leave }) {
        const extension = extensionOf(file.path);

        return (pocket.usePoint(ACTIONS) ?? [])
            .filter(
                ({ data }) =>
                    data?.extensions === undefined ||
                    data.extensions.some((each) => each.toLowerCase() === extension),
            )
            .map(({ id, title, data, run, Component }) =>
                Component
                    ? html`<${Component} key=${id} file=${file} leave=${leave} />`
                    : html`<button
                          key=${id}
                          class="icon-button"
                          title=${title}
                          aria-label=${title}
                          onClick=${async () => {
                              try {
                                  await run({ file, leave });
                              } catch (error) {
                                  kit.failed(error);
                              }
                          }}
                      >
                          <${Icon} name=${data?.icon ?? "grid"} path=${data?.iconPath} size=${16} />
                      </button>`,
            );
    }

    // ─── One file ────────────────────────────────────────────────────────────────────

    /** A file's lines, numbered, colored when there are colors, the first `FILE_LINES` of them unless `all`. */
    function FileLines({ lines, colored, all, line }) {
        return (all ? lines : lines.slice(0, FILE_LINES)).map(
            (text, index) =>
                html`<div
                    class=${`file-line ${index + 1 === line ? "on" : ""}`}
                    data-line=${index + 1}
                >
                    <span class="ln">${index + 1}</span>
                    <span class="lt">${text === "" ? " " : (colored?.[index] ?? text)}</span>
                </div>`,
        );
    }

    /** What a path that names no file may mean: a line for each file that ends the same way, or the nearest folder. */
    function Absent({ path, line, found, onOpen, onBrowse }) {
        if (found.kind === "missing") {
            const { folder } = found;

            return html`<p class="muted file-absent">
                ${path} is not there.${" "}
                ${
                    folder &&
                    html`<button class="link" onClick=${() => onBrowse(folder.path)}>
                        Browse ${folder.display.split("/").pop() || folder.display}
                    </button>`
                }
            </p>`;
        }

        return html`${
                !found.whole &&
                html`<p class="muted file-absent">
                    ${path} is not there. Files with the same name:
                </p>`
            }
            <div class="file-matches">
                ${found.matches.map((each) => {
                    const name = each.display.split("/").pop();

                    return html`<button
                        key=${each.path}
                        type="button"
                        class="file-match"
                        title=${each.path}
                        onClick=${() => onOpen(each.path, line)}
                    >
                        <span class="file-match-folder">
                            <bdi>${each.display.slice(0, -name.length)}</bdi>
                        </span>
                        <span class="file-match-name">${name}</span>
                    </button>`;
                })}
            </div>
            ${found.more > 0 && html`<p class="muted small">And ${found.more} more.</p>`}`;
    }

    /** A folder outside the tree, to browse in the viewer. */
    function Folder({ file, onOpen }) {
        return html`<div class="group">
            ${file.entries.length === 0 && html`<p class="muted">An empty folder.</p>`}
            ${file.entries.map(
                (entry) =>
                    html`<button
                        class="list-item"
                        onClick=${() => onOpen(`${file.path}/${entry.name}`)}
                    >
                        <span>
                            <span class="file-entry">
                                <${Icon} name=${entry.dir ? "folder" : "file"} size=${15} />
                                ${entry.name} ${entry.dir ? "/" : ""}
                            </span>
                        </span>
                    </button>`,
            )}
            ${
                file.truncated &&
                html`<p class="muted small">Only the first ${file.entries.length} are listed.</p>`
            }
        </div>`;
    }

    /** A page as it looks, and why it can look bare. */
    function PagePreview({ file, name, running }) {
        const { RunPage } = files();
        const browser = session().owner ? pocket.use("browser") : undefined;

        return html`${
                running
                    ? html`<${RunPage} source=${file.text} title=${name} />`
                    : html`<${pocket.HtmlPreview} source=${file.text} title=${name} />`
            }
            <p class="muted small file-note">
                Linked styles, scripts, and images do not load in preview.
                ${
                    browser &&
                    html` <button class="link small" onClick=${() => browser.open(file.path)}>
                        Open it in the browser
                    </button>`
                }
            </p>`;
    }

    /** What the picker over a file offers: the app's own ways to show it, then the modules' viewers. */
    function Picker({ viewers, viewer, source, binary, previewable, preview, onChoose }) {
        return html`<select
            class="button small"
            aria-label="File viewer"
            value=${viewer?.id ?? (preview ? "preview" : "source")}
            onChange=${(event) => onChoose(event.currentTarget.value)}
        >
            ${!binary && html`<option value="source">${source}</option>`}
            ${previewable && html`<option value="preview">Preview</option>`}
            ${viewers.map(({ id, title, module }) => {
                const duplicate =
                    title === source ||
                    title === "Preview" ||
                    viewers.some((other) => other.id !== id && other.title === title);

                return html`<option key=${id} value=${id}>
                    ${duplicate ? `${title} (${module})` : title}
                </option>`;
            })}
        </select>`;
    }

    /**
     * A file of the session, read-only: text with line numbers and colors (Markdown shows rendered too), an image, or a
     * folder to browse, under a bar with its path and buttons. `line` scrolls to and marks that line. `onOpen` opens an
     * entry of a folder. `refresh` changes when the same file is asked for again. `path` can be as a message has it: the
     * server finds the file it means, and the bar shows the path it opened. When it finds several, they are listed; when
     * none, `onBrowse` opens the nearest folder. `leave` hides the viewer where it covers the message box.
     */
    function FileView({
        path,
        line,
        exact,
        refresh,
        onOpen,
        onBrowse,
        onLoad,
        leave = () => {},
        header,
    }) {
        const { id } = useSession();
        const [file, setFile] = useState(null);
        const [error, setError] = useState(null);
        const markdown = isMarkdown(path);
        const page = isPage(path);
        const [preview, setPreview] = useState(markdown && line === undefined);
        const [running, setRunning] = useState(false);
        const [followLine, setFollowLine] = useState(line !== undefined);
        const [all, setAll] = useState(line !== undefined && line > FILE_LINES);
        const body = useRef(null);
        // The first line Show all adds takes the focus its button had.
        const grown = useRef(false);
        const shownPath = useRef(path);
        const point = pocket.usePoint(VIEWERS);
        const extension = extensionOf(file?.path ?? path);
        const binary = file?.kind === "binary";
        const viewers =
            extension !== "" && READ.includes(file?.kind)
                ? (point?.all(extension) ?? []).filter(
                      ({ data }) => data.reads === "bytes" || file.kind === "text",
                  )
                : [];
        const chosen = extension === "" ? null : point?.get(extension);
        // A line link shows the source, and leaves the saved choice as it is.
        const viewer =
            file?.kind === "text" && followLine
                ? null
                : (viewers.find(({ Component }) => Component === chosen) ??
                  (binary ? viewers[0] : null) ??
                  null);
        const { lines, colored } = useMemo(() => {
            if (file?.kind !== "text") {
                return { lines: [], colored: null };
            }

            const lines = file.text.replace(/\n$/, "").split("\n");

            return {
                lines,
                colored:
                    file.text.length <= COLOR_LENGTH ? pocket.highlight(lines, file.path) : null,
            };
        }, [file]);
        // The same element while the file and the marked line stay the same: Preact then skips its rows on every update,
        // instead of comparing thousands of them.
        const rows = useMemo(
            () => html`<${FileLines} lines=${lines} colored=${colored} all=${all} line=${line} />`,
            [lines, colored, all, line],
        );

        useEffect(() => {
            let live = true;

            // The same file asked for again keeps its text until the new text arrives; another file shows the loader.
            if (shownPath.current !== path) {
                shownPath.current = path;
                setFile(null);
            }

            setError(null);
            // For a literal edit target, never substitute a similarly named file if the original is gone.
            const load = exact ? files().view(id, path) : files().find(id, path);

            load.then(
                (each) => {
                    if (live) {
                        setFile(each);
                        onLoad?.(each);
                    }
                },
                (failure) => {
                    if (live) {
                        setFile(null);
                        setError(failure.message);
                    }
                },
            );

            return () => {
                live = false;
            };
        }, [id, path, exact, refresh]);
        useEffect(() => {
            setFollowLine(line !== undefined);
            setPreview(markdown && line === undefined);
            setRunning(false);
        }, [path, line, line === undefined ? null : refresh]);
        useEffect(() => {
            // Another tab can also replace a running HTML preview. Never restart its scripts on return.
            if (viewer) {
                setRunning(false);
            } else if (file?.kind === "text" && line !== undefined && !preview) {
                body.current
                    ?.querySelector(`[data-line="${line}"]`)
                    ?.scrollIntoView({ block: "center" });
            }
        }, [file, preview, line, viewer?.id]);
        useEffect(() => {
            if (!all || !grown.current) {
                return;
            }

            grown.current = false;

            const next = body.current?.querySelector(`[data-line="${FILE_LINES + 1}"]`);

            if (next && focusLost()) {
                next.tabIndex = -1;
                next.focus();
            }
        }, [all]);

        // One open file and viewer: a saved callback must not read a file that is no longer open.
        const reading = useMemo(() => new AbortController(), [file, id, viewer?.Component]);

        useLayoutEffect(() => () => reading.abort(), [reading]);

        const bytes = useMemo(
            () => () => files().bytes(id, file.path, { size: file.size, signal: reading.signal }),
            [reading],
        );
        const shown = file?.display ?? path;
        const name = nameOf(shown);
        // No file: a list of those it may be, or none.
        const absent = file?.kind === "matches" || file?.kind === "missing";
        const previewable = file?.kind === "text" && (markdown || page);
        const details = [
            file?.target && `→ ${file.target}`,
            file?.size !== undefined && formatBytes(file.size),
            file?.kind === "text" && `${lines.length} ${lines.length === 1 ? "line" : "lines"}`,
        ]
            .filter(Boolean)
            .join(" · ");

        // A line link goes to Source without changing the saved choice. The person can still switch from there.
        const choose = (value) => {
            const viewer = viewers.find((each) => each.id === value);

            setFollowLine(false);
            setRunning(false);

            if (!viewer) {
                setPreview(value === "preview");
            }

            point.choose(extension, viewer?.id ?? null);
        };

        const controls = html`${
            file?.kind === "text" &&
            page &&
            preview &&
            !viewer &&
            html`<button
                class=${`button small ${running ? "on" : ""}`}
                title=${running ? "Stop its scripts" : "Run scripts in a sandbox (can access the internet, not Pi Pocket)"}
                onClick=${() => setRunning(!running)}
            >
                ${running ? "■ Stop" : "▶ Run"}
            </button>`
        }
        ${
            viewers.length > (binary ? 1 : 0)
                ? html`<${Picker}
                      viewers=${viewers}
                      viewer=${viewer}
                      source=${file.kind === "image" ? "Image" : "Source"}
                      binary=${binary}
                      previewable=${previewable}
                      preview=${preview}
                      onChoose=${choose}
                  />`
                : previewable &&
                  html`<button class="button small" onClick=${() => setPreview(!preview)}>
                      ${preview ? "Source" : "Preview"}
                  </button>`
        }
        ${file && !absent && html`<${Actions} file=${copyOf(file, line)} leave=${leave} />`}`;

        const original = html`
            ${
                file?.kind === "image" &&
                html`<img class="file-image" src=${files().url(id, file.path)} alt=${name} />`
            }
            ${binary && html`<p class="muted">Binary file.</p>`}
            ${file?.kind === "other" && html`<p class="muted">Cannot preview non-regular file.</p>`}
            ${file?.kind === "folder" && html`<${Folder} file=${file} onOpen=${onOpen} />`}
            ${
                previewable &&
                preview &&
                (markdown
                    ? html`<${Markdown}
                          text=${file.text}
                          base=${file.path.replace(/[^/]*$/, "")}
                          breaks=${false}
                      />`
                    : html`<${PagePreview}
                          file=${file}
                          name=${name}
                          running=${!viewer && running}
                      />`)
            }
            ${
                file?.kind === "text" &&
                !preview &&
                html`<div class="file-view" ref=${body}>${rows}</div>
                    ${
                        !all &&
                        lines.length > FILE_LINES &&
                        html`<button
                            class="link"
                            onClick=${() => {
                                grown.current = true;
                                setAll(true);
                            }}
                        >
                            Show all ${lines.length} lines
                        </button>`
                    }`
            }
            ${
                file?.kind === "text" &&
                file.truncated &&
                html`<p class="muted small">
                    Only the first ${formatBytes(file.text.length)} are shown.
                </p>`
            }
        `;

        return html`${header?.(shown, details, controls)}
            <div class="file-viewer">
                ${
                    !header &&
                    !absent &&
                    html`<header class="file-tools">
                        <span class="muted small mono file-path" title=${file?.path ?? path}>
                            ${shown}${details ? ` · ${details}` : ""}
                        </span>
                        ${controls}
                    </header>`
                }
                ${error && html`<p class="muted">${error}</p>`}
                ${!file && !error && html`<${Loader} label="Opening" />`}
                ${
                    absent &&
                    html`<${Absent}
                        path=${path}
                        line=${line}
                        found=${file}
                        onOpen=${onOpen}
                        onBrowse=${onBrowse}
                    />`
                }
                ${
                    viewer
                        ? html`<${viewer.Component}
                              key=${`${viewer.id}/${file.path}`}
                              file=${copyOf(file, line)}
                              bytes=${bytes}
                              fallback=${original}
                          />`
                        : original
                }
            </div>`;
    }

    return { FileView };
}
