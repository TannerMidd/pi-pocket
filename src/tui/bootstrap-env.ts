/**
 * Process-startup secret capture (finding 2): imported first by `src/tui/main.ts` so `PI_POCKET_TOKEN` and
 * `OSC7577_TOKEN` are captured and deleted from `process.env` before any dependency that might spawn a child loads.
 */
import { captureEnvSecrets, type EnvSecrets } from "./env.ts";

export const bootstrapSecrets: EnvSecrets = captureEnvSecrets(process.env);
