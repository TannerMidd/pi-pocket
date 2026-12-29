// The Files module's own logic needs neither an app nor a browser: paths, the tab each session keeps, the review's tree,
// what its points take, and that it is built from nothing a drop-in cannot use.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const folder = join(import.meta.dirname, "../src/server/extensions/pocket-files");
const part = (name: string) =>
    import(new URL(`../src/server/extensions/pocket-files/${name}.js`, import.meta.url).href);

const paths = await part("paths");
const { createState } = await part("state");
const { shownCount, treeOf, treeOrder } = await part("review-model");
const { totalsOf } = await part("changes");
const { checkAction, checkViewer } = await part("viewer");
const { createMentions } = await part("mentions");

test("a path in a message is one of the session's folder, and the tree opens the folders down to it", () => {
    assert.equal(paths.inFolder("./src/a.ts", "/w"), "/w/src/a.ts");
    assert.equal(paths.inFolder("/etc/hosts", "/w"), "/etc/hosts");
    assert.equal(paths.inFolder("~/notes.md", "/w"), "~/notes.md");
    assert.deepEqual(paths.foldersTo("/w/src/lib/a.ts", "/w"), ["/w/src", "/w/src/lib"]);
    assert.deepEqual(paths.foldersTo("/w/src/lib", "/w", true), ["/w/src", "/w/src/lib"]);
    // A folder beside it whose name starts the same is not in it.
    assert.deepEqual(paths.foldersTo("/work/a.ts", "/w"), []);
});

test("names: the extension picks a viewer, and a mention quotes spaces", () => {
    assert.deepEqual(["a/Report.CSV", "a.b/none", ".env", "x.tar.gz"].map(paths.extensionOf), [
        "csv",
        "",
        "",
        "gz",
    ]);
    assert.equal(paths.nameOf("/w/src/"), "src");
    assert.equal(paths.mentionText("a b.md"), '@"a b.md"');
    assert.equal(paths.mentionText("a.md"), "@a.md");
    assert.equal(paths.formatBytes(1536), "1.5 KB");
});

test("@ gets the folder's paths as the list finds them, and hears of a newer list until it closes", () => {
    const item = (path: string, dir: boolean, name: string, parent = "") => ({
        path,
        dir,
        name,
        parent,
        nameHits: [0],
        parentHits: [],
    });
    const lists: unknown[] = [];
    let found = { items: [] as unknown[], loading: true, truncated: false };
    let arrived: (() => void) | undefined;
    const mentions = createMentions(() => ({
        list: (options: unknown) => lists.push(options),
        suggest: () => found,
        onList(run: () => void) {
            arrived = run;

            return () => (arrived = undefined);
        },
    }));
    const shown: any[] = [];
    const show = (answer: unknown) => shown.push(answer);
    const closed = new AbortController();

    // Taking the focus gets a list only when there is none, and shows nothing.
    mentions({ query: null, fresh: false, signal: closed.signal, show });
    assert.deepEqual([lists, shown, arrived], [[{ ifMissing: true }], [], undefined]);

    // A new @ checks the list again.
    mentions({ query: "a", fresh: true, signal: closed.signal, show });
    assert.deepEqual(lists.at(-1), { ifMissing: false });
    assert.equal(shown[0].loading, "Finding files…");

    found = {
        items: [item("a b/", true, "a b"), item("src/a b.md", false, "a b.md", "src/")],
        loading: false,
        truncated: true,
    };
    arrived!();
    assert.equal(shown[1].loading, undefined);
    assert.match(shown[1].note, /^Large folder/);
    assert.equal(shown[1].empty, "No file matches “a”: the @ goes as typed.");
    assert.deepEqual(
        shown[1].items.map(({ label, hint, text, icon, typed, more }: any) => [
            label,
            hint,
            text,
            icon,
            typed,
            more,
        ]),
        [
            ["a b/", "", '@"a b/"', "folder", undefined, true],
            ["a b.md", "src/", '@"src/a b.md"', "file", "src/a b.md", undefined],
        ],
    );
    closed.abort();
    assert.equal(arrived, undefined);
});

test("changed files mark every folder above them, in a repository only", () => {
    const files = [{ path: "src/lib/a.ts", kind: "modified" }];
    const { changed, folders } = paths.changedPaths({ repo: { root: "/w" }, files });

    assert.equal(changed.get("/w/src/lib/a.ts"), "modified");
    assert.ok(folders.has("/w/src/lib") && folders.has("/w/src") && folders.has("/w"));
    assert.equal(paths.changedPaths({ repo: null, files }).changed.size, 0);
});

