// How Find decides what matches. A rule is plain data that a module can give (`data.match` of a contribution to
// `screen:core:sheet:find`), and Find's own is one too. The app alone runs it, over text that no module gets: no code
// and no pattern of a module runs here, and nothing says what matched or which switches are on. Pure, for the browser and `discover.mjs`.

/** A rule as the app keeps it: nothing of its author's object, and nothing that a page can add to every object. */
const kept = (rule) => Object.freeze(Object.assign(Object.create(null), rule));

/** Find's own rule: what the person typed, as it is, anywhere in the text. */
export const STOCK_MATCH = kept({ text: "part" });

/** What the size of a rule and of a search can cost: each word goes through the rule for each entry. */
const RULES_MAX = 16;
const WORDS_MAX = 12;
const PREFIX = /^\S{1,24}$/;
const TOGGLES_MAX = 3;
const TOGGLE = /^[a-z0-9][a-z0-9-]{0,23}$/;
/** What a switch is called: with a letter or digit, and nothing that breaks the line or turns the text around it. */
const LABEL =
    /^(?=.*[\p{L}\p{N}])(?!\s)[^\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]{1,24}(?<!\s)$/u;

const HOW = ["part", "start", "word"];
const CASES = ["ignore", "exact"];
const ROLES = ["user", "assistant", "other"];
const LETTER = /[\p{L}\p{M}\p{N}_]/u;

const rule = { $ref: "#/$defs/rule" };
const rules = { type: "array", minItems: 1, maxItems: RULES_MAX, items: rule };
const shape = (properties, required = Object.keys(properties)) => ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
});

/** The language, for discovery. `readMatch` is what checks a rule. */
export const MATCH_SCHEMA = Object.freeze({
    oneOf: [
        rule,
        shape({
            toggles: {
                type: "array",
                minItems: 1,
                maxItems: TOGGLES_MAX,
                items: shape(
                    {
                        id: { type: "string", pattern: TOGGLE.source },
                        label: { type: "string", pattern: LABEL.source },
                        default: { type: "boolean" },
                    },
                    ["id", "label"],
                ),
            },
            rule,
        }),
    ],
    $defs: {
        rule: {
            oneOf: [
                shape({ text: { enum: HOW }, case: { enum: CASES } }, ["text"]),
                shape({ speaker: { enum: HOW }, case: { enum: CASES } }, ["speaker"]),
                shape({ role: { enum: ROLES } }),
                shape({ every: rule }),
                shape({ some: rule }),
                shape({ not: rule }),
                shape({ all: rules }),
                shape({ any: rules }),
                shape({
                    prefix: { type: "string", pattern: PREFIX.source },
                    then: rule,
                    else: rule,
                }),
                shape({ when: { type: "string", pattern: TOGGLE.source }, then: rule, else: rule }),
            ],
        },
    },
});

/** The switches of a rule, checked: plain names for the app to draw. */
function readToggles(given) {
    if (!Array.isArray(given) || given.length === 0 || given.length > TOGGLES_MAX) {
        throw new Error(`match.toggles: a list of 1 to ${TOGGLES_MAX} switches`);
    }

    const toggles = Array.from(given, (each, i) => {
        const refuse = (why) => new Error(`match.toggles[${i}]: ${why}`);

        if (typeof each !== "object" || each === null) {
            throw refuse('give a switch, such as { id: "case", label: "Match case" }');
        }

        const { id, label, default: on = false, ...rest } = each;

        if (Object.keys(rest).length > 0) {
            throw refuse("a switch has only an id, a label and a default");
        }

        if (typeof id !== "string" || !TOGGLE.test(id)) {
            throw refuse("id is 1 to 24 small letters, digits and -");
        }

        if (typeof label !== "string" || !LABEL.test(label)) {
            throw refuse("label is 1 to 24 characters on 1 line, with a letter or digit");
        }

        if (typeof on !== "boolean") {
            throw refuse("default is true or false");
        }

        return kept({ id, label, default: on });
    });

    for (const name of ["id", "label"]) {
        if (new Set(toggles.map((each) => each[name])).size < toggles.length) {
            throw new Error(`match.toggles: each switch has its own ${name}`);
        }
    }

    return Object.freeze(toggles);
}

/**
 * A frozen copy of a rule, checked. The limit on its parts also limits how deep it goes. Throws in words for its author.
 */
