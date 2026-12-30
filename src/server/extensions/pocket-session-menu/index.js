// The menu of a session: which rows there are, in what order, and what follows one that worked. Edit `rows` to change
// that. `stock` is the app's own menu for this session and this person now, as data that cannot change: groups of
// `{ id, intent, after }`. Give back groups like it. The app draws them, checks each press, and does what the row says.
// To change how the menu looks, contribute a component to the same screen: that is another choice.
export const pocketApi = 2;

/** For example, `stock.toReversed()` puts Archive first. */
export const rows = ({ stock }) => stock;

export default function setup(pocket) {
    pocket.contribute("screen:core:sheet:session", {
        id: "rows",
        title: "Session menu",
        behavior: rows,
    });
}
