// Spoken replies through an extension's browser module (`pocket.speech`), and plain text for speech from Markdown, read
// with `marked`'s lexer (the parser that draws the answer). Imports only `marked`, so `extension-ui.js`,
// `assistant-state.js`, and Node unit tests share it without import cycles.
import { Lexer } from "marked";

/** What modules added (`pocket.speech`), first in the server's order first: set by `extension-ui.js`, once. */
let provided = () => [];

export function setSpeeches(list) {
    provided = list;
}

/** The active speech provider, `{ label, speak, prepare?, unlock? }`, or undefined when none is registered. */
export const speechProvider = () => provided()[0];

/** Whether a browser module currently provides speech output. */
export const speechAvailable = () => speechProvider() !== undefined;

/** Unlock Web Audio playback inside a user gesture when the active speech provider supports it. */
export function unlockSpeech() {
    try {
        speechProvider()?.unlock?.();
    } catch (error) {
        console.error("Speech unlock failed", error);
    }
}

/** Entities the lexer leaves as they are, and common ones a model writes. */
const NAMED = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    copy: "©",
    reg: "®",
    trade: "™",
    times: "×",
    middot: "·",
    bull: "•",
    rarr: "→",
    larr: "←",
};

function decodeEntities(text) {
    return text.replace(
        /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g,
        (entity, dec, hex, name) => {
            if (name !== undefined) {
                return NAMED[name] ?? entity;
            }

            const code = dec === undefined ? parseInt(hex, 16) : Number(dec);

            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
        },
    );
}

/** The opening `<script` or `<style` tag at `at` of `lower`, by its name and not a longer one (`<scripture>`). */
function scriptAt(lower, at) {
    for (const name of ["script", "style"]) {
        const next = lower[at + 1 + name.length];

        if (lower.startsWith(name, at + 1) && (next === undefined || /[\s/>]/.test(next))) {
            return name;
        }
    }

    return undefined;
}

/**
 * HTML without its `<script>` and `<style>` elements and what is in them, in one pass: each `<` is looked at once. An
 * element with no end goes to the end of this HTML.
 */
function withoutScripts(html) {
    const lower = html.toLowerCase();
    let out = "";
    let at = 0;
    let from = 0;

    for (;;) {
        const open = lower.indexOf("<", from);

        if (open === -1) {
            return out + html.slice(at);
        }

        const name = scriptAt(lower, open);

        if (name === undefined) {
            from = open + 1;
            continue;
        }

        const close = lower.indexOf(`</${name}`, open);

        out += html.slice(at, open);

        if (close === -1) {
            return out;
        }

        const end = lower.indexOf(">", close);

        at = end === -1 ? html.length : end + 1;
        from = at;
    }
}

/** Tags that end a line when read aloud; other tags go without a pause. */
const BREAKS =
    /^\/?(?:br|p|div|li|tr|h[1-6]|blockquote|pre|table|ul|ol|section|article|details|summary)\b/i;

/** HTML as its text, in one pass: tags go (a line break for block tags), and a `<` without a `>` stays as text. */
function htmlText(html) {
    let out = "";
    let at = 0;

    for (;;) {
        const open = html.indexOf("<", at);

        if (open === -1) {
            return out + html.slice(at);
        }

        const close = html.indexOf(">", open + 1);

        // No `>` after this `<`: none after a later one either, so the rest is text.
        if (close === -1) {
            return out + html.slice(at);
        }

        const tag = html.slice(open + 1, close);

        out += html.slice(at, open);

        if (/^[A-Za-z/!]/.test(tag)) {
            out += BREAKS.test(tag) ? "\n" : "";
        } else {
            out += html.slice(open, close + 1);
        }

        at = close + 1;
    }
}

// Technical words as a person says them. A path is its file name ("app dot T S") or its last folder ("hush folder"), a
// URL its domain ("a link to github dot com"), a commit hash "commit" and its first 4 characters, a flag its name and
// "flag", and an identifier in code its words. Code spans get every rule; prose only the ones that cannot misfire.

