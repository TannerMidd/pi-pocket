/** The playbook: how to turn "make the app …" into a change that works. An agent reads it only when a person asks. */
import { join } from "node:path";
import { APP_ROOT } from "./app-root.ts";

/** The playbook's absolute path. */
export const TRANSFORM_GUIDE = join(APP_ROOT, "src", "server", "guides", "transform.md");
