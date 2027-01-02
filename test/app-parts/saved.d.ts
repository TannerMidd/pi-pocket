import type { PageLinks } from "./app-parts.d.ts";

export type Section = "all" | "pinned";

/** The contract a second author gets. No session title, content, path or host implementation. */
export interface Saved {
    module: "saved";
    views: "list" | "tabs";
    model: { section: Section; count: number };
    actions: PageLinks<Section> & { home: () => void };
}
