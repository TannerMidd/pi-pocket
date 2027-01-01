// Puts fake, fixed sign-in tokens in the beta 4 fixture, and takes out its VAPID keys, so that the repository holds
// nothing that a secret scanner takes for a secret. `make.ts` runs it on each new fixture. Run it by hand on a fixture
// made before:
//
//     node test/fixtures/beta4-folder/fake-secrets.ts
//
// A token is `fixture-<person>-token-not-a-secret`: the config keeps its SHA-256, as the app does. Without VAPID keys
// in `push.json` (the fixture has no push subscription), the app makes new ones at its first push.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The fake token of `person` (a key of `fixture.json`'s `tokens`). */
export const fakeToken = (person: string) => `fixture-${person.toLowerCase()}-token-not-a-secret`;

/**
 * Replace the tokens of `data/config.json` and `tokens` (person → token) with fake ones, and drop the VAPID keys of
 * `data/push.json`. Returns the fake tokens.
 */
export function fakeSecrets(data: string, tokens: Record<string, string>): Record<string, string> {
    const fakes = Object.fromEntries(
        Object.keys(tokens).map((person) => [person, fakeToken(person)]),
    );
    const byHash = new Map(
        Object.entries(tokens).map(([person, token]) => [sha256(token), fakes[person]!]),
    );
    const configFile = join(data, "config.json");
    const config = JSON.parse(readFileSync(configFile, "utf8")) as {
        ownerToken: string;
        users: { name: string; tokenHash?: string }[];
    };
    const owner = byHash.get(sha256(config.ownerToken));

    if (owner === undefined) {
        throw new Error("The owner's token of config.json is not in the tokens.");
    }

    config.ownerToken = owner;

    for (const user of config.users) {
        if (user.tokenHash === undefined) {
            continue;
        }

        const fake = byHash.get(user.tokenHash);

        if (fake === undefined) {
            throw new Error(`The token of ${user.name} is not in the tokens.`);
        }

        user.tokenHash = sha256(fake);
    }

    // The app writes both files with tabs.
    writeFileSync(configFile, JSON.stringify(config, null, "\t") + "\n");

    const pushFile = join(data, "push.json");
    const push = JSON.parse(readFileSync(pushFile, "utf8")) as Record<string, unknown>;

    delete push.vapid;
    writeFileSync(pushFile, JSON.stringify(push, null, "\t") + "\n");

    return fakes;
}

if (import.meta.main) {
    const here = import.meta.dirname;
    const fixtureFile = join(here, "fixture.json");
    const fixture = JSON.parse(readFileSync(fixtureFile, "utf8")) as {
        tokens: Record<string, string>;
    };

    fixture.tokens = fakeSecrets(join(here, "data"), fixture.tokens);
    writeFileSync(fixtureFile, JSON.stringify(fixture, null, 4) + "\n");
    console.log("The fixture has fake tokens and no VAPID keys.");
}