/** A browser's storage; `full` refuses each write. */
function storage(full = false) {
    const kept = new Map<string, string>();

    return {
        kept,
        getItem: (key: string) => kept.get(key) ?? null,
        setItem(key: string, value: string) {
            if (full) {
                throw new Error("full");
            }

            kept.set(key, value);
        },
    };
}

test("each session keeps its own tab: this browser tab's, then the device's, then the one the app kept before", () => {
    const session = storage();
    const device = storage();
    const older = (id: number) => (id === 3 ? "changes" : undefined);
    const state = createState({ session: () => session, device: () => device, older });

    state.follow(1);
    state.set({ tab: "changes", target: { path: "a", n: 1 } });
    state.follow(2);
    assert.deepEqual(state.get(), { tab: "files", target: null, ask: null });
    state.follow(1);
    assert.equal(state.get().tab, "changes");
    state.follow(3);
    assert.equal(state.get().tab, "changes");
    // Files again is a choice too: the older one does not come back.
    state.set({ tab: "files" });
    state.follow(1);
    state.follow(3);
    assert.equal(state.get().tab, "files");

    const other = createState({ session: () => storage(), device: () => device, older });

    other.follow(1);
    assert.equal(other.get().tab, "changes");
});

test("a storage that refuses costs only the memory of a tab, and a listener that stopped hears nothing", () => {
    const state = createState({
        session: () => storage(true),
        device() {
            throw new Error("denied");
        },
    });
    let heard = 0;
    const stop = state.subscribe(() => heard++);

    state.follow(1);
    state.set({ tab: "changes" });
    assert.equal(state.get().tab, "changes");
    assert.equal(heard, 2);
    stop();
    state.set({ tab: "files" });
    assert.equal(heard, 2);
});

test("the review lists folders before files, and joins a folder that holds only a folder", () => {
    const files = ["b.ts", "src/server/x.ts", "a.ts", "src/server/deep/y.ts"].map((path) => ({
        path,
    }));
    const sorted = files.toSorted(treeOrder);

    assert.deepEqual(
        sorted.map(({ path }) => path),
        ["src/server/deep/y.ts", "src/server/x.ts", "a.ts", "b.ts"],
    );
    assert.deepEqual(
        [...treeOf(sorted).dirs.values()].map(({ name }) => name),
        ["src/server"],
    );
});

test("the count on Changes has the files git left out, and outside a repository Pi's edits", () => {
    const files = [{ added: 3, removed: 1 }, { added: 2 }];
    const piOnly = [{ path: "x" }];

    assert.deepEqual(totalsOf({ repo: {}, files, piOnly, more: 4 }), {
        count: 6,
        added: 5,
        removed: 1,
    });
    assert.equal(totalsOf({ repo: null, files: [], piOnly }).count, 1);
    assert.equal(totalsOf(null).count, 0);
});

test("the points take a viewer for named extensions, and a button that draws or runs", () => {
    const viewer = (keys: string[], reads: string) => checkViewer({ keys, data: { reads } });

    assert.equal(viewer(["csv", "tsv"], "text"), true);
    assert.match(viewer([".csv"], "text"), /no dot/);
    assert.match(viewer([], "text"), /1 to 32/);
    assert.match(viewer(["csv"], "all"), /data\.reads/);
    assert.equal(checkAction({ data: undefined, draws: false, runs: true }), true);
    assert.match(checkAction({ data: {}, draws: false, runs: false }), /component or a run/);
    assert.match(checkAction({ data: { extensions: "csv" }, draws: true }), /data\.extensions/);
});

test("the module imports only its own files, and asks the app only through pocket", () => {
    for (const name of readdirSync(folder).filter((each) => each.endsWith(".js"))) {
        const text = readFileSync(join(folder, name), "utf8");

        for (const [, from] of text.matchAll(/(?:from|import\()\s*["']([^"']+)["']/g)) {
            assert.match(from!, /^\.\/[a-z-]+\.js$/, `${name} imports ${from}`);
        }

        assert.doesNotMatch(text, /\/api\/|\bfetch\(/, `${name} goes around core:files`);
    }
});

test("the review says how many files show, and of how many", () => {
    assert.equal(shownCount(1, 1), "1 file");
    assert.equal(shownCount(3, 3), "3 files");
    assert.equal(shownCount(1, 3), "1 of 3 files");
});
