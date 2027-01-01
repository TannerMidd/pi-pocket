// Lets a showcase's own tests import `pi-pocket` and `pi-pocket/*` from this checkout, with no change to the showcase:
// `node --import <this file> --test test/*.test.ts` in the showcase's folder. It resolves each such import as a file of
// this package would (a self-reference through `package.json#exports`).
import { registerHooks } from "node:module";

const SELF = new URL("../../package.json", import.meta.url).href;

registerHooks({
    resolve: (specifier, context, next) =>
        specifier === "pi-pocket" || specifier.startsWith("pi-pocket/")
            ? next(specifier, { ...context, parentURL: SELF })
            : next(specifier, context),
});
