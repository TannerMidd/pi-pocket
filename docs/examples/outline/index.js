// A plain-text contenteditable engine. Only the host holds the draft. A native undo stays native:
// do not rebuild the text node or reset the selection on every keystroke.
export const pocketApi = 2;

const task = "- [ ] ";

// A browser may start each line in a div. Count that break in both the draft and its offsets,
// but not the trailing br the browser leaves in an empty line for the caret.
function read(field) {
    const { anchorNode, focusNode, anchorOffset, focusOffset } = getSelection();
    let text = "";
    let a;
    let b;

    function visit(node) {
        const leaf = node.nodeType === Node.TEXT_NODE;

        for (let i = 0; i <= node.childNodes.length; i++) {
            if (node === anchorNode && (leaf || anchorOffset === i)) {
                a = text.length + (leaf ? anchorOffset : 0);
            }

            if (node === focusNode && (leaf || focusOffset === i)) {
                b = text.length + (leaf ? focusOffset : 0);
            }

            const child = node.childNodes[i];

            if (child) {
                if (
                    (i && child.nodeName === "DIV") ||
                    (child.nodeName === "BR" && child.nextSibling)
                ) {
                    text += "\n";
                }

                visit(child);
            }
        }

        if (leaf) {
            text += node.data;
        }
    }

    visit(field);

    // Chromium uses one extra newline instead of a br for a final empty plaintext line.
    if (text.endsWith("\n\n") && field.lastChild?.nodeType === Node.TEXT_NODE) {
        text = text.slice(0, -1);
    }

    return {
        text,
        range:
            a === undefined || b === undefined
                ? null
                : [Math.min(a, b), Math.max(a, b), a > b ? "backward" : "forward"],
    };
}

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { html, useLayoutEffect, useRef } = pocket;

    pocket.style("style.css");
    pocket.contribute("core:composer-editor", {
        id: "checklist",
        title: "Checklist",
        component({ model, actions }) {
            const field = useRef(null);
            const { text, start, end, direction, focused, composing } = model;
            const line = text.slice(0, start).lastIndexOf("\n") + 1;
            const item = /^- \[[ x]\] /.exec(text.slice(line))?.[0];

            useLayoutEffect(() => {
                const node = field.current;

                if (composing) {
                    return;
                }

                // A quote, completed mention, dictated phrase or returned draft came from Pocket.
                const current = read(node);
                const range = current.range;
                const move =
                    focused &&
                    text &&
                    (current.text !== text ||
                        range?.[0] !== start ||
                        range?.[1] !== end ||
                        (start !== end && range[2] !== direction));

                if (current.text !== text || move) {
                    node.textContent = text.endsWith("\n") ? `${text}\n` : text;
                }

                if (move) {
                    const child = node.firstChild;
                    const back = direction === "backward";

                    getSelection().setBaseAndExtent(
                        child,
                        back ? end : start,
                        child,
                        back ? start : end,
                    );
                }

                const moved = () => {
                    const at = read(node).range;

                    if (at && document.activeElement === node) {
                        actions.select(...at);
                    }
                };

                document.addEventListener("selectionchange", moved);

                return () => document.removeEventListener("selectionchange", moved);
            }, [text, start, end, direction, focused, composing]);

            const toggle = () => {
                const next = !item ? task : item === task ? "- [x] " : "";
                const move = next.length - (item?.length ?? 0);

                actions.edit(
                    text.slice(0, line) + next + text.slice(line + (item?.length ?? 0)),
                    Math.max(line, start + move),
                    Math.max(line, end + move),
                    direction,
                );
                actions.focus();
            };

            const key = (event) => {
                if (
                    event.key !== "Enter" ||
                    composing ||
                    event.isComposing ||
                    event.keyCode === 229
                ) {
                    return;
                }

                if (event.ctrlKey || event.metaKey) {
                    actions.submit(event);
                } else if (item && !model.option && !event.shiftKey && !model.sending) {
                    event.preventDefault();
                    document.execCommand("insertText", false, `\n${task}`);
                }
            };

            return html`<div class="outline-editor">
                <button
                    type="button"
                    class="button small"
                    disabled=${model.sending || composing}
                    onMouseDown=${(event) => event.preventDefault()}
                    onClick=${toggle}
                >
                    ${!item ? "Task" : item === task ? "Done" : "Plain"}
                </button>
                <div
                    ref=${field}
                    data-composer-input
                    role="textbox"
                    aria-label="Checklist for Pi"
                    aria-multiline="true"
                    aria-readonly=${model.sending}
                    aria-autocomplete="list"
                    aria-controls=${model.option && "composer-options"}
                    aria-activedescendant=${model.option}
                    data-empty=${model.placeholder}
                    enterkeyhint="enter"
                    contenteditable=${model.sending ? "false" : "plaintext-only"}
                    tabindex="0"
                    onKeyDown=${key}
                    onInput=${({ currentTarget: node }) => {
                        const next = read(node);

                        actions.edit(next.text, ...(next.range ?? []));
                    }}
                ></div>
            </div>`;
        },
    });
}
