/** Pi Durable for an edit of a built-in module: the real package, which checks each document before it is defined. */
import * as durable from "@earendil-works/pi-durable";
import { checkEditDocument } from "./extension-document-imports.ts";

export * from "@earendil-works/pi-durable";

export const defineDoc = ((definition: Parameters<typeof durable.defineDoc>[0]) => {
    checkEditDocument(import.meta.url, definition.kind, definition.version);

    return durable.defineDoc(definition);
}) as typeof durable.defineDoc;

export const defineDocFamily = ((definition: Parameters<typeof durable.defineDocFamily>[0]) => {
    checkEditDocument(import.meta.url, definition.kind, definition.version);

    return durable.defineDocFamily(definition);
}) as typeof durable.defineDocFamily;