/** Extensions a bare file name in prose can end with; inside a path or a code span, any short word counts. */
const FILE_EXTENSIONS = new Set(
    (
        "ts tsx mts cts js jsx mjs cjs json jsonl md mdx css scss html htm py sh bash zsh fish rs go c h cpp hpp " +
        "java kt rb php swift lua yml yaml toml ini conf cfg env sql onnx wav mp3 ogg flac txt log lock png jpg " +
        "jpeg gif svg webp pdf zip gz tgz xml csv tsv wasm bin glb gltf blend qml pro service patch diff"
    ).split(" "),
);

/** Extensions said as words; the rest of up to 4 letters are spelled ("T S"), longer ones read as they are. */
const EXTENSION_WORDS = {
    json: "JSON",
    jsonl: "JSON L",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    txt: "text",
    log: "log",
    lock: "lock",
    wav: "wave",
    conf: "conf",
    bash: "bash",
    fish: "fish",
    java: "java",
    lua: "lua",
    zip: "zip",
    gif: "gif",
    jpeg: "jpeg",
    webp: "web P",
    wasm: "wasm",
    blend: "blend",
    diff: "diff",
    env: "env",
};

/** Command words said letter by letter in code spans; the first three also in prose. */
const LETTERED = new Set("npm npx pnpm gh ci cd ls rm mv cp pwd ssh tsc jq rg nvm".split(" "));
const LETTERED_IN_PROSE = new Set(["npm", "npx", "pnpm"]);

const spell = (word) => word.toUpperCase().split("").join(" ");

/** An identifier as words: `assistantSpeak` and `pip_rules` and `speech-paths` are "assistant speak", "pip rules", …. */
function identifierWords(id) {
    return id
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(/[\s_.-]+/)
        .filter((word) => word !== "")
        .map((word) => (/^[A-Z][a-z]/.test(word) ? word.toLowerCase() : word))
        .join(" ");
}

function extensionWords(ext) {
    const lower = ext.toLowerCase();

    return EXTENSION_WORDS[lower] ?? (lower.length <= 4 ? spell(lower) : lower);
}

/**
 * A file name as words (`speech.test.ts` is "speech test dot T S", `.env` "dot env"), or undefined when it is not one.
 * `known` asks for an extension from FILE_EXTENSIONS.
 */
function fileWords(name, known) {
    if (/^\.[A-Za-z][\w-]*$/.test(name)) {
        return `dot ${identifierWords(name.slice(1))}`;
    }

    const match = /^(\.?[\w@+-][\w.@+-]*?)(\.d)?\.([A-Za-z][A-Za-z0-9]{0,7})$/.exec(name);

    if (match === null || (known && !FILE_EXTENSIONS.has(match[3].toLowerCase()))) {
        return undefined;
    }

    const [, stem, declaration, ext] = match;
    const lead = stem.startsWith(".") ? "dot " : "";

    // `Node.js` and `Three.js` are names, not files.
    if (known && ext === "js" && /^[A-Z][a-z]+$/.test(stem)) {
        return `${stem} J S`;
    }

    return `${lead}${identifierWords(stem)} dot ${declaration ? "D " : ""}${extensionWords(ext)}`;
}

/**
 * A path as its file name, or its last folder and "folder" when it is surely a folder (a trailing slash, a `~/`, `./`,
 * or `/` start, or 2 slashes), with "the" unless `before` ends with one; else the last name alone. Undefined when it
 * has no name.
 */
function pathWords(path, before) {
    const parts = path
        .split(/[/\\]+/)
        .filter((part) => part !== "" && !/^(?:~|\.\.?|[A-Za-z]:)$/.test(part));
    const last = parts.at(-1);

    if (last === undefined) {
        return undefined;
    }

    const trailing = /[/\\]$/.test(path);
    const file = trailing ? undefined : fileWords(last, false);

    if (file !== undefined) {
        return file;
    }

    const sure = trailing || /^(?:~|\.\.?|[A-Za-z]:)?[/\\]/.test(path) || /[/\\].*[/\\]/.test(path);
    const name = last.startsWith(".") ? `dot ${identifierWords(last)}` : identifierWords(last);

    if (!sure) {
        return name;
    }

    return /\b(?:the|a|an|this|that|your|my|its|their|our)\s*$/i.test(before)
        ? `${name} folder`
        : `the ${name} folder`;
}

