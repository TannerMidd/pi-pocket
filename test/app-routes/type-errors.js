import { peer } from "./peer.js";

/** @param {import("pi-pocket").Pocket} pocket */
export function wrong(pocket) {
    /** @type {typeof peer<import("./public.d.ts").Folio>} */
    const lookup = peer;
    const service = lookup(pocket, "folio", 1, { open: true });

    // @ts-expect-error Only the declared version.
    lookup(pocket, "folio", 2, { open: true });
    // @ts-expect-error No fragment or path.
    service?.open("7.2.preview");
    // @ts-expect-error No tab without a version.
    service?.open({ session: 3, document: { doc: 7, detail: { tab: "facts" } } });
    // @ts-expect-error No peer-specific tab name.
    service?.open({ session: 3, document: { doc: 7, detail: { version: 2, tab: "edit" } } });
    // @ts-expect-error The caller must supply its local session check.
    service?.open({ document: { doc: 7, detail: null } });
    // @ts-expect-error The session is not a part of the address.
    service?.open({ session: 3, document: { doc: 7, detail: null, session: 3 } });

    /** @type {import("./app-parts.d.ts").ContributeTo<import("./public.d.ts").Tabs>} */
    const contribute = pocket.contribute;

    contribute("folio.tabs-v1", {
        id: "wrong",
        title: "Wrong",
        component({ actions, model }) {
            // @ts-expect-error The view cannot redirect the parent.
            actions.select({ doc: 9, detail: null });

            // @ts-expect-error The view cannot read the piece.
            return model.piece;
        },
    });
}
