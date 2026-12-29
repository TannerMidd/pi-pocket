// Moving through the list with the arrow keys.
const OPEN_ROWS = ".session-group:not(.kept, .closed) .session-row";

/** The first session that shows, from the search. */
export const VISIBLE_SESSION = `${OPEN_ROWS}[data-id] > .session`;

/** Move the focus only. Enter or Space opens the session or changes tabs. Leave Alt+arrows to the app. */
export function moveFocus(event) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) {
        return;
    }

    const tabs = event.currentTarget.matches("[role=tablist]");
    const keys = tabs ? ["ArrowLeft", "ArrowRight", "Home", "End"] : ["ArrowUp", "ArrowDown"];
    const selector = tabs ? "[role=tab]" : `${OPEN_ROWS} > :is(.session, .family-more)`;

    if (!keys.includes(event.key) || !event.target.matches(selector)) {
        return;
    }

    const buttons = [...event.currentTarget.querySelectorAll(selector)];
    const index = buttons.indexOf(event.target);
    const next = {
        ArrowLeft: (index + buttons.length - 1) % buttons.length,
        ArrowRight: (index + 1) % buttons.length,
        Home: 0,
        End: buttons.length - 1,
        ArrowUp: index - 1,
        ArrowDown: index + 1,
    }[event.key];

    if (index >= 0 && buttons[next]) {
        event.preventDefault();
        buttons[next].focus();
    }
}