/** A URL as what it points at: "a link to github dot com", with a GitHub pull request or issue number. */
function urlWords(url) {
    const match = /^(?:[a-z][a-z+.-]*:\/\/)?(?:[^@/\s]*@)?([^/:?#\s]+)(?::\d+)?([^?#\s]*)/i.exec(
        url,
    );
    const host = (match?.[1] ?? "").toLowerCase().replace(/^www\./, "");

    if (host === "" || host === "localhost" || /^127\.|^\[?::1\]?$|^0\.0\.0\.0$/.test(host)) {
        return "a local link";
    }

    const domain = host.split(".").join(" dot ");
    const github = /^\/[^/]+\/[^/]+\/(pull|issues)\/(\d+)/.exec(match?.[2] ?? "");

    if (host === "github.com" && github !== null) {
        return `a link to ${github[1] === "pull" ? "pull request" : "issue"} ${github[2]} on github dot com`;
    }

    return `a link to ${domain}`;
}

const URL_START = /^(?:https?:\/\/|www\.)\S/i;
const HASH = /^(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/;

/** A commit hash as "commit" and its first 4 characters, without a second "commit" when the words before say it. */
function hashWords(hash, before) {
    const short = spell(hash.slice(0, 4));

    return /\b(?:commits?|hash|sha|revision)\s*$/i.test(before) ? short : `commit ${short}`;
}

const flagWords = (flag) => `${identifierWords(flag.replace(/^--/, "").replace(/=.*$/, ""))} flag`;

/** A file and a line number (`app.ts:42`, `app.ts:42:7`) as the file and "line 42", with `say` for the file. */
function withLine(word, before, say) {
    const match = /^(.*\.[A-Za-z]\w*):(\d+)(?::\d+)?$/.exec(word);

    if (match === null) {
        return undefined;
    }

    const file = say(match[1], before);

    return file === match[1] || file === undefined ? undefined : `${file} line ${match[2]}`;
}

/** One word of prose, said differently only when it surely is a technical word. */
function proseWord(word, before) {
    const lined = withLine(word, before, proseWord);

    if (lined !== undefined) {
        return lined;
    }

    if (URL_START.test(word)) {
        return urlWords(word);
    }

    if (HASH.test(word)) {
        return hashWords(word, before);
    }

    if (/^--[A-Za-z][\w-]*(?:=\S*)?$/.test(word)) {
        return flagWords(word);
    }

    if (/[/\\]/.test(word)) {
        const rooted = /^(?:~[/\\]|\.\.?[/\\]|[A-Za-z]:\\|\/[\w.@-]+\/)/.test(word);
        const last = word.split(/[/\\]/).at(-1);
        const named = /^[\w.@~-]+(?:[/\\][\w.@+-]+)+$/.test(word) && fileWords(last, true);

        return rooted || named || /^[\w.-]+(?:\/[\w.-]+)+\/$/.test(word)
            ? (pathWords(word, before) ?? word)
            : word;
    }

    if (/^[\w.-]*\w\.[A-Za-z]\w*$|^\.[A-Za-z][\w-]*$/.test(word) && !/^\.\w+$/.test(word)) {
        const file = fileWords(word, true);

        if (file !== undefined) {
            return file;
        }

        if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|co|gg|me)$/i.test(word)) {
            return word.toLowerCase().split(".").join(" dot ");
        }
    } else if (/^\.[a-z][\w-]*$/.test(word) && /^\.(?:env|gitignore|npmrc|nvmrc)/.test(word)) {
        return fileWords(word, true) ?? word;
    }

    if (LETTERED_IN_PROSE.has(word)) {
        return spell(word);
    }

    if (/^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/.test(word)) {
        return identifierWords(word);
    }

    return word;
}

/** The longest word the rules look at: longer ones are read as they are, which keeps each rule linear. */
const MAX_WORD = 300;

