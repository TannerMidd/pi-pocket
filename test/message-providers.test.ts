// Public-only, independently named provider. No imports from a shipped module or private task definition.
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { Host, Web } from "pi-pocket";
import createPip from "../src/server/extensions/pip.ts";

const provider = `import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { Host } from "pi-pocket";
import { describeMoment } from "pi-pocket/api/when";
export const POCKET_API = 2;
export default (host: Host) => {
    const tasks = [...host.schedules.recovery, ...host.watches.recovery, ...host.pip.recovery];
    if (tasks.some(t => !Object.isFrozen(t) || Object.keys(t.definition.phases).length || t.definition.abort !== undefined)) {
        throw new Error("Recovery declarations must be inert.");
    }
    return defineExtension({
        name: "my-reminders", tasks,
        tools: [defineTool({ name: "my_reminder", description: "Remember something.", parameters: obj({}), replay: "safe",
            execute: async (_, api, context) => {
                const denied = async (run) => { try { await run(); return false; } catch { return true; } };
                const blocked = await denied(() => host.pip.sessions(api, {}, context)) &&
                    await denied(() => host.schedules.list({ ...api, conversationId: 123 }, context)) &&
                    await denied(() => host.schedules.list(api, { ...context }));
                const existing = await host.schedules.list(api, context);
                const watch = await host.watches.get(api, context);
                const original = existing.find(item => item.text === "original");
                const held = original && await denied(() => host.schedules.cancel(api, original.id, context));
                const request = { when: "in 15m", text: "replacement", by: {id: "other"}, requestedBy: "other", key: "other" };
                const made = await host.schedules.add(api, request, context);
                const again = await host.schedules.add(api, request, context);
                const good = blocked && held && !watch && again.id === made.id && !("taskId" in made) && !("key" in made) && !("requestedBy" in made);
                return { output: [{ type: "text", text: (good ? "scoped" : "wrong") + " " + describeMoment(made.next, made.zone) }] };
            },
        })],
    });
};`;

after(cleanUp);

test("independent message tasks recover only with their own provider; existing work keeps its kind, scope and off switch", async () => {
    const data = join(root, "independent");
    const folder = join(data, "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "my-reminders.ts"), provider);
    writeFileSync(
        join(folder, "bad-reminders.ts"),
        provider.replace('name: "my-reminders", tasks,', 'name: "copy", tasks: [{ ...tasks[0] }],'),
    );
    const model = scriptedModel((input) => {
        const { role, text } = lastText(input as never);

        return role === "user" && text.endsWith("try replacement")
            ? fauxAssistantMessage([fauxToolCall("my_reminder", {})], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText(`echo: ${text}`)]);
    });
    let app = await openApp(model, data);

    try {
        const id = await newSession(app);
        const original = await app.commands.schedule(id, owner(app), {
            when: "in 15m original",
            zone: "UTC",
        });
        const task = await app.harness.getTask(original.taskId, context);

        assert.equal(task?.kind, "pocket.schedule");
        assert.equal(task.version, 1);
        assert.equal(task.conversationId, id);
        assert.equal(task.background, true);
        await app.setExtensionEnabled(owner(app), "schedules.ts", false);
        await app.setExtensionEnabled(owner(app), "triggers.ts", false);
        assert.ok(!app.schedules.running && !app.watches.running);
        await assert.rejects(
            app.setExtensionEnabled(owner(app), "bad-reminders.ts", true),
            /reserved task kind/,
        );
        await app.setExtensionEnabled(owner(app), "my-reminders.ts", true);
        assert.ok(app.schedules.running && app.watches.running);
        assert.ok(!app.loader.extensionNames().includes("pocket-triggers"));
        const active = (await app.hello(owner(app))).server.extensions;

        assert.ok(active.includes("pocket-schedules"));
        assert.ok(active.includes("pocket-pr-watch"));
        assert.ok(!active.includes("pocket-triggers"));
        await loadTools(app, id, "my_reminder");
        await say(app, id, "try replacement");
        assert.match((await modelTexts(app, id)).join("\n"), /scoped/);
        const items = await app.schedules.list(id);

        assert.equal(items.length, 2);
        const made = items.find((item) => item.text === "replacement")!;

        assert.equal(made.requestedBy, owner(app).id);
        assert.equal(made.by, undefined);
        assert.notEqual(made.key, "other");
        const other = await app.harness.getTask(made.taskId, context);

        assert.match(other!.kind, /^pocket\.messages\./);
        assert.equal(other!.conversationId, id);
        await assert.rejects(
            app.commands.updateSchedule(id, owner(app), original.id, {
                text: "moved",
                next: Date.now() + 60_000,
            }),
            /provider back on/,
        );
        await app.setExtensionEnabled(owner(app), "my-reminders.ts", false);
        assert.ok(!app.schedules.running && !app.watches.running);
        const inactive = (await app.hello(owner(app))).server.extensions;

        assert.ok(!inactive.includes("pocket-schedules"));
        assert.ok(!inactive.includes("pocket-pr-watch"));
        await app.close();
        app = await openApp(model, data, () => Date.now() + 20 * 60_000);
        assert.equal((await app.schedules.list(id)).length, 2);
        await app.setExtensionEnabled(owner(app), "my-reminders.ts", true);
        await until(
            async () => (await app.schedules.list(id)).length === 1,
            "only the replacement to send",
        );
        assert.deepEqual(
            (await app.schedules.list(id)).map((item) => item.id),
            [original.id],
        );
        await app.setExtensionEnabled(owner(app), "schedules.ts", true);
        await until(
            async () => (await app.schedules.list(id)).length === 0,
            "the original to recover",
        );
        await until(
            async () =>
                (await modelTexts(app, id)).some((line) => line.includes("[scheduled] original")),
            "the original message",
        );
        assert.ok(
            (await modelTexts(app, id)).some((line) => line.includes("[scheduled] replacement")),
        );
    } finally {
        await app.close();
    }
});

test("PiP resolves the current artifact policy at wrap time and never enables inline actions by default", () => {
    const host = { dataDir: root, pip: { recovery: [] } } as unknown as Host;
    let provider: unknown;
    const clients: Parameters<Web["client"]>[] = [];
    const web: Pick<Web, "client" | "settings" | "use"> = {
        client(...args) {
            clients.push(args);
        },
        settings() {},
        use<T>(name: string) {
            assert.equal(name, "cap:artifacts");

            return provider as T | undefined;
        },
    };
    const wrap = createPip(host, web as Web).wraps![0]!;

    assert.deepEqual(clients, [["pip", { access: "owner" }]]);
    assert.equal(wrap.kind, "tool");
    const tool = { name: "artifact", description: "original" } as ToolRegistration;

    assert.deepEqual(wrap.wrap(tool).callers, []);
    provider = {
        withoutInline: (base: ToolRegistration) => ({ ...base, description: "no inline" }),
    };
    assert.equal(wrap.wrap(tool).description, "no inline");
    provider = {};
    assert.deepEqual(wrap.wrap(tool).callers, []);
    provider = {
        withoutInline() {
            throw new Error("Provider is down");
        },
    };
    assert.deepEqual(wrap.wrap(tool).callers, []);
});
