// What a widget shows of itself outside its page: its name, its short value ("12:41", "3 left"), whether it needs the
// person, and its symbol. The layer writes it; the bar, the pills, the library, and the sidebar draw it. Not kept.
import { useEffect, useState } from "preact/hooks";
import { store } from "./store.js";
import { html } from "./ui.js";
import { timeLeft } from "./widget-places.js";

const said = new Map();

/** What is known of a widget that is open here now, or nothing. */
export const saidOf = (id) => said.get(id) ?? {};

/** Note something of it. The sidebar draws again only for what it shows (`state.widgetSaid`). */
export function say(id, patch) {
    const before = saidOf(id);

    said.set(id, { ...before, ...patch });

    const shown = ["short", "needs", "rang"].some(
        (key) => key in patch && JSON.stringify(patch[key]) !== JSON.stringify(before[key]),
    );

    store.set(shown ? { widgetSaid: (store.state.widgetSaid ?? 0) + 1 } : {});
}

export const unsay = (id) => said.delete(id);

/** Something in it waits for the person. */
export const wants = (id) => Boolean(saidOf(id).needs || saidOf(id).rang);

/** The short value of a widget. The app counts down itself, so it is right while the page sleeps. */
export function Short({ id }) {
    const [, tick] = useState(0);
    const { short } = saidOf(id);
    const until = short?.until;

    useEffect(() => {
        if (until) {
            const timer = setInterval(() => tick((n) => n + 1), 500);

            return () => clearInterval(timer);
        }
    }, [until]);

    return short
        ? html`<span class="widget-short" data-tone=${short.tone}>${until ? timeLeft(until) : short.text}</span>`
        : null;
}

/** Symbols by the words of a name: what the small tools that people make are about. The first that fits. */
const SYMBOLS = [
    [/\b(focus|timer|pomodoro|clock|time|countdown|stopwatch)/i, "clock"],
    [/\b(grocer|shopping|list|to-?dos?|tasks?|check|chores?|habits?)/i, "check"],
    [/\b(sound|music|noise|audio|radio|play)/i, "play"],
    [/\b(mix|calc|tip|split|convert|rate|price|cost|budget|loan|dial|knob)/i, "sliders"],
    [/\b(agents?|build|status|deploy|health|monitor|uptime|usage|stats?|chart|metrics?)/i, "pulse"],
    [/\b(notes?|journal|diary|draft|write|snippets?)/i, "file"],
    [/\b(poll|vote|team|people|standup|retro|who)/i, "users"],
    [/\b(colou?rs?|palette|paint|draw|theme)/i, "palette"],
    [/\b(trip|travel|map|world|weather)/i, "globe"],
    [/\b(board|kanban|calendar|week|month|plan)/i, "grid"],
];

/** An icon of `ui.js` for a widget, so that a person tells their favorites apart; the puzzle piece for the others. */
export const symbolOf = (name) => SYMBOLS.find(([words]) => words.test(name))?.[1] ?? "widget";
