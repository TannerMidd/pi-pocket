// The file viewer: a file's text, an image, or a folder's entries. `FileView` draws it in the Files tile and in the
// file sheet alike.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { changingAccount } from "../api-client.js";
import { browserAvailable, openInBrowser } from "../browser.js";
import { fileExtension, fileViewers } from "../extension-ui.js";
import { fileBytes } from "../file-bytes.js";
import { mentionText } from "../files.js";
import { browseFolder } from "../files-panel.js";
import { highlightLines, langOf } from "../highlight.js";
import { HtmlPreview } from "../rich.js";
import { RunFrame } from "../run-frame.js";
import { actions, canSteer, closeSheet, insertIntoComposer, notify, store } from "../store.js";
import {
    APPLE,
    copyText,
    downloadUrl,
    fileUrl,
    focusLost,
    formatBytes,
    html,
    Icon,
    item,
    Loader,
    Markdown,
    openFile,
    revealFile,
    Sheet,
} from "../ui.js";
import { setViewChoice, viewChoice } from "../view-choices.js";

/** How many lines of a file show at first: a long file draws the rest on request. */
const FILE_LINES = 3000;
/** Past this many bytes, a file shows without colors: coloring it would hold up the page. */
const COLOR_BYTES = 256 * 1024;

const isMarkdown = (path) => /\.(md|markdown|mdx)$/i.test(path);
const isPage = (path) => /\.(html?|xhtml)$/i.test(path);

/** One open file and viewer. A saved callback must not read a file in the next session or as the next person. */
function Viewer({ file, line, viewer, original }) {
    const { conversationId, me } = store.state;
    const stop = useMemo(() => new AbortController(), [file, conversationId, me.id]);

    useLayoutEffect(() => () => stop.abort(), [stop]);

    const bytes = async () => {
        const check = () => {
            if (
                changingAccount ||
                !canSteer() ||
                conversationId !== store.state.conversationId ||
                me.id !== store.state.me?.id
            ) {
                throw new Error("This file is no longer available.");
            }
        };

        check();
        const data = await fileBytes(
            downloadUrl(file.path, conversationId),
            file.size,
            stop.signal,
        );

        check();

        return data;
    };

    return viewer.draw({ file, line, bytes }, original);
}

/** A file's lines, colored for its language when it is not too big to. */
function useLines(file, path) {
    return useMemo(() => {
        if (file?.kind !== "text") {
            return { lines: [], colored: null };
        }

        const lines = file.text.replace(/\n$/, "").split("\n");
        const lang = langOf(path);
        const colored =
            lang && file.text.length <= COLOR_BYTES ? highlightLines(lines, lang) : null;

        return { lines, colored };
    }, [file, path]);
}

/**
 * A file of the session, read-only: text with line numbers and colors (Markdown shows rendered too), an image, or a
 * folder to browse, under a bar with its path and the viewer's buttons (copy, mention, preview). `line` scrolls to and
 * marks that line. `onOpen` opens an entry of a folder. `refresh` changes when the same file is asked for again. `path`
 * can be as a message has it: the server finds the file it means, and the bar shows the path it opened. When it finds
 * several, they are listed; when none, `onBrowse` opens the nearest folder.
 */
