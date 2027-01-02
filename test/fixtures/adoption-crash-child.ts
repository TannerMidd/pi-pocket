// The start of a Pi Pocket that stops just before the marker of the one-time adoption (`adoption.test.ts`).
import { ConfigStore } from "../../src/server/config.ts";
import { openApp, scriptedModel } from "../helpers.ts";

ConfigStore.prototype.setApprovalsAdopted = function () {
    process.exit(72);
};

await openApp(scriptedModel(), process.argv[2]!);
