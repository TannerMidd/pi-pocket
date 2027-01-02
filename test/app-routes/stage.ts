import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Match routes.md. The two modules share no runtime imports. */
export function stage(folder: string) {
    const parts = join(import.meta.dirname, "../../contrib/app-parts");
    const source = join(parts, "examples/folio");

    for (const name of ["folio", "folio-jump"]) {
        const dest = join(folder, name);

        mkdirSync(dest, { recursive: true });
        copyFileSync(join(source, `${name}.ts`), join(folder, `${name}.ts`));
        copyFileSync(join(source, "public.d.ts"), join(dest, "public.d.ts"));

        for (const file of [
            "app-parts.d.ts",
            "peer.d.ts",
            name === "folio" ? "app-parts.js" : "peer.js",
        ]) {
            copyFileSync(join(parts, file), join(dest, file));
        }

        for (const file of name === "folio"
            ? ["address.js", "index.js", "style.css"]
            : ["index.js"]) {
            copyFileSync(join(source, name, file), join(dest, file));
        }
    }
}
