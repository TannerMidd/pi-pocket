// Inert data only. No job, watch, schedule, webhook or external request is created, even if a gate fails.
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const shipped = join(import.meta.dirname, "../src/server/extensions/pocket-automations");
const phone = { width: 390, height: 844, scale: 2, mobile: true };
const real = { skip: findBrowser() === undefined ? "no Chromium" : false };

after(cleanUp);

test("automation views use only public client code, not routes or credentials", () => {
    const entry = readFileSync(`${shipped}.ts`, "utf8");

    assert.match(entry, /^import type .* from ["']pi-pocket["'];$/m);
    assert.doesNotMatch(entry, /from ["'](?!pi-pocket["'])/);

    for (const file of readdirSync(shipped).filter((each) => each.endsWith(".js"))) {
        const js = readFileSync(join(shipped, file), "utf8");

        assert.doesNotMatch(js, /(?:from\s+|import\s*\(?\s*)["'](?!\.\/[\w-]+\.js["'])/, file);
        assert.doesNotMatch(
            js,
            /\b(?:store|fetch|localStorage|XMLHttpRequest)\b|hook\.(?:secret|path)/,
            file,
        );
    }
});

const alternate = `export default ({h,contribute}) => {
    for (const id of ['background','background-status','schedules','schedules-status','watch-bar','webhooks']) {
        contribute('core:'+id, { id, title: 'Short '+id, component({model,actions,parts}) {
            (globalThis.shown ??= {})[id] = {model, actions, parts};
            if (globalThis.broken === id) throw new Error('Test view failed');
            return h('button', {id:'short-'+id, onClick: actions.open || actions.close}, 'Short '+id);
        }});
    }
};`;

const fixture = `
    const {store, openSheet, closeSheet} = await import('/store.js');
    const {serviceOf} = await import('/points.js');
    const {parseCommand} = await import('/commands.js');
    const {setViewChoice} = await import('/view-choices.js');
    const {chooseModuleViews} = await import('/layout-choices.js');
    const {viewOptions} = await import('/views.js');
    const {extensionLauncherItems,extensionMenuItems} = await import('/extension-ui.js');
    const service = serviceOf('core:automations');
    const change = (id, value) => setViewChoice('core:'+id, value);
    const session = store.state.conversationId;
    const record = { id:'first', command:'example', taskId:'job-1', status:'running', outcome:'running', startedAt:Date.now() };
    const fs = window.fetch;
    const writes = [];
    const reads = [];
    window.fetch = async (url,init) => {
        if (typeof url !== 'string' || !/^\\/api\\/(?:hooks|repo-watches|c\\/\\d+\\/(?:background|watch|schedules))/.test(url)) return fs(url,init);
        if (init.method !== 'GET') {
            writes.push(url);
            return Response.json({ok:true});
        }
        reads.push(url);
        if (url === '/api/hooks') return Response.json({
            base: 'https://example.invalid', repoWatches: [], hooks: [{id:'h', target:session, targetTitle:'Here', name:'News', signed:true, count:0, secret:'PRIVATE-TEST', path:'/PRIVATE-PATH', extra:'PRIVATE-EXTRA'}],
        });
        if (url.includes('/output?')) return Response.json({text:'example output', item:record, skipped:0, to:12});
        if (url.includes('/jobs')) return Response.json({current:[],failures:[],truncated:false});
        if (globalThis.defer) await new Promise(ok => {globalThis.deliver = ok});
        return Response.json({ tasks:[record,{...record,id:'second',taskId:'job-2',command:'other',status:'exited',code:0}] });
    };
    const seed = (enabled = true, other = false, triggers = true) => {
        const {server,sessions,view,me} = store.state;
        const extensions = server.extensions.filter(s=>!['pocket-triggers','pocket-schedules','pocket-background','pocket-pr-watch'].includes(s));
        if (enabled) extensions.push('pocket-schedules','pocket-background','pocket-pr-watch');
        if (triggers) extensions.push('pocket-triggers');
        store.set({server:{...server, extensions},sessions:sessions.map(each => each.id === session ? {...each, background:1} : each),
            view:{...view,turns:{on:other,driver:other ? 'else' : me.id,asks:[]},
            watch:{number:12,url:'https://example.invalid/12',status:'merged',sent:1,max:10},
            schedules:[{id:'s', text:'example message',version:'1', next:Date.now()+600000, zone:Intl.DateTimeFormat().resolvedOptions().timeZone}]}});
    };
    Object.assign(globalThis,{store,service,session,openSheet,closeSheet,seed,parseCommand,change,chooseModuleViews,viewOptions,reads,writes,extensionLauncherItems,extensionMenuItems});
    seed();
`;

test(
    "automation slots: phone, scoped results, off, failure, Undo, unmodified drop-in and invited roles",
    real,
    async (t) => {
        const drop = join(root, "data", "extensions");

        mkdirSync(drop, { recursive: true });
        copyFileSync(`${shipped}.ts`, join(drop, "copy.ts"));
        cpSync(shipped, join(drop, "pocket-automations"), { recursive: true });
        writeFileSync(
            join(drop, "short.ts"),
            `export default (_, web) => { web.client("short.js"); };`,
        );
        writeFileSync(join(drop, "short.js"), alternate);
        const app = await openApp(scriptedModel());
        const session = await newSession(app);
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const enable = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

        t.after(async () => {
            server.closeAllConnections();
            server.close();
            await app.close();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        await enable("short.ts", true);

        for (const role of ["owner", "guest", "viewer"] as const) {
            const token =
                role === "owner"
                    ? app.config.ownerToken
                    : app.config.addUser(role, role, [String(session)]).token;
            const browsers = new Browsers({
                dataDir: join(root, role),
                load: async () => undefined,
                save: () => {},
            });

            try {
                const page = await browsers.open(1);
                const run = (script: string) => page.evaluate(script);
                const read = async (expression: string): Promise<unknown> =>
                    JSON.parse(await run(`return JSON.stringify(${expression})`));
                const see = (expression: string) =>
                    until(
                        () =>
                            read(`Boolean(${expression})`)
                                .then(Boolean)
                                .catch(() => false),
                        `${role}: ${expression}`,
                        15_000,
                    );
                const has = (selector: string) =>
                    see(`document.querySelector(${JSON.stringify(selector)})`);
                const tap = (selector: string) =>
                    run(`document.querySelector(${JSON.stringify(selector)}).click()`);

                await page.setViewport(phone);
                await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
                await page.navigate(`${base}/s/${session}`);
                await has(role === "viewer" ? ".composer-wrap .view-only" : ".composer textarea");
                await run(fixture);
                await see(`(await import('/views.js')).viewKey('core:schedules')`);
                await has(".schedules-now");
                await has(".background-now");
                await has(".watch-bar");
                assert.deepEqual(
                    await read(
                        `[service.get().webhooks,service.get().watch,!!document.querySelector('.watch-bar button'),!!parseCommand('/watch 1')]`,
                    ),
                    Array(4).fill(role !== "viewer"),
                );
                await tap(".background-now");
                await has(".background-log pre");
                assert.equal(
                    await read(
                        `!!Array.from(document.querySelectorAll('.sheet button')).find(x=>x.textContent.trim()==='Stop')`,
                    ),
                    role !== "viewer",
                );
                await run(`document.querySelector('.background-task').focus()`);
                await page.press("ArrowRight");
                await see(`document.activeElement?.textContent.includes('other')`);
                await run(`openSheet({type:'schedules'})`);
                await has(".sched-card");
                assert.equal(
                    await read(`!!document.querySelector('.sched-add')`),
                    role !== "viewer",
                );

                if (role !== "owner") {
                    assert.equal(
                        await read(
                            `viewOptions('core:schedules').some(item => item.module === 'short')`,
                        ),
                        false,
                    );
                    await run(`closeSheet();service.open(session,'webhooks')`);

                    if (role === "guest") {
                        await has(".hook-actions");
                    } else {
                        assert.equal(await read(`store.state.sheet`), null);
                        assert.equal(await read(`reads.includes('/api/hooks')`), false);
                    }

                    assert.deepEqual(await read("writes"), []);
                    continue;
                }

                await tap(".sched-card");
                // The editor takes focus in an effect. Until then Escape closes the whole sheet.
                await see(`document.activeElement?.closest('.sched-editor')`);
                await page.press("Escape");
                await see(`document.activeElement?.matches('.sched-card')`);
                await run(`closeSheet(); seed(true,true)`);
                assert.equal(await read(`service.get().watch`), false);
                assert.equal(
                    await read(`await service.schedule(session,'later').then(()=>false,()=>true)`),
                    true,
                );
                await run(`seed(false,false,false)`);
                await has(".schedules-now");
                await has(".background-now");
                assert.deepEqual(
                    await read(
                        `[service.get().schedules,service.get().background,!!parseCommand('/schedule x'),!!parseCommand('/watch 2')]`,
                    ),
                    [true, true, false, false],
                );
                await tap(".schedules-now");
                await has(".sched-card");
                assert.equal(await read(`!!document.querySelector('.sched-add')`), false);
                await run(`closeSheet(); seed(true,false,false)`);
                assert.deepEqual(
                    await read(
                        `[service.get().webhooks,!!parseCommand('/watch 2'),parseCommand('/schedule two words')?.arg]`,
                    ),
                    [false, true, "two words"],
                );
                await run(`seed(); service.open(session,'webhooks')`);
                await has(".hook-actions");
                assert.doesNotMatch(
                    String(await read(`document.querySelector('.sheet').innerText`)),
                    /PRIVATE-/,
                );
                await run(`globalThis.undo = chooseModuleViews('short')`);
                await has("#short-webhooks");
                await has("#short-schedules-status");
                await has("#short-background-status");
                await has("#short-watch-bar");
                assert.doesNotMatch(
                    JSON.stringify(await read(`await shown.webhooks.actions.list()`)),
                    /PRIVATE-|secret|path/,
                );
                await run(`openSheet({type:'background'})`);
                await has("#short-background");
                assert.deepEqual(
                    await read(`(await shown.background.actions.list()).tasks.map(t=>t.id)`),
                    ["first", "second"],
                );
                await run(
                    `globalThis.defer=true;globalThis.pending=shown.background.actions.list();`,
                );
                await see(`globalThis.deliver`);
                await run(`openSheet({type:'schedules'})`);
                await has("#short-schedules");
                assert.equal(await read(`(deliver(), (await pending) === undefined)`), true);
                assert.equal(await read(`undo()`), true);
                await has(".sched-card");
                await run(
                    `globalThis.broken='schedules';change('schedules','ext:short:schedules')`,
                );
                await see(`viewOptions('core:schedules').some(x=>x.module==='short' && x.failed)`);
                await has(".sched-card");
                await enable("copy.ts", true);
                await see(`viewOptions('core:schedules').some(x=>x.module==='copy')`);
                await run(`change('schedules','ext:copy:schedules')`);
                await enable("pocket-automations.ts", false);
                await see(`!extensionLauncherItems().some(item => item.id === 'core:schedules')`);
                await has(".sched-card");
                await run(`change('schedules',null)`);
                await see(
                    `document.querySelector('.sheet')?.textContent.includes('not available')`,
                );
                await enable("pocket-automations.ts", true);
                await has(".sched-card");
                assert.deepEqual(await read("writes"), []);
            } finally {
                await browsers.closeAll({ final: true });
            }
        }
    },
);