export function FileView({
    path,
    line,
    refresh,
    onOpen = openFile,
    onBrowse = browseFolder,
    onLoad,
    afterMention,
    header,
}) {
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
    const { conversationId, me } = store.state;
    const viewers = file && me && conversationId !== null && canSteer() ? fileViewers(file) : [];
    const slot = viewers.length ? `file:${fileExtension(file.path)}` : null;
    const choice = slot && viewChoice(slot);
    const binary = file?.kind === "binary";
    const viewer =
        file?.kind === "text" && followLine
            ? null
            : (viewers.find(({ id }) => id === choice) ?? (binary ? viewers[0] : null));
    const { lines, colored } = useLines(file, file?.path ?? path);
    // The same element while the file and the marked line stay the same: Preact then skips its rows on every update of
    // the app, instead of comparing thousands of them.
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
        actions.findFile(path).then(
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
    }, [path, refresh]);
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
    const shown = file?.display ?? path;
    const name = shown.replace(/\/$/, "").split("/").pop() || shown;
    // No file: a list of those it may be, or none.
    const absent = file?.kind === "matches" || file?.kind === "missing";

    const mention = () => {
        if (
            conversationId === null ||
            conversationId !== store.state.conversationId ||
            !canSteer()
        ) {
            return;
        }

        insertIntoComposer(`${mentionText(shown)} `, [], { inline: true, fileMention: true });
        afterMention?.();
    };

    const details = [
        file?.target && `→ ${file.target}`,
        file?.size !== undefined && formatBytes(file.size),
        file?.kind === "text" && `${lines.length} ${lines.length === 1 ? "line" : "lines"}`,
    ]
        .filter(Boolean)
        .join(" · ");

    // A line link goes to Source without changing the saved choice. The person can still switch from there.
    const choose = (event) => {
        const value = event.currentTarget.value;
        const selected = viewers.find(({ id }) => id === value);

        setFollowLine(false);
        setRunning(false);

        if (!selected) {
            setPreview(value === "preview");
        }

        setViewChoice(slot, selected?.id ?? null);
    };

    const source = file?.kind === "image" ? "Image" : "Source";
    const previewable = file?.kind === "text" && (markdown || page);
    const picker =
        viewers.length > (binary ? 1 : 0) &&
        html`<select
            class="button small"
            aria-label="File viewer"
            value=${viewer?.id ?? (preview ? "preview" : "source")}
            onChange=${choose}
        >
            ${!binary && html`<option value="source">${source}</option>`}
            ${previewable && html`<option value="preview">Preview</option>`}
            ${viewers.map(({ id, title, module }) => {
                const duplicate =
                    title === source ||
                    title === "Preview" ||
                    viewers.some((other) => other.id !== id && other.title === title);
                const label = duplicate ? `${title} (${module})` : title;

                return html`<option key=${id} value=${id}>${label}</option>`;
            })}
        </select>`;
    const controls = html`<${FileActions}
        file=${absent ? null : file}
        onMention=${mention}
        picker=${picker}
        previewable=${previewable}
        preview=${preview}
        onPreview=${setPreview}
        running=${!viewer && page && preview ? running : null}
        onRun=${setRunning}
    />`;

    const original = () => html`
        ${
            file?.kind === "image" &&
            html`<img class="file-image" src=${fileUrl(file.path)} alt=${name} />`
        }
        ${file?.kind === "binary" && html`<p class="muted">Binary file.</p>`}
        ${file?.kind === "other" && html`<p class="muted">Cannot preview non-regular file.</p>`}
        ${
            file?.kind === "folder" &&
            html`<div class="group">
                ${file.entries.length === 0 && html`<p class="muted">An empty folder.</p>`}
                ${file.entries.map((entry) =>
                    item(
                        html`<span class="file-entry">
                            <${Icon} name=${entry.dir ? "folder" : "file"} size=${15} /> ${entry.name}
                            ${entry.dir ? "/" : ""}
                        </span>`,
                        () => onOpen(`${file.path}/${entry.name}`),
                    ),
                )}
                ${
                    file.truncated &&
                    html`<p class="muted small">
                        Only the first ${file.entries.length} are listed.
                    </p>`
                }
            </div>`
        }
        ${
            file?.kind === "text" &&
            preview &&
            markdown &&
            html`<${Markdown}
                text=${file.text}
                base=${file.path.replace(/[^/]*$/, "")}
                breaks=${false}
            />`
        }
        ${
            file?.kind === "text" &&
            preview &&
            page &&
            html`${
                !viewer && running
                    ? html`<${RunFrame}
                          source=${file.text}
                          title=${name}
                          from=${`the file “${name}”`}
                      />`
                    : html`<${HtmlPreview} source=${file.text} title=${name} />`
            }
            <p class="muted small file-note">
                Linked styles, scripts, and images do not load in preview.
                ${
                    store.state.me?.role === "owner" &&
                    browserAvailable() &&
                    html` <button class="link small" onClick=${() => openInBrowser(file.path)}>
                        Open it in the browser
                    </button>`
                }
            </p>`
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
                ? html`<${Viewer}
                      key=${`${viewer.id}/${file.path}`}
                      file=${file}
                      line=${line}
                      viewer=${viewer}
                      original=${original}
                  />`
                : original()
        }
    </div>`;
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
        html`<p class="muted file-absent">${path} is not there. Files with the same name:</p>`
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

