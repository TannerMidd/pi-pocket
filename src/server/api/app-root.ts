/** Where Pi Pocket's own files are: a module can name a guide or a script that comes with the app. Read them only. */
import { fileURLToPath } from "node:url";

/** The folder with `docs/`, `src/`, and `web/`. In an npm install, `node_modules/` can be above it. */
export const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