export function readMatch(given) {
    let count = 0;
    const asked = new Set();

    const read = (value, at) => {
        const refuse = (why) => new Error(`${at}: ${why}`);

        if (++count > RULES_MAX) {
            throw new Error(`match: a rule has up to ${RULES_MAX} parts`);
        }

        if (typeof value !== "object" || value === null || Array.isArray(value)) {
            throw refuse('give a rule, such as { text: "part" }');
        }

        const kind = Object.keys(value).sort().join();
        const inner = (name) => read(value[name], `${at}.${name}`);
        const branches = () => ({ then: inner("then"), else: inner("else") });

        const one = (name, options) => {
            if (!options.includes(value[name])) {
                throw refuse(`${name} is one of ${options.join(", ")}`);
            }

            return { [name]: value[name] };
        };

        switch (kind) {
            case "text":
            case "speaker":
                return kept(one(kind, HOW));
            case "case,text":
            case "case,speaker":
                return kept({
                    ...one(kind.slice("case,".length), HOW),
                    ...one("case", CASES),
                });
            case "role":
                return kept(one(kind, ROLES));
            case "every":
            case "some":
            case "not":
                return kept({ [kind]: inner(kind) });
            case "all":
            case "any":
                if (!Array.isArray(value[kind]) || value[kind].length === 0) {
                    throw refuse(`${kind} is a list of rules`);
                }

                return kept({
                    [kind]: Object.freeze(
                        Array.from(value[kind], (each, i) => read(each, `${at}.${kind}[${i}]`)),
                    ),
                });
            case "else,prefix,then":
                if (typeof value.prefix !== "string" || !PREFIX.test(value.prefix)) {
                    throw refuse("prefix is 1 to 24 characters with no spaces");
                }

                return kept({ prefix: value.prefix.toLowerCase(), ...branches() });
            case "else,then,when":
                if (typeof value.when !== "string" || !TOGGLE.test(value.when)) {
                    throw refuse("when is the id of a switch in match.toggles");
                }

                asked.add(value.when);

                return kept({ when: value.when, ...branches() });
            default:
                throw refuse(
                    "give 1 of text, speaker, role, every, some, not, all, any, or prefix or when with then and else. case goes with text or speaker, and toggles with 1 whole rule, as { toggles, rule }",
                );
        }
    };

    const wrapped =
        typeof given === "object" &&
        given !== null &&
        Object.keys(given).sort().join() === "rule,toggles";
    const toggles = wrapped ? readToggles(given.toggles) : [];
    const match = wrapped ? read(given.rule, "match.rule") : read(given, "match");

    // A switch that does nothing, or a question that no switch answers, is a mistake: say so before a person sees it.
    for (const id of asked) {
        if (!toggles.some((each) => each.id === id)) {
            throw new Error(`match: when "${id}" has no switch in match.toggles`);
        }
    }

    for (const { id } of toggles) {
        if (!asked.has(id)) {
            throw new Error(`match.toggles: no when asks for "${id}"`);
        }
    }

    return wrapped ? kept({ toggles, rule: match }) : match;
}

/** The words typed: `"2 words"` in quotes stay together. Those after the last one allowed are one phrase. */
function wordsOf(query) {
    const found = [...query.matchAll(/(?:"[^"]*(?:"|$)|[^\s"])+/g)];
    const words = found.slice(0, WORDS_MAX).map(([word]) => word);

    if (found.length > WORDS_MAX) {
        words[WORDS_MAX - 1] = query.slice(found[WORDS_MAX - 1].index);
    }

    return words.map((word) => word.replaceAll('"', "").trim()).filter(Boolean);
}

/** The character that ends before `at`, or that starts there: "" at an end of the text. */
const charBefore = (text, at) => {
    const pair = at > 1 ? text.codePointAt(at - 2) : 0;

    return pair > 0xffff ? String.fromCodePoint(pair) : text.slice(Math.max(0, at - 1), at);
};

const charAt = (text, at) => (at < text.length ? String.fromCodePoint(text.codePointAt(at)) : "");

/**
 * A text as it is, and in small letters. These can be longer than their capital, as those of "İ" are, so `place` says
 * where in the text the whole characters are that some of them came from.
 */
function letters(text) {
    let low;
    let from;

    return {
        text,
        get low() {
            return (low ??= text.toLowerCase());
        },
        place(at, length) {
            if (this.low.length === text.length || length === 0) {
                return [at, length];
            }

            if (!from) {
                from = [];

                let start = 0;

                for (const char of text) {
                    for (let left = char.toLowerCase().length; left > 0; left--) {
                        from.push(start);
                    }

                    start += char.length;
                }
            }

            const start = from[at];
            const last = from[at + length - 1];

            return [start, last + charAt(text, last).length - start];
        },
    };
}