/** A file's lines, numbered, colored when there are colors, the first `FILE_LINES` of them unless `all`. */
function FileLines({ lines, colored, all, line }) {
    return (all ? lines : lines.slice(0, FILE_LINES)).map(
        (text, index) =>
            html`<div
                class=${`file-line ${index + 1 === line ? "on" : ""}`}
                data-line=${index + 1}
            >
                <span class="ln">${index + 1}</span>
                ${
                    colored
                        ? html`<span
                              class="lt"
                              dangerouslySetInnerHTML=${{ __html: colored[index] || " " }}
                          ></span>`
                        : html`<span class="lt">${text || " "}</span>`
                }
            </div>`,
    );
}

/**
 * The viewer's buttons: Preview or Source for Markdown and pages, Run for a previewed page (`running` is null where it
 * does not apply), Download for regular files, Copy, and @ Mention.
 */
function FileActions({ file, onMention, picker, previewable, preview, onPreview, running, onRun }) {
    return html`${
        file?.kind === "text" &&
        running !== null &&
        html`<button
            class=${`button small ${running ? "on" : ""}`}
            title=${running ? "Stop its scripts" : "Run scripts in a sandbox (can access the internet, not Pi Pocket)"}
            onClick=${() => onRun(!running)}
        >
            ${running ? "■ Stop" : "▶ Run"}
        </button>`
    }
    ${
        picker ||
        (previewable &&
            html`<button class="button small" onClick=${() => onPreview(!preview)}>
                ${preview ? "Source" : "Preview"}
            </button>`)
    }
    ${
        file?.kind === "text" &&
        html`<button
            class="icon-button"
            title="Copy"
            aria-label="Copy"
            onClick=${() => copyText(file.text).then(() => notify("info", "Copied."))}
        >
            <${Icon} name="copy" size=${16} />
        </button>`
    }
    ${
        ["text", "image", "binary"].includes(file?.kind) &&
        html`<a
            class="icon-button"
            href=${downloadUrl(file.path)}
            download
            title="Download"
            aria-label="Download"
        >
            <${Icon} name="download" size=${16} />
        </a>`
    }
    ${
        file &&
        canSteer() &&
        html`<button
            class="button small"
            title="Mention it in the message box"
            onClick=${onMention}
        >
            @ Mention
        </button>`
    }
    ${
        // For the owner at the server's machine, with a mouse: show it in that machine's file manager.
        // Ctrl+click (⌘+click) on a path does the same.
        file &&
        store.state.me?.role === "owner" &&
        matchMedia("(pointer: fine)").matches &&
        html`<button
            class="icon-button"
            title=${`Show in the file manager (${APPLE ? "⌘" : "Ctrl"}+click a path)`}
            aria-label="Show in the file manager"
            onClick=${() => revealFile(file.path)}
        >
            <${Icon} name="folder" size=${16} />
        </button>`
    }`;
}

/** The viewer as a sheet: opened from a path in a reply, a tool card, a mention, or Changes. */
export function FileSheet({ path, line, refresh }) {
    const [name, setName] = useState(path.replace(/\/$/, "").split(/[/\\]/).pop() || path);

    return html`<${Sheet} title=${name} onClose=${closeSheet} wide=${true} size="wide">
        <${FileView}
            key=${`${store.state.conversationId}:${line ?? ""}`}
            path=${path}
            line=${line}
            refresh=${refresh}
            onLoad=${(file) => setName((file.display ?? path).replace(/\/$/, "").split("/").pop() || path)}
        />
    <//>`;
}
