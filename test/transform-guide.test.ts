// A packaged guide must link to installed files. Run its example against the contribution APIs.
import { cleanUp, root } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import htm from "htm";
import { TRANSFORM_GUIDE } from "../src/server/api/transform-guide.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const guide = readFileSync(TRANSFORM_GUIDE, "utf8");

after(cleanUp);

test("the playbook is in the package, and its links lead to files that are there too", () => {
    const { files } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        files: string[];
    };
    const packed = (path: string) =>
        files.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
    const targets = [...guide.matchAll(/\]\(([^)#]+)(#[^)]*)?\)/g)].map(([, path]) =>
        resolve(dirname(TRANSFORM_GUIDE), path!),
    );

    targets.push(
        TRANSFORM_GUIDE,
        join(ROOT, "bin/try-extension.js"),
        join(ROOT, "bin/try-extension-browser.js"),
    );

    for (const target of targets) {
        assert.ok(existsSync(target), `${target} is not there`);
        assert.ok(packed(target.slice(ROOT.length)), `${target} is not in the package`);
    }
});

/** The code of the playbook's one example, by language. */
const example = (language: string) => {
    const found = [...guide.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, "g"))];

    assert.equal(found.length, 1);

    return found[0]![1]!;
};

test("the playbook registers its example for the owner alone", async () => {
    const file = join(root, "desk.ts");
    const clients: unknown[] = [];

    writeFileSync(file, example("typescript"));
    const { default: setup } = await import(pathToFileURL(file).href);

    setup({}, { client: (name: string, options: object) => clients.push({ name, ...options }) });
    assert.deepEqual(clients, [{ name: "desk", access: "owner" }]);
});

test("the example fits the points as they are, and does what the playbook says", async () => {
    type Spec = Record<string, any> & { id: string };
    type Node = { type: unknown; props: Record<string, any> | null; children: unknown[] };

    const load = (path: string) => import(new URL(`../${path}`, import.meta.url).href);
    const { checkContribution, checkPoint } = await load("web/points.js");
    const { checkAction } = await load("src/server/extensions/pocket-files/viewer.js");
    const url = `data:text/javascript,${encodeURIComponent(example("javascript"))}`;
    const { default: setup } = await import(url);
    const points = new Map<string, Spec>();
    const given = new Map<string, Spec[]>();
    const words: string[] = [];
    let service: any;

    setup({
        html: (htm as any).bind((type: unknown, props: Node["props"], ...children: unknown[]) => ({
            type,
            props,
            children,
        })),
        style: () => {},
        insertText: (text: string) => words.push(text),
        provide: (offered: object) => (service = offered),
        definePoint(id: string, spec: object) {
            checkPoint({ ...spec, id });
            points.set(`desk.${id}`, { ...spec, id });

            return {
                id: `desk.${id}`,
                Component: (props: object) =>
                    given.get(`desk.${id}`)?.map(({ component }) => ({ type: component, props })),
            };
        },
        contribute(name: string, spec: Spec) {
            checkContribution(spec);
            given.set(name, [...(given.get(name) ?? []), spec]);
        },
    });

    const drawn = (tree: unknown): Node[] =>
        [tree].flat(9).flatMap((node: any) => {
            if (typeof node?.type === "function") {
                return [node, ...drawn(node.type(node.props ?? {}))];
            }

            return node?.type ? [node, ...drawn(node.children)] : [];
        });
    const BuiltIn = () => null;
    const opened: number[] = [];
    const [welcome] = given.get("pocket-home.welcome")!;
    const home = (sessions: object[]) =>
        drawn(
            welcome!.component({
                model: { sessions },
                actions: { open: (id: number) => opened.push(id) },
                BuiltIn,
            }),
        );
    const count = (nodes: Node[], type: unknown) =>
        nodes.filter((node) => node.type === type).length;

    // The built-in welcome stays alongside the one task that needs attention.

    const waiting = home([
        { id: 1, title: "Fix the build", needsYou: "ask", archived: false },
        { id: 2, title: "Done", needsYou: null, archived: false },
        { id: 3, title: "Old", needsYou: "failed", archived: true },
    ]);

    assert.equal(count(waiting, BuiltIn), 1);
    assert.equal(count(waiting, "button"), 1);
    waiting.find(({ type }) => type === "button")!.props!.onClick();
    assert.deepEqual(opened, [1]);

    // Its own point refuses what does not draw. Files takes the button, which only puts words in the message box.
    assert.equal(points.get("desk.card")!.validate({ draws: true }), true);
    assert.equal(typeof points.get("desk.card")!.validate({ draws: false }), "string");

    const [action] = given.get("pocket-files.action")!;
    let left = 0;

    assert.equal(checkAction({ data: action!.data, draws: false, runs: true }), true);
    action!.run({ file: { display: "src/a.ts" }, leave: () => left++ });
    service.review("b.md");
    assert.equal(left, 1);
    assert.deepEqual(
        words.map((each) => /^Review (\S+)\. /.exec(each)?.[1]),
        ["src/a.ts", "b.md"],
    );
});
