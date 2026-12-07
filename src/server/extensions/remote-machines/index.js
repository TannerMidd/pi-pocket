// Remote machines browser module: owner-only Machines sheet with two sections —
// "SSH machines" and "Other Pi Pockets" — registered in the menu and launcher.
import { SshMachinesSection } from "./machines.js";
import { createPocketsStore, usePocketsSection } from "./pockets.js";

export const pocketApi = 2;

/** Server stack icon (24x24 stroked SVG path). */
const MACHINES_PATH = "M2 4h20v6H2z M2 14h20v6H2z M6 7h.01 M6 17h.01";

export default function setup(pocket) {
    const { html, useState } = pocket;

    if (typeof pocket.style === "function") {
        pocket.style("style.css");
    }

    const pocketsStore = createPocketsStore(pocket);

    pocket.onDispose(pocket.on("changed", pocketsStore.refresh));

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        const onVisible = () => {
            if (document.visibilityState === "visible") {
                pocketsStore.refresh();
            }
        };

        document.addEventListener("visibilitychange", onVisible);
        pocket.onDispose(() => document.removeEventListener("visibilitychange", onVisible));
    }

    function MachinesSheet({ close } = {}) {
        const [subviewOpen, setSubviewOpen] = useState(false);
        const pocketsView = usePocketsSection(pocket, pocketsStore);

        return html`<div class="rm-sheet">
            <${SshMachinesSection}
                pocket=${pocket}
                closeSheet=${close}
                onSubviewChange=${setSubviewOpen}
            />
            ${!subviewOpen && pocketsView}
        </div>`;
    }

    pocket.sheet({ id: "machines", title: "Machines", wide: true, component: MachinesSheet });

    if (typeof pocket.menu === "function") {
        pocket.menu({
            id: "machines",
            label: "Machines",
            hint: "SSH machines and other Pi Pockets",
            sheet: "machines",
        });
    }

    if (typeof pocket.launcher === "function") {
        pocket.launcher({
            id: "machines",
            label: "Machines",
            detail: "Connect to SSH machines or open other Pi Pockets",
            iconPath: MACHINES_PATH,
            keywords: ["machines", "ssh", "pockets", "remote", "peers"],
            sheet: "machines",
        });
    }
}