/** Where `needle` first is in `text`, letter by letter: anywhere, where a word starts, or as whole words. */
function indexOf(text, needle, how) {
    let at = text.indexOf(needle);

    if (how === "part") {
        return at;
    }

    // An edge counts only between 2 letters or digits: `.ts` is a whole word in `app.ts`.
    const first = LETTER.test(charAt(needle, 0));
    const last = LETTER.test(charBefore(needle, needle.length));

    while (at !== -1) {
        const end = at + needle.length;

        if (
            !(first && LETTER.test(charBefore(text, at))) &&
            (how === "start" || !(last && LETTER.test(charAt(text, end))))
        ) {
            return at;
        }

        at = text.indexOf(needle, at + 1);
    }

    return -1;
}

/**
 * A search with this rule: `(entry) => spans | null`, with `entry` as `{ text, speaker, role }`, its texts as they are
 * written. `on` has the ids of the switches that are on. `spans` are the `[at, length]` in `text` that matched, first
 * one first, and empty when something else did, such as who said it.
 */
export function matcher(match, query, on = new Set()) {
    const typed = query.trim();
    const root = match.rule ?? match;
    const known = new Map();

    /** What was typed, or a part of it: its letters and its words, worked out once. */
    const typing = (needle) => {
        if (!known.has(needle)) {
            known.set(needle, { letters: letters(needle), words: wordsOf(needle) });
        }

        return known.get(needle);
    };

    /** Each of `tests` that decides something: true when all of them hold, or, for `one`, when any does. */
    const several = (tests, one) => {
        let said;

        for (const test of tests) {
            const result = test();

            // One that does not hold ends it. One that does goes on: the others can have words to mark too.
            if (result === false && !one) {
                return false;
            }

            said = result === undefined ? said : result || said === true;
        }

        return said;
    };

    /**
     * True, false, or undefined when it asks nothing, as after `from:` with no name yet: that decides nothing. `word`
     * says that `needle` is 1 of the words typed, so it is not split again.
     */
    const test = (rule, needle, entry, spans, word) => {
        const next = (each, words = needle, single = word) =>
            holds(each, words, entry, spans, single);

        const each = (inner) =>
            (word ? [needle].filter(Boolean) : typing(needle).words).map(
                (one) => () => next(inner, one, true),
            );

        if (rule.role) {
            return entry.role === rule.role;
        }

        if (rule.speaker) {
            return needle === ""
                ? undefined
                : entry.find("speaker", needle, rule.speaker, rule.case) !== null;
        }

        if (rule.text) {
            const span = needle === "" ? null : entry.find("text", needle, rule.text, rule.case);

            if (span) {
                spans.push(span);
            }

            return needle === "" ? undefined : span !== null;
        }

        if (rule.not) {
            const said = holds(rule.not, needle, entry, [], word);

            return said === undefined ? undefined : !said;
        }

        if (rule.prefix) {
            const start = typing(needle).letters;

            // Its capitals never count, and what comes after it is as it was typed.
            return start.low.startsWith(rule.prefix)
                ? next(rule.then, needle.slice(start.place(0, rule.prefix.length)[1]).trim())
                : next(rule.else);
        }

        if (rule.when) {
            return next(on.has(rule.when) ? rule.then : rule.else);
        }

        if (rule.every || rule.some) {
            return several(each(rule.every ?? rule.some), Boolean(rule.some));
        }

        return several(
            (rule.all ?? rule.any).map((one) => () => next(one)),
            Boolean(rule.any),
        );
    };

    function holds(rule, needle, entry, spans, word) {
        const from = spans.length;
        const said = test(rule, needle, entry, spans, word);

        // What only a part that did not hold found is not a reason to show the entry.
        if (said !== true) {
            spans.length = from;
        }

        return said;
    }

    /** `indexOf` once for each question about an entry: a rule that asks the same again costs nothing more. */
    const once = (entry) => {
        const fields = new Map();
        const found = new Map();

        const look = (field, needle, how, exact) => {
            if (!fields.has(field)) {
                fields.set(field, letters(entry[field]));
            }

            const all = fields.get(field);

            if (exact === "exact") {
                const at = indexOf(all.text, needle, how);

                return at === -1 ? null : [at, needle.length];
            }

            const { low } = typing(needle).letters;
            const at = indexOf(all.low, low, how);

            return at === -1 ? null : all.place(at, low.length);
        };

        return {
            role: entry.role,
            find(field, needle, how, exact = "ignore") {
                const key = `${field} ${how} ${exact} ${needle}`;

                if (!found.has(key)) {
                    found.set(key, look(field, needle, how, exact));
                }

                return found.get(key);
            },
        };
    };

    return (entry) => {
        const spans = [];

        if (
            typed === "" ||
            entry.text.trim() === "" ||
            holds(root, typed, once(entry), spans) !== true
        ) {
            return null;
        }

        return spans.sort(([a], [b]) => a - b);
    };
}
