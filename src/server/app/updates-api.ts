/**
 * `host.updates`: updates of Pi Pocket itself. A module says when to look and what to show. An install takes the owner's
 * live request, or a setting of the calling module that the owner turned on.
 */
import type { Updates, Web } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";
import { HttpError } from "../errors.ts";

export function updatesApi(app: PocketApp): Updates {
    /** The owner's own choice: a value they saved for this module's setting, not a default that the module wrote. */
    const turnedOn = (web: Web, setting: string): boolean =>
        app.config.extensionSettings(app.webs.identity(web))[setting] === true &&
        web.setting(setting) === true;

    return Object.freeze({
        status: () => app.updates.status(),
        check: (signal) => app.updates.check(signal),
        subscribe: (listener) => app.updates.subscribe(listener),
        apply: async (request, options) => {
            const { name } = app.webs.request(request, "owner");

            return app.updates.apply({
                confirmWarning: options?.confirmWarning === true,
                allowBusy: options?.allowBusy === true,
                by: `asked by ${name}`,
            });
        },
        applyUnattended: async (web, setting, stillWanted) => {
            const refused = () =>
                turnedOn(web, setting)
                    ? undefined
                    : "The owner has not turned on updates by themselves.";
            const reason = refused();

            if (reason !== undefined) {
                throw new HttpError(403, reason);
            }

            return app.updates.apply({
                by: "installed by itself",
                stillWanted: () => refused() ?? stillWanted?.(),
            });
        },
        followBetas: (web, setting) => {
            const beta = turnedOn(web, setting);

            if (app.updates.beta === beta) {
                return false;
            }

            app.updates.setBeta(beta);

            return true;
        },
    } satisfies Updates);
}
