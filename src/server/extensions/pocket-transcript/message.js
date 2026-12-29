// A person's message: a filled row with a prompt mark, the accent's for your own and the author's color for someone
// else's, then who sent it and when, and what they wrote.
import { codeParts, namedParts, quoteParts } from "./words.js";

/** Words as typed, with the files and widgets they name as buttons that open them. Mentions of people stay text. */
export function createText({ html }) {
    return function Text({ text, actions }) {
        return namedParts(text).map((part) =>
            part.file !== undefined
                ? html`<button
                      class="file-mention"
                      title=${`Open ${part.file}`}
                      onClick=${() => actions.file(part.file)}
                  >
                      ${part.text}
                  </button>`
                : part.widget !== undefined
                  ? html`<button class="file-mention" onClick=${() => actions.widget(part.widget)}>
                        ${part.text}
                    </button>`
                  : part.text,
        );
    };
}

export function createMessage(pocket) {
    const { html, useMemo } = pocket;

    /** Code as a fence wrote it, colored when the fence names its language. */
    function Code({ text, lang }) {
        const lines = useMemo(
            () =>
                lang === ""
                    ? text
                    : pocket
                          .highlight(text.split("\n"), lang)
                          .flatMap((line, index) => (index === 0 ? [line] : ["\n", line])),
            [text, lang],
        );

        return html`<pre class="user-code">${lines}</pre>`;
    }

    /** Only code is drawn as Markdown writes it: the rest stays as typed, so a `*` or a `#` never changes what it says. */
    function Coded({ text, actions }) {
        const Text = pocket.usePoint(`${pocket.module}.text`);

        return codeParts(text).map((part) =>
            part.block !== undefined
                ? html`<${Code} text=${part.block} lang=${part.lang} />`
                : part.code !== undefined
                  ? html`<code>${part.code}</code>`
                  : html`<${Text} text=${part.text} actions=${actions} fallback=${part.text} />`,
        );
    }

    /** The message's words, with its quotes (Reply's, or typed as "> …") each where it was written. */
    function Words({ text, actions }) {
        const parts = quoteParts(text) ?? [{ text }];

        return parts.map((part) =>
            part.quote === undefined
                ? html`<${Coded} text=${part.text} actions=${actions} />`
                : html`<blockquote class="reply-quote" data-part="reply-quote">
                      ${part.quote}
                  </blockquote>`,
        );
    }

    function Header({ model }) {
        const { author, picture, initials, label, time, via } = model;

        return html`<span class="prompt-head" data-part="prompt-head">
            <span
                class="prompt-avatar"
                data-part="author-mark"
                style=${`--who:${model.color}`}
                aria-hidden="true"
            >
                ${picture ? html`<img src=${picture} alt="" />` : (initials ?? "›")}
            </span>
            ${author && html`<b class="prompt-author" data-part="prompt-author">${author}</b>`}
            ${label && html`<span class="presented-tag" data-part="presented-tag">${label}</span>`}
            ${time && html`<span class="prompt-time">${time}</span>`}
            ${via && html`<span class="prompt-time">· via ${via}</span>`}
        </span>`;
    }

    function Body({ model, actions, parts }) {
        const { skill, via } = model;
        // `/skill:name request`: the skill by name, and the request.
        const text = skill === null ? model.text : model.text.slice(`/skill:${skill} `.length);

        return html`<div class="prompt-body" data-part="prompt-text">
            ${skill !== null && html`<${parts.Skill} />`}
            ${
                (via !== null || text) &&
                html`<div class="user-text">
                    ${
                        via === null
                            ? html`<${Words} text=${text} actions=${actions} />`
                            : html`<${parts.Words} />`
                    }
                </div>`
            }
            <${parts.Files} />
        </div>`;
    }

    return function Message({ model, actions, parts }) {
        if (model.part === "Header") {
            return html`<${Header} model=${model} />`;
        }

        const body = html`<${Body} model=${model} actions=${actions} parts=${parts} />`;

        if (model.part === "Body") {
            return body;
        }

        // A tap opens what can be done with the message, unless it was on a link, an image, or a button in it, or ended a
        // text selection.
        const open = (event) => {
            if (!event.target.closest("a, button") && !getSelection()?.toString()) {
                actions.open();
            }
        };

        const single = !model.multiline && !model.attached;

        return html`<div
            class=${`prompt tappable ${single ? "single-line" : ""}`}
            data-part="prompt"
            data-from=${model.from}
            title="Edit, send again, or copy"
            tabindex="0"
            onClick=${open}
            onKeyDown=${(event) => {
                if (
                    (event.key === "Enter" || event.key === " ") &&
                    event.target === event.currentTarget
                ) {
                    event.preventDefault();
                    open(event);
                }
            }}
        >
            <${Header} model=${model} />
            ${body}
        </div>`;
    };
}
