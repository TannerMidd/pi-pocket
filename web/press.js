// One press by a person does one thing. A script's click does nothing, also one made while a real press goes on, and a
// press that did something is used up, whoever asks next: the app's own button, or a view's.

const used = new WeakSet();

/** Take the press that `event` is, for the one thing it does now. False when it is no real press, or not anymore. */
export function takePress(event) {
    // eventPhase is 0 once dispatch ends, including in a later timer.
    if (!event?.isTrusted || !event.eventPhase || used.has(event)) {
        return false;
    }

    used.add(event);

    return true;
}
