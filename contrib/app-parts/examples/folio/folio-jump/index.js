// Independent consumer. No reader code, artifact access, page id or address grammar.
import { peer, PeerUnavailableError } from "./peer.js";

export const pocketApi = 2;

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { h } = pocket;
    /** @type {typeof peer<import("./public.d.ts").Folio>} */
    const lookup = peer;
    /** @type {import("./app-parts.d.ts").ContributeTo<import("./public.d.ts").Tabs>} */
    const contribute = pocket.contribute;

    /** @param {string} label @param {() => void} run */
    function button(label, run) {
        return h(
            "button",
            {
                class: "button",
                onClick: (event) => {
                    if (event.isTrusted) {
                        run();
                    }
                },
            },
            label,
        );
    }

    contribute("folio.tabs-v1", {
        id: "switch",
        title: "One-button switch",
        component({ model, actions }) {
            const preview = model.tab !== "preview";

            return button(preview ? "Read this version" : "Check size", () =>
                actions.select(preview ? "preview" : "facts"),
            );
        },
    });
    pocket.page({
        id: "jump",
        title: "Folio shortcuts",
        component() {
            const [, redraw] = pocket.useState(0);
            const [session] = pocket.useState(pocket.conversationId());
            const [input, setInput] = pocket.useState("1");
            const [notice, say] = pocket.useState("");
            let mounted = false;

            pocket.useLayoutEffect(() => pocket.onService("folio", () => redraw((n) => n + 1)), []);
            pocket.useLayoutEffect(() => {
                mounted = true;

                return () => {
                    mounted = false;
                };
            });

            const reader = lookup(pocket, "folio", 1, { open: true });
            const version = Number(input);

            /** @param {number} doc */
            function open(doc) {
                if (!mounted || !session || session !== pocket.conversationId() || !reader) {
                    return;
                }

                if (!/^[1-9]\d{0,15}$/.test(input) || !Number.isSafeInteger(version)) {
                    say("Enter a positive version number.");

                    return;
                }

                /** @type {import("./public.d.ts").DocumentTarget} */
                const document = { doc, detail: { version, tab: "preview" } };

                try {
                    if (!reader.open({ session, document })) {
                        say("Document or version unavailable in this session.");
                    }
                } catch (error) {
                    say(
                        error instanceof PeerUnavailableError
                            ? "Folio changed. Pick again."
                            : "Could not open Folio.",
                    );
                }
            }

            if (!session || session !== pocket.conversationId()) {
                return h("p", {}, "Open shortcuts from a session.");
            }

            return h(
                "section",
                { "aria-label": "Folio shortcuts" },
                h(
                    "label",
                    {},
                    "Version ",
                    h("input", {
                        inputMode: "numeric",
                        maxLength: 16,
                        value: input,
                        onInput: (event) => {
                            say("");
                            setInput(event.currentTarget.value);
                        },
                    }),
                ),
                reader
                    ? [7, 8].map((doc) =>
                          h(
                              "p",
                              { key: doc },
                              button(`Read document ${doc}`, () => open(doc)),
                          ),
                      )
                    : h("p", {}, "Folio unavailable. You can still use Artifacts."),
                h("p", { role: "status" }, notice),
                pocket.use("core:media").available("artifacts") &&
                    button("All session artifacts", () =>
                        pocket.use("core:media").open("artifacts"),
                    ),
            );
        },
    });
    pocket.launcher({ id: "jump", label: "Folio shortcuts", page: "jump" });
}
