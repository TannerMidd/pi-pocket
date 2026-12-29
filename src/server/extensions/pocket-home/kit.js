// What Home's parts share: the app's facts for it, the minute, and key caps.
const APPLE = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
const MOD = APPLE ? "⌘" : "Ctrl";
const MINUTE = 60_000;

export function createKit(pocket) {
    const { html, useEffect, useReducer } = pocket;
    /** Asked for each time, as a service can change. */
    const home = () => pocket.use("core:home");

    /** The facts, drawn again when one changes. */
    function useHome() {
        const [, draw] = useReducer((count) => count + 1, 0);

        useEffect(() => home().subscribe(draw), []);

        return home().get();
    }

    /** Draw again as each minute turns, for the ages of the sessions. */
    function useMinute() {
        const [, draw] = useReducer((count) => count + 1, 0);

        useEffect(() => {
            let timer;

            const wait = () => {
                timer = setTimeout(
                    () => {
                        draw();
                        wait();
                    },
                    MINUTE - (Date.now() % MINUTE),
                );
            };

            wait();

            return () => clearTimeout(timer);
        }, []);
    }

    /** A shortcut as key caps: `Keys keys="Mod K"`. */
    const Keys = ({ keys }) =>
        keys.split(" ").map((key) => html`<kbd>${key === "Mod" ? MOD : key}</kbd>`);

    return { home, useHome, useMinute, Keys };
}
