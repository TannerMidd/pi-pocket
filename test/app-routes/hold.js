// An out-of-date caller. Hold a choice through a real in-tab session change, then try it.
import { peer } from "./peer.js";

export default function setup(pocket) {
    let held;

    pocket.launcher({
        id: "hold",
        label: "Hold Folio choice and switch",
        run() {
            const service = peer(pocket, "folio", 1, { open: true });
            const session = pocket.conversationId();
            const document = { doc: 7, detail: { version: 1, tab: "preview" } };
            const twin = pocket
                .use("core:session-list")
                .get()
                .sessions.find((s) => s.title === "Twin");

            held = () => service.open({ session, document });
            pocket.openConversation(twin.id);
        },
    });
    pocket.launcher({
        id: "retry",
        label: "Try held Folio choice",
        run() {
            pocket.notify("info", held() ? "Wrong target" : "Old choice refused");
        },
    });
}
