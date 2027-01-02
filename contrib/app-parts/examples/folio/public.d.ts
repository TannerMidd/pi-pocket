/** A document in the current session only. Absent children are distinct destinations. */
export type Tab = "preview" | "facts";
export type Detail = Readonly<{ version: number; tab: Tab | null }>;
export type DocumentTarget = Readonly<{ doc: number; detail: Detail | null }>;

/** Local check only. The chosen session never goes into the page state. */
export type Choice = Readonly<{ session: number; document: DocumentTarget }>;

/** Only for a person's choice. True means requested, not a receipt from the host. */
export interface Folio {
    module: "folio";
    api: 1;
    methods: { open(target: Choice): boolean };
}

/** A replacement can change tabs, not pick a different document or version. */
export interface Tabs {
    module: "folio";
    views: "tabs-v1";
    model: { tab: Tab | null };
    actions: { select(tab: Tab): void };
}
