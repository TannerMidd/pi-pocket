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
const NAMED = new Map(
    Object.entries({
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
    }),
);

function decodeEntities(text) {
    return text.replace(
        /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g,
        (entity, dec, hex, name) => {
            if (name !== undefined) {
                return NAMED.get(name) ?? entity;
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

// Technical words as a person says them. A path is its file name ("app dot T S") or "the hush folder", a URL "a link to"
// its domain, a commit hash "commit" and its first 4 characters, a flag its name and "flag", and an identifier in code
// its words. Code spans get every rule; prose only the ones that cannot misfire. `plainText` (for screen readers, which
// say text their own way) uses none of them.

/** Whether the walk says technical words aloud (`speechText`) or keeps them as written (`plainText`). */
let phonetic = true;

/** The words before a word that its rules look at ("commit", "the"): a short tail, so each word costs the same. */
const TAIL = 48;
const tail = (text) => (text.length > TAIL ? text.slice(-TAIL) : text);

/** The longest word the rules look at: longer ones are read as they are, which keeps each rule linear. */
const MAX_WORD = 300;

/** Extensions a file name ends with, for a path to be a file's. */
const FILE_EXTENSIONS = new Set(
    (
        "ts tsx mts cts js jsx mjs cjs json jsonl md mdx css scss html htm py sh bash zsh fish rs go c h cpp hpp " +
        "java kt rb php swift lua yml yaml toml ini conf cfg env sql onnx wav mp3 ogg flac txt log lock png jpg " +
        "jpeg gif svg webp pdf zip gz tgz xml csv tsv wasm bin glb gltf blend qml pro service patch diff"
    ).split(" "),
);

/** Extensions said as words; the rest of up to 4 letters are spelled ("T S"), longer ones read as they are. */
const EXTENSION_WORDS = new Map(
    Object.entries({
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
    }),
);

/** Dot files said as files (`.env` is "dot env"); another dot name (`.pi-pocket`, `.config`) is a folder. */
const DOTFILES = new Set(
    (
        "env gitignore gitattributes gitmodules npmrc nvmrc prettierrc prettierignore eslintrc eslintignore " +
        "editorconfig dockerignore bashrc zshrc profile"
    ).split(" "),
);

/** Names that end in `.js` and are not files (`Node.js`); `App.js` is a file. */
const JS_NAMES = new Set(
    "Node Next Nuxt Vue React Three Chart Express Deno Ember Angular Svelte Solid Backbone D3 P5".split(
        " ",
    ),
);

/**
 * Words of an identifier said their own way: acronyms in capitals, or spelled when a voice would read them as a word
 * ("ID" as "id"). An all-capital word not here is said as a word in a `SCREAMING_CASE` name (`PI_POCKET_DATA` is "pi
 * pocket data", not "pay pocket data").
 */
const ACRONYMS = new Map(
    Object.entries({
        api: "API",
        url: "URL",
        uri: "URI",
        http: "HTTP",
        https: "HTTPS",
        json: "JSON",
        html: "HTML",
        css: "CSS",
        sql: "SQL",
        ssh: "SSH",
        cli: "CLI",
        tts: "TTS",
        stt: "STT",
        cpu: "CPU",
        gpu: "GPU",
        tls: "TLS",
        pid: "PID",
        uuid: "UUID",
        xml: "XML",
        id: "I D",
        ui: "U I",
        ip: "I P",
        pr: "P R",
        os: "O S",
        db: "D B",
        ai: "A I",
        js: "J S",
        ts: "T S",
        npm: "N P M",
        readme: "read me",
        changelog: "change log",
        todo: "to do",
    }),
);

/** Command words said letter by letter in code spans; the first three also in prose. */
const LETTERED = new Set("npm npx pnpm gh ci cd ls rm mv cp pwd ssh tsc jq rg nvm".split(" "));
const LETTERED_IN_PROSE = new Set(["npm", "npx", "pnpm"]);

const spell = (word) => word.toUpperCase().split("").join(" ");

/** An identifier as words: `assistantSpeak`, `pip_rules`, and `speech-paths` are "assistant speak", "pip rules", …. */
function identifierWords(id) {
    // `PI_POCKET_DATA` and `CHANGELOG` are words; a short capital word alone (`LLM`, `SDK`) is an acronym.
    const screaming = !/[a-z]/.test(id) && (/[_.-]/.test(id) || id.length >= 5);

    return id
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(/[\s_.-]+/)
        .filter((word) => word !== "")
        .map((word) => {
            const lower = word.toLowerCase();

            if (ACRONYMS.has(lower)) {
                return ACRONYMS.get(lower);
            }

            return screaming || /^[A-Z][a-z]/.test(word) ? lower : word;
        })
        .join(" ");
}

function extensionWords(ext) {
    const lower = ext.toLowerCase();

    return EXTENSION_WORDS.get(lower) ?? (lower.length <= 4 ? spell(lower) : lower);
}

/**
 * A file name as words (`speech.test.ts` is "speech test dot T S", `.env` "dot env"), or undefined when it is not one.
 * `known` asks for an extension from FILE_EXTENSIONS.
 */
function fileWords(name, known) {
    if (/^\.[A-Za-z][\w-]*$/.test(name)) {
        return DOTFILES.has(name.slice(1).toLowerCase())
            ? `dot ${identifierWords(name)}`
            : undefined;
    }

    const env = /^\.env\.([A-Za-z]\w*)$/.exec(name);

    if (env !== null) {
        return `dot env dot ${identifierWords(env[1])}`;
    }

    const match = /^(\.?[\w@+-][\w.@+ -]*?)(\.d)?\.([A-Za-z][A-Za-z0-9]{0,7})$/.exec(name);

    if (match === null || (known && !FILE_EXTENSIONS.has(match[3].toLowerCase()))) {
        return undefined;
    }

    const [, stem, declaration, ext] = match;
    const lead = stem.startsWith(".") ? "dot " : "";

    if (known && ext === "js" && JS_NAMES.has(stem)) {
        return `${stem} J S`;
    }

    return `${lead}${identifierWords(stem)} dot ${declaration ? "D " : ""}${extensionWords(ext)}`;
}

/** A path's start that makes it surely one: `~/`, `./`, `../`, `C:\` or `C:/`, or a root `/` or `\`. */
const PATH_START = /^(?:~[/\\]|\.\.?[/\\]|[A-Za-z]:[/\\]|[/\\])/;

/** The names of a path, without `~`, `.`, `..`, and a drive. */
const pathNames = (path) =>
    path.split(/[/\\]+/).filter((part) => part !== "" && !/^(?:~|\.\.?|[A-Za-z]:)$/.test(part));

/** A git remote or branch kind at the start of a ref: `origin/fix/gallery-text-breaks` is a branch, not a folder. */
const GIT_REF =
    /^(?:origin|upstream|feat|feature|fix|bugfix|hotfix|chore|docs|refactor|release|dependabot)\//i;

/**
 * Whether a word with a slash is a path, by its form: a start from PATH_START (a root `/` with 2 names, so the slash
 * command `/compact` is not one), a trailing slash, or a file name with a known extension. In code, 2 slashes also
 * make a path, unless its last name is a version (`0.32.0-beta.5`) or it starts like a git ref (GIT_REF).
 */
function isPath(word, code) {
    if (!/^(?:[A-Za-z]:)?[\w.@~+ /\\-]+$/.test(word)) {
        return false;
    }

    const names = pathNames(word);
    const last = names.at(-1);

    if (last === undefined) {
        return false;
    }

    if (/[/\\]$/.test(word) || fileWords(last, true) !== undefined) {
        return true;
    }

    if (PATH_START.test(word)) {
        return /^[/\\]/.test(word) ? names.length >= 2 : true;
    }

    return (
        code &&
        names.length >= 3 &&
        !/^v?\d+(?:\.\d+)*(?:-[\w.]+)?$/.test(last) &&
        !GIT_REF.test(word)
    );
}

/**
 * A path as its file name, or "the" and its last folder and "folder" when it is surely a folder (a trailing slash, a
 * start from PATH_START, or 2 slashes), without "the" when `before` ends with a word like it; else the last name alone.
 */
function pathWords(path, before) {
    const last = pathNames(path).at(-1);

    if (last === undefined) {
        return path;
    }

    const trailing = /[/\\]$/.test(path);
    const file = trailing ? undefined : fileWords(last, false);

    if (file !== undefined) {
        return file;
    }

    const sure = trailing || PATH_START.test(path) || /[/\\].*[/\\]/.test(path);
    const name = last.startsWith(".") ? `dot ${identifierWords(last)}` : identifierWords(last);

    if (!sure) {
        return name;
    }

    return /\b(?:the|a|an|this|that|your|my|its|their|our)\s*$/i.test(tail(before))
        ? `${name} folder`
        : `the ${name} folder`;
}

/** Words with a slash that are not a path, read with "slash": `fix/speech-paths` is "fix slash speech paths". */
function slashWords(word) {
    if (/^and\/or$/i.test(word)) {
        return "and or";
    }

    return word
        .split(/([/\\])/)
        .map((part) => {
            if (part === "/" || part === "\\") {
                return " slash ";
            }

            return /^[A-Za-z_][\w-]*$/.test(part) ? identifierWords(part) : part;
        })
        .join("")
        .trim();
}

/** Hosts that are this machine. */
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1?\]?)$/;

/**
 * A URL as what it points at: "a link to github dot com", a GitHub pull request or issue by its number, "a local link"
 * for this machine, and a `file:` URL as its path.
 */
function urlWords(url, before) {
    const file = /^file:\/\/(?:localhost)?(\/\S*)$/i.exec(url);

    if (file !== null) {
        return pathWords(file[1], before);
    }

    const rest = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const match = /^(?:[^@/\s]*@)?(\[[0-9a-f:.]*\]|[^/:?#\s]*)(?::\d+)?([^?#\s]*)/i.exec(rest);
    const host = (match?.[1] ?? "").toLowerCase().replace(/^www\./, "");

    if (host === "") {
        return "a link";
    }

    if (LOCAL_HOST.test(host)) {
        return "a local link";
    }

    const github = /^\/[^/]+\/[^/]+\/(pull|issues)\/(\d+)/.exec(match?.[2] ?? "");

    if (host === "github.com" && github !== null) {
        return `a link to ${github[1] === "pull" ? "pull request" : "issue"} ${github[2]} on github dot com`;
    }

    return `a link to ${host.split(".").join(" dot ")}`;
}

const URL_START = /^(?:https?:\/\/|www\.)\S/i;
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\/\S/i;
const HASH = /^(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/;
const DOMAIN = /^(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|co|gg|me)$/i;

/** A host and a port (`example.com:8080`, `localhost:3000`) as "example dot com port 8080", or undefined. */
function hostPortWords(word) {
    const match = /^([^:\s]+):(\d{2,5})$/.exec(word);

    if (match === null) {
        return undefined;
    }

    const host = match[1].toLowerCase();

    if (LOCAL_HOST.test(host)) {
        return `localhost port ${match[2]}`;
    }

    return DOMAIN.test(host) ? `${host.split(".").join(" dot ")} port ${match[2]}` : undefined;
}

/** A commit hash as "commit" and its first 4 characters, without a second "commit" when the words before say it. */
function hashWords(hash, before) {
    const short = spell(hash.slice(0, 4));

    return /\b(?:commits?|hash|sha|revision)\W*$/i.test(tail(before)) ? short : `commit ${short}`;
}

/** A flag as its name and "flag" (`--no-audit` is "no audit flag"), or with its value (`--port=3000`). */
function flagWords(flag) {
    const [name, ...value] = flag.replace(/^--?/, "").split("=");
    const said = value.join("=");

    if (said === "") {
        return `${identifierWords(name)} flag`;
    }

    return `${identifierWords(name)} equals ${/^[A-Za-z_][\w-]*$/.test(said) ? identifierWords(said) : said}`;
}

/**
 * A file and a line (`app.ts:42`, `app.ts:42:7`) or lines (`app.ts:42-60`) as the file and "line 42" or "lines 42 to
 * 60", with `say` for the file, which must say it differently. A URL or a host and a port is checked before it.
 */
function withLine(word, before, say) {
    const match = /^(.*\.[A-Za-z]\w*):(\d+)(?:[-–](\d+)|:\d+)?$/.exec(word);

    if (match === null) {
        return undefined;
    }

    const file = say(match[1], before);

    if (file === undefined || file === match[1]) {
        return undefined;
    }

    return match[3] === undefined
        ? `${file} line ${match[2]}`
        : `${file} lines ${match[2]} to ${match[3]}`;
}

/** One word of prose, said differently only when it surely is a technical word. */
function proseWord(word, before) {
    if (URL_START.test(word) || /^file:\/\//i.test(word)) {
        return urlWords(word, before);
    }

    const said = hostPortWords(word) ?? withLine(word, before, proseWord);

    if (said !== undefined) {
        return said;
    }

    if (HASH.test(word)) {
        return hashWords(word, before);
    }

    if (/^--[A-Za-z][\w-]*(?:=\S*)?$/.test(word)) {
        return flagWords(word);
    }

    if (/[/\\]/.test(word)) {
        return isPath(word, false) ? pathWords(word, before) : word;
    }

    if (/^\.?[\w.-]*\w\.[A-Za-z]\w*$|^\.[A-Za-z][\w-]*$/.test(word)) {
        const file = fileWords(word, true);

        if (file !== undefined) {
            return file;
        }

        if (DOMAIN.test(word)) {
            return word.toLowerCase().split(".").join(" dot ");
        }
    }

    if (LETTERED_IN_PROSE.has(word)) {
        return spell(word);
    }

    if (/^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/.test(word)) {
        return identifierWords(word);
    }

    return word;
}

/** A word with its Markdown escapes (`\_`, `\.`) taken out, as the lexer would have. */
const unescaped = (word) => word.replace(/\\([!-/:-@[-`{-~])/g, "$1");

/** A Windows path's start, after an opening quote or bracket: `C:\` or `\\server`. */
const WINDOWS_START = /^[("'‘“[]*(?:[A-Za-z]:\\|\\\\)/;

/** Punctuation that ends a sentence or a clause after a word, kept as it is. */
const TRAILING = `.,;:!?)]"'’”…`;

/** A word's core without its punctuation: `(app.ts),` is `app.ts` between "(" and "),". */
function around(token) {
    const lead = /^[("'‘“[]*/.exec(token)[0].length;
    let end = token.length;

    while (end > lead && TRAILING.includes(token[end - 1])) {
        end--;
    }

    return [lead, end];
}

/**
 * Prose with its technical words said as words; punctuation around a word stays. A path with spaces
 * (`C:\Program Files\My App\notes.txt`) is one word when the words after its start, at most 6, begin with a capital
 * and the last of them ends it with a file name. `prior` is what came before this prose.
 */
function proseText(text, prior) {
    const words = [];

    for (const match of text.matchAll(/\S+/g)) {
        words.push({ at: match.index, text: match[0] });
    }

    const out = [];
    // The tail of what is said so far, kept short as it grows, so each word looks back at the same cost.
    let recent = tail(prior);

    const say = (piece) => {
        out.push(piece);
        recent = tail(recent + piece);
    };

    let from = 0;

    for (let i = 0; i < words.length; i++) {
        // Markdown escapes stay only in a Windows path (`C:\Users\me\.env`); elsewhere `1\.` and `Wait\!` are text.
        const windows = WINDOWS_START.test(words[i].text);
        let token = windows ? words[i].text : unescaped(words[i].text);
        let next = i;

        if (PATH_START.test(token.slice(around(token)[0])) && /[/\\]/.test(token)) {
            for (let j = i + 1; j < Math.min(words.length, i + 7); j++) {
                // A folder name after a space starts with a capital (`Program Files`, `My App`).
                if (!/^[A-Z]/.test(words[j].text) || /[.,;:!?]$/.test(words[j - 1].text)) {
                    break;
                }

                const joined = text.slice(words[i].at, words[j].at + words[j].text.length);

                if (joined.length > MAX_WORD) {
                    break;
                }

                const [lead, end] = around(joined);

                if (
                    /[/\\]/.test(words[j].text) &&
                    fileWords(pathNames(joined.slice(lead, end)).at(-1) ?? "", true)
                ) {
                    token = windows ? joined : unescaped(joined);
                    next = j;
                    break;
                }
            }
        }

        say(text.slice(from, words[i].at));
        from = words[next].at + words[next].text.length;
        i = next;

        const before = recent;

        if (token.length > MAX_WORD) {
            say(unescaped(token));
            continue;
        }

        const [lead, end] = around(token);
        const core = token.slice(lead, end);
        let said = core === "" ? core : proseWord(core, before);

        if (said === core && unescaped(core) !== core) {
            said = proseWord(unescaped(core), before);
        }

        say(`${unescaped(token.slice(0, lead))}${said}${unescaped(token.slice(end))}`);
    }

    say(text.slice(from));

    return out.join("");
}

/** One word of a code span as words, or undefined when no rule knows it. */
function codeWord(word, before) {
    if (URL_START.test(word) || SCHEME_URL.test(word)) {
        return urlWords(word, before);
    }

    const said = hostPortWords(word) ?? withLine(word, before, codeWord);

    if (said !== undefined) {
        return said;
    }

    if (HASH.test(word)) {
        return hashWords(word, before);
    }

    // The `--` that ends a command's own options says nothing.
    if (word === "--") {
        return "";
    }

    const tag = /^<\/?([A-Za-z][\w-]*)[^<>]*>$/.exec(word);

    if (tag !== null) {
        return tag[1];
    }

    if (/^-[A-Za-z]{1,3}$/.test(word)) {
        return `dash ${spell(word.slice(1))}`;
    }

    if (/^--?[A-Za-z][\w-]*(?:=\S*)?$/.test(word)) {
        return flagWords(word);
    }

    const scoped = /^@[\w.-]+\/([\w.-]+)$/.exec(word);

    if (scoped !== null) {
        return identifierWords(scoped[1]);
    }

    if (/[/\\]/.test(word)) {
        if (isPath(word, true)) {
            return pathWords(word, before);
        }

        return /^[\w.@+/\\-]+$/.test(word) ? slashWords(word) : undefined;
    }

    const glob = /^\*\.([A-Za-z]\w{0,7})$/.exec(word);

    if (glob !== null) {
        return `${extensionWords(glob[1])} files`;
    }

    const call = /^\$?([A-Za-z_][\w$.]*)\(\)$/.exec(word);
    const name = call?.[1] ?? word.replace(/^\$(?=[A-Za-z_])/, "");

    if (LETTERED.has(name)) {
        return spell(name);
    }

    if (/^\.?[\w.-]*\w\.[A-Za-z]\w*$|^\.[A-Za-z][\w-]*$/.test(name)) {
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

/** Symbols that make a code span code to skip, not words to read; a flag's `=` (`--port=3000`) is not one. */
const CODE_SYMBOLS = /[=(){};|[\]<>`]|&&/;

/**
 * Whether a word is a command run by its path: a script with a known extension (`./deploy.sh`), a name right after
 * `./` (`./deploy`), or a name in a `bin` folder (`~/bin/tool`, `/usr/local/bin/node`).
 */
function commandPath(word) {
    if (!/[/\\]/.test(word) || /[/\\]$/.test(word)) {
        return false;
    }

    const last = pathNames(word).at(-1) ?? "";

    return (
        fileWords(last, true) !== undefined ||
        /^\.[/\\][^/\\]+$/.test(word) ||
        /(?:^|[/\\])s?bin[/\\][^/\\]+$/.test(word)
    );
}

/**
 * Whether a whole code span is one path with spaces: it starts with PATH_START, its first word is not a command
 * (`./deploy.sh config/prod.yaml` is a command and its argument), it has no flag and no second path start after a
 * space, and it ends in a file name (`/Users/me/Library/Application support/app/config.json`) or each name after a
 * space starts with a capital (`C:\Program Files`, `~/My Documents`).
 */
function spacedPath(text) {
    const last = pathNames(text).at(-1) ?? "";

    return (
        PATH_START.test(text) &&
        !commandPath(text.slice(0, text.indexOf(" "))) &&
        !/\s(?:-|[/\\~]|\.\.?[/\\]|[A-Za-z]:[/\\])/.test(text) &&
        isPath(text, false) &&
        (fileWords(last, true) !== undefined || !/\s[^A-Z]/.test(text))
    );
}

/** A code span as words: a technical word by its rules, a short command word by word, longer code as "some code". */
function codeText(raw, before) {
    const text = raw.replace(/\s+/g, " ").trim();

    if (text === "") {
        return "";
    }

    if (text.length <= MAX_WORD) {
        if (!text.includes(" ")) {
            const said = codeWord(text, before);

            if (said !== undefined) {
                return said;
            }
        } else if (spacedPath(text)) {
            return pathWords(text, before);
        }
    }

    if (
        text.length > 40 ||
        CODE_SYMBOLS.test(text.replace(/(^| )(--?[A-Za-z][\w-]*)=/g, "$1$2 "))
    ) {
        return "some code";
    }

    let context = tail(before);

    return text
        .split(" ")
        .map((word, at) => {
            // A command run by its path (`./deploy`, `~/bin/tool`) is its name, not "the deploy folder".
            const command =
                at === 0 && !/[/\\]$/.test(word) && /[/\\]/.test(word) && isPath(word, true)
                    ? pathNames(word).at(-1)
                    : undefined;
            const said =
                (command !== undefined && fileWords(command, false) === undefined
                    ? identifierWords(command)
                    : codeWord(word, context)) ?? word;

            context = tail(`${context} ${said}`);

            return said;
        })
        .join(" ");
}

/** Whether a link's label is only an address, as an autolink's is; a label with more words is read as words. */
const bareLink = (token) =>
    token.text === token.href ||
    token.text === token.raw ||
    (URL_START.test(token.text ?? "") && !/\s/.test((token.text ?? "").trim()));

/** Inline tokens as words; `prior` is what came before them, for the rules that look back. */
function inline(tokens, prior = "") {
    const out = [];
    // The tail of what is said so far, kept short as it grows, so each token looks back at the same cost.
    let recent = tail(prior);

    const say = (piece) => {
        out.push(piece);
        recent = tail(recent + piece);
    };

    const context = () => recent;
    // Prose and Markdown escapes as one run, so a path with `\.` or `\_` in it stays one word.
    const run = [];
    // Inside an inline `<script>` or `<style>` element: its tags are tokens of their own, and what is between is not said.
    let skipping;

    const flush = () => {
        if (run.length > 0) {
            const prose = run.join("");

            run.length = 0;
            say(phonetic ? proseText(prose, context()) : prose);
        }
    };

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

        if (token.type === "escape") {
            run.push(phonetic ? (token.raw ?? "") : (token.text ?? ""));
            continue;
        }

        if (token.type === "text" && !Array.isArray(token.tokens)) {
            run.push(decodeEntities((token.text ?? "").replace(/\n/g, " ")));
            continue;
        }

        flush();

        switch (token.type) {
            case "checkbox":
                break;
            case "br":
                say("\n");
                break;
            case "html":
                say(decodeEntities(htmlText(withoutScripts(token.text ?? ""))));
                break;
            case "image":
                say(decodeEntities(token.text ?? ""));
                break;

            case "codespan": {
                const code = decodeEntities(token.text ?? "");

                say(phonetic ? codeText(code, context()) : code.replace(/\n/g, " "));
                break;
            }

            case "link":
                say(
                    phonetic && !/^mailto:/i.test(token.href ?? "") && bareLink(token)
                        ? urlWords(token.href ?? "", context())
                        : inline(token.tokens, context()),
                );
                break;
            default:
                // A line break inside a paragraph is a space; `<br>` above is the one that ends a line.
                say(
                    Array.isArray(token.tokens)
                        ? inline(token.tokens, context())
                        : decodeEntities((token.text ?? "").replace(/\n/g, " ")),
                );
        }
    }

    flush();

    return out.join("");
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
                out.push(phonetic ? "a code block" : "(code)");
                break;
            case "html":
                out.push(decodeEntities(htmlText(withoutScripts(token.text ?? ""))));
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
                out.push(
                    Array.isArray(token.tokens)
                        ? inline(token.tokens)
                        : decodeEntities(token.text ?? ""),
                );
        }
    }

    return out;
}

/** A line drawn with table characters only: `|---|:--:|`, `+----+`. Box drawing goes in `unadorned` first. */
const RULE_LINE = /^[\s|:+=\-_*~]{3,}$/;

/** Emoji and drawing symbols go; arrows are "to" and "from"; ©, ®, and ™ stay. */
function unadorned(text) {
    return text
        .replace(/\s*[→⇒⟶➜➡]\s*/g, " to ")
        .replace(/\s*[←⇐⟵⬅]\s*/g, " from ")
        .replace(/(?![©®™])[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}─-▟■-◿•‣⁃∙·✓✔✗✘]/gu, " ")
        .replace(/[\u200d\ufe0e\ufe0f\u20e3\u{1F3FB}-\u{1F3FF}]/gu, "");
}

/** A word that a rule adds and the answer also says: "the no audit flag flag" is "the no audit flag". */
const twice = (text) =>
    text
        .replace(/\bflag\s+(?=(?:flag|option|switch)s?\b)/gi, "")
        .replace(/\bfolder\s+(?=(?:folder|directory)s?\b)/gi, "");

/** Markdown as lines of text, technical words said aloud when `phonetic`, capped at `maxChars`. */
function textOf(markdown, maxChars, said) {
    const source = String(markdown ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/<\/?session-output>/g, "\n");

    if (source.trim() === "") {
        return "";
    }

    phonetic = said;

    let paragraphs;

    try {
        paragraphs = blocks(new Lexer({ gfm: true }).lex(source));
    } finally {
        phonetic = true;
    }

    let plain = paragraphs
        .map((paragraph) =>
            (said ? twice(unadorned(paragraph)) : paragraph)
                .split("\n")
                .map((line) => line.replace(/\s+/g, " ").trim())
                .filter((line) => line !== "" && !(said && RULE_LINE.test(line)))
                .join("\n"),
        )
        .filter((paragraph) => paragraph !== "")
        .join("\n\n");

    if (plain.length > maxChars) {
        const limit = Math.max(1, maxChars - 1);
        const slice = plain.slice(0, limit);
        const cut = slice.lastIndexOf(" ");

        plain = `${(cut > limit * 0.7 ? slice.slice(0, cut) : slice).trimEnd()}…`;
    }

    return plain;
}

/**
 * PiP's Markdown as plain text to speak: code blocks become "a code block" and code spans with symbols "some code",
 * links and images their words, technical words (paths, URLs, commit hashes, flags, identifiers) are said as a person
 * would, emoji and table rules go, entities are decoded, and the result is capped at `maxChars` (about 2,000).
 */
export function speechText(markdown, maxChars = 2000) {
    return textOf(markdown, maxChars, true);
}

/**
 * PiP's Markdown as plain text for a screen reader, which says text its own way: as `speechText`, but code blocks
 * become "(code)" and every other word stays as written.
 */
export function plainText(markdown, maxChars = 2000) {
    return textOf(markdown, maxChars, false);
}
