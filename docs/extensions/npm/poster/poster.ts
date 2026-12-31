/** Fit a headline on a poster and choose contrasting colors. */
import type { Host, Web } from "pi-pocket";
import type { Measure } from "@example/poster/contract";
import { columns } from "./poster.mjs";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    const measure: Measure = { columns };

    web.provide(measure, { capability: "poster-width" });
    web.client("poster", { access: "owner" });
    web.route(
        "POST",
        "measure",
        ({ body }) => {
            if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 64) {
                throw web.error(400, "Enter a short headline.");
            }

            return { columns: measure.columns(body.title) };
        },
        { access: "owner" },
    );
}