/** Prose with its technical words said as words; punctuation around a word, as in `(app.ts),`, stays. */
function proseText(text) {
    return text.replace(/\S+/g, (token, at, all) => {
        if (token.length > MAX_WORD) {
            return token;
        }

        const lead = /^[("'‘“[]*/.exec(token)[0].length;
        let end = token.length;

        while (end > lead && `.,;:!?)]"'’”…`.includes(token[end - 1])) {
            end--;
        }

        const core = token.slice(lead, end);

        return core === ""
            ? token
            : `${token.slice(0, lead)}${proseWord(core, all.slice(0, at))}${token.slice(end)}`;
    });
}

/** One word of a code span as words, or undefined when no rule knows it. */
function codeWord(word, before) {
    const lined = withLine(word, before, codeWord);

    if (lined !== undefined) {
        return lined;
    }

    if (URL_START.test(word) || /^[a-z][a-z+.-]*:\/\/\S/i.test(word)) {
        return urlWords(word);
    }

    if (HASH.test(word)) {
        return hashWords(word, before);
    }

    const tag = /^<\/?([A-Za-z][\w-]*)[^<>]*>$/.exec(word);

    if (tag !== null) {
        return tag[1];
    }

    if (/^--?[A-Za-z][\w-]*(?:=\S*)?$/.test(word)) {
        return /^-[A-Za-z]$/.test(word) ? `dash ${word[1]}` : flagWords(word);
    }

    if (/[/\\]/.test(word) && /^[\w.@~:+/\\-]+$/.test(word)) {
        return pathWords(word, before);
    }

    const glob = /^\*\.([A-Za-z]\w{0,7})$/.exec(word);

    if (glob !== null) {
        return `${extensionWords(glob[1])} files`;
    }

    const call = /^([A-Za-z_$][\w$.]*)\(\)$/.exec(word);
    const name = call?.[1] ?? word.replace(/^\$(?=[A-Za-z_])/, "");

    if (LETTERED.has(name)) {
        return spell(name);
    }

    if (/^[\w.-]*\w\.[A-Za-z]\w*$|^\.[A-Za-z][\w-]*$/.test(name)) {
        return (
            fileWords(name, true) ??
            name
                .split(".")
                .map((part) => (part === "" ? "" : identifierWords(part)))
                .join(" dot ")
                .trim()
        );
    }

    if (/^[A-Za-z_][\w-]*$/.test(name)) {
        return identifierWords(name);
    }

    return call === null ? undefined : identifierWords(name);
}

/** Symbols that make a code span code to skip, not words to read. */
const CODE_SYMBOLS = /[=(){};|[\]<>`]|&&/;

/** A code span as words: a technical word by its rules, a short command word by word, longer code as "(code)". */
function codeText(raw, before) {
    const text = raw.replace(/\s+/g, " ").trim();

    if (text === "") {
        return "";
    }

    if (!text.includes(" ") && text.length <= MAX_WORD) {
        const said = codeWord(text, before);

        if (said !== undefined) {
            return said;
        }
    }

    if (text.length > 40 || CODE_SYMBOLS.test(text)) {
        return "(code)";
    }

    return text
        .split(" ")
        .map(
            (word, at, words) =>
                codeWord(word, `${before} ${words.slice(0, at).join(" ")}`) ?? word,
        )
        .join(" ");
}

/** Whether a link's label is only its address, as an autolink's is. */
const bareLink = (token) =>
    token.text === token.href || URL_START.test(token.text ?? "") || token.text === token.raw;

/** Inline tokens as words. */
function inline(tokens) {
    let out = "";
    // Inside an inline `<script>` or `<style>` element: its tags are tokens of their own, and what is between is not said.
    let skipping;

    for (const token of tokens ?? []) {
        if (skipping !== undefined) {
            if (token.type === "html" && token.text.toLowerCase().startsWith(`</${skipping}`)) {
                skipping = undefined;
            }

            continue;
        }

        const lower = token.type === "html" ? (token.text ?? "").toLowerCase() : "";
        const opens = lower.startsWith("<") ? scriptAt(lower, 0) : undefined;

        if (opens !== undefined && !lower.includes(`</${opens}`)) {
            skipping = opens;
            continue;
        }

        switch (token.type) {
            case "checkbox":
                break;
            case "br":
                out += "\n";
                break;
            case "html":
                out += htmlText(withoutScripts(token.text ?? ""));
                break;
            case "image":
                out += token.text ?? "";
                break;
            case "codespan":
                out += codeText(decodeEntities(token.text ?? ""), out);
                break;
            case "escape":
                out += token.text ?? "";
                break;
            case "link":
                out +=
                    /^mailto:/i.test(token.href ?? "") || !bareLink(token)
                        ? inline(token.tokens)
                        : urlWords(token.href ?? "");
                break;
            case "text":
                out += Array.isArray(token.tokens)
                    ? inline(token.tokens)
                    : proseText((token.text ?? "").replace(/\n/g, " "));
                break;
            default:
                // A line break inside a paragraph is a space; `<br>` above is the one that ends a line.
                out += Array.isArray(token.tokens)
                    ? inline(token.tokens)
                    : (token.text ?? "").replace(/\n/g, " ");
        }
    }

    return out;
}

/** Block tokens as paragraphs of words; a list item or a table row is a line of its own. */
function blocks(tokens) {
    const out = [];

    for (const token of tokens ?? []) {
        switch (token.type) {
            case "space":
            case "def":
            case "hr":
            case "checkbox":
                break;
            case "code":
                out.push("(code)");
                break;
            case "html":
                out.push(htmlText(withoutScripts(token.text ?? "")));
                break;
            case "blockquote":
                out.push(...blocks(token.tokens));
                break;
            case "list":
                out.push(
                    (token.items ?? []).map((item) => blocks(item.tokens).join(" ")).join("\n"),
                );
                break;

            case "table": {
                const row = (cells) =>
                    cells
                        .map((cell) => inline(cell.tokens).trim())
                        .filter((cell) => cell !== "")
                        .join(", ");

                out.push([row(token.header ?? []), ...(token.rows ?? []).map(row)].join("\n"));
                break;
            }

            default:
                out.push(Array.isArray(token.tokens) ? inline(token.tokens) : (token.text ?? ""));
        }
    }

    return out;
}

/** A line drawn with table or box characters only: `|---|:--:|`, `+----+`, `────`. */
const RULE_LINE = /^[\s|:+=\-_*~─-╿]{3,}$/;

/** Emoji and drawing symbols go; arrows are "to"; ©, ®, and ™ stay. */
function unadorned(text) {
    return text
        .replace(/\s*[→⇒⟶➜➡]\s*/g, " to ")
        .replace(/(?![©®™])[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}─-▟■-◿•‣⁃∙·✓✔✗✘]/gu, " ")
        .replace(/[\u200d\ufe0e\ufe0f\u20e3\u{1F3FB}-\u{1F3FF}]/gu, "");
}

/**
 * PiP's Markdown as plain text to speak: code blocks become "(code)", links and images their words, formatting and HTML
 * go, entities are decoded, and the result is capped at `maxChars` (about 2,000 characters).
 */
export function speechText(markdown, maxChars = 2000) {
    const source = String(markdown ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/<\/?session-output>/g, "\n");

    if (source.trim() === "") {
        return "";
    }

    const paragraphs = blocks(new Lexer({ gfm: true }).lex(source))
        .map((paragraph) =>
            unadorned(decodeEntities(paragraph))
                .split("\n")
                .map((line) => line.replace(/\s+/g, " ").trim())
                .filter((line) => line !== "" && !RULE_LINE.test(line))
                .join("\n"),
        )
        .filter((paragraph) => paragraph !== "");
    let plain = paragraphs.join("\n\n");

    if (plain.length > maxChars) {
        const limit = Math.max(1, maxChars - 1);
        const slice = plain.slice(0, limit);
        const cut = slice.lastIndexOf(" ");

        plain = `${(cut > limit * 0.7 ? slice.slice(0, cut) : slice).trimEnd()}…`;
    }

    return plain;
}
