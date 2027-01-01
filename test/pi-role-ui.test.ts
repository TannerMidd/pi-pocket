// The role Pi acts with, over the message box (beta 5 design §3): with a viewer who can see the session, the owner's tab
// says "Pi acts as a viewer", and the agent's cap on the server (`agentRole`, as agent entries get it) is that role too.
import {
    cleanUp,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { agentRole } from "../src/server/agent-facet-rpc.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = { skip: chromium === undefined ? "no Chromium-based browser" : false } as const;

after(cleanUp);

test(
    "with a viewer who can see the session, the owner's tab says Pi acts as a viewer",
    real,
    async (t) => {
        const app = await openApp(scriptedModel());
        const id = await newSession(app);
        const alone = await newSession(app);

        app.config.addUser("Reader", "viewer", [String(id)]);
        await say(app, id, "Hello");
        await say(app, alone, "Hello");

        const listen = { host: loopback, port: 0 };
        const server = createServer(createHandler({ app, listen, restart: () => {} }));
        const browsers = new Browsers({
            dataDir: join(root, "pi-role"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });
        await new Promise<void>((resolve) => server.listen(listen, resolve));
        const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const read = (expression: string) => page.evaluate(`return (${expression})`);
        const shown = () =>
            read(`document.querySelector('[data-part="pi-role"]')?.textContent.trim() ?? ''`);

        // The cap that agent entries get: the requester of the turn, and everyone who can see the session.
        const cap = (session: typeof id) =>
            agentRole(
                {
                    requester: (each) => {
                        const user = app.steeringUser(each, app.attribution.requesterOf(each));

                        return user && { id: user.id, role: user.role };
                    },
                    audience: (each) =>
                        app.config.users
                            .filter((user) => app.canSee(user, each))
                            .map((user) => ({ id: user.id, role: user.role })),
                },
                session,
            )?.role;

        await page.setViewport({ ...VIEWPORTS.desktop, width: 1360, height: 900 });
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await until(async () => (await shown()) === "Pi acts as a viewer", "the role over the box");
        assert.equal(
            await read(`(await import('/store.js')).store.state.view.agentRole.role`),
            "viewer",
        );
        assert.equal(app.steeringUser(id, app.attribution.requesterOf(id))?.id, owner(app).id);
        assert.equal(cap(id), "viewer");

        // Nobody with a lower role sees the other session: nothing shows, and the cap is the owner's.
        await page.evaluate(`(await import('/store.js')).navigate(${Number(alone)})`);
        await until(
            async () =>
                (await read(`(await import('/store.js')).store.state.view.agentRole?.role`)) ===
                "owner",
            "the other session's role",
        );
        assert.equal(await shown(), "");
        assert.equal(cap(alone), "owner");
    },
);
