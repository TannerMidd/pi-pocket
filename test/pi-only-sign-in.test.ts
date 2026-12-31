// Pi Pocket must not use, replace or remove a sign-in reserved for Pi.
import { cleanUp, fakeTab, openApp, owner, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { HttpError } from "../src/server/errors.ts";
import { PI_ONLY_PROVIDERS, withoutPiOnlyProviders } from "../src/server/pi-only-providers.ts";

const ULTRA = "google-ai-ultra";
const REASON = PI_ONLY_PROVIDERS[ULTRA]!.reason;
const authFile = join(process.env.PI_CODING_AGENT_DIR!, "auth.json");

after(cleanUp);

const refused = (error: unknown) =>
    error instanceof HttpError && error.status === 400 && error.message.includes(REASON);

test("Pi's runtime has the Google AI Ultra plan, and Pi Pocket's has not, also after a refresh", async () => {
    const runtime = await ModelRuntime.create({ refreshOnCreate: false });

    assert.ok(runtime.getProvider(ULTRA)?.auth.oauth, "Pi adds it with its own client");
    withoutPiOnlyProviders(runtime);
    assert.equal(runtime.getProvider(ULTRA), undefined);
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getProvider(ULTRA), undefined, "a refresh does not bring it back");
    assert.deepEqual(runtime.getModels(ULTRA), []);
    assert.ok(runtime.getProvider("google"), "Google's API-key provider stays");
});

test("the Google AI Ultra sign-in is hidden and refused", async () => {
    const app = await openApp(scriptedModel());
    const user = owner(app);
    const tab = fakeTab(undefined, user);

    app.attach(tab.client);

    try {
        const row = app.providers.list(true).find((provider) => provider.id === ULTRA);

        assert.deepEqual(
            {
                oauth: row?.oauth,
                apiKey: row?.apiKey,
                configured: row?.configured,
                piOnly: row?.piOnly,
            },
            { oauth: null, apiKey: false, configured: false, piOnly: REASON },
        );

        assert.throws(() => app.providers.startLogin(user, ULTRA, "oauth"), refused);
        assert.throws(() => app.providers.startLogin(user, ULTRA, "api_key"), refused);
        assert.equal(tab.last("auth"), undefined, "no sign-in started");

        // An endpoint named after it gets another id: a key under its id would replace Pi's sign-in in auth.json.
        const endpoint = await app.customProviders.create({
            name: "Google AI Ultra",
            baseUrl: "http://127.0.0.1:9/v1",
            noKey: true,
            models: ["m"],
        });

        assert.notEqual(endpoint.id, ULTRA);
    } finally {
        await app.close();
    }
});

test("a Google AI Ultra sign-in that Pi stored is shown, never used, renewed, or removed", async () => {
    const stored = JSON.stringify({
        [ULTRA]: {
            type: "oauth",
            access: "pi-access",
            refresh: "pi-refresh",
            // Expired: a provider that could renew it would try at once.
            expires: Date.now() - 60_000,
            dpopKey: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" },
        },
    });
    const calls: string[] = [];
    const realFetch = globalThis.fetch;

    writeFileSync(authFile, stored, { mode: 0o600 });
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls.push(String(input instanceof Request ? input.url : input));

        return realFetch(input, init);
    }) as typeof fetch;

    const app = await openApp(scriptedModel());
    const user = owner(app);

    try {
        await app.providers.checkAll(3_000);
        const row = app.providers.list(true).find((provider) => provider.id === ULTRA);

        assert.equal(row?.source, "stored");
        assert.equal(row?.configured, false);
        assert.equal(row?.oauth, null);
        assert.equal(row?.piOnly, REASON);
        assert.ok(await app.providers.problem({ provider: ULTRA, modelId: "gemini-4-neon" }));
        await assert.rejects(app.providers.logout(ULTRA), refused);
        assert.deepEqual(
            calls.filter((url) => /google/.test(url)),
            [],
            "no call to Google's token endpoint",
        );
        assert.equal(readFileSync(authFile, "utf8"), stored, "Pi's sign-in is as Pi left it");
        assert.throws(() => app.providers.startLogin(user, ULTRA, "oauth"), refused);
    } finally {
        globalThis.fetch = realFetch;
        await app.close();

        if (existsSync(authFile)) {
            rmSync(authFile);
        }
    }
});
