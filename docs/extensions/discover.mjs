// Inspect the installed package, never a running server or a user's code. The npm install needs
// the launcher's type stripper before importing the two server declarations.
import "../../bin/strip-types.js";
import { readFileSync, readdirSync } from "node:fs";
import { readStatus } from "./discover-status.mjs";
import { CORE_POINTS } from "../../web/points.js";
import { DEFAULTS, SESSION_PARTS } from "../../web/shipped-points.js";
import { CORE_SCREENS, PROTECTED_SHEETS, screenInfo, screenTarget } from "../../web/screens.js";

const { shippedPlugins } = await import("../../src/server/plugin-metadata.ts");
const { EDIT_LOCKED, editRefusal } = await import("../../src/server/api/module-edits.ts");
const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const location = (path, source, match) =>
    `${path}:${source.slice(0, match.index).split("\n").length}`;
const points = [];
const screens = [];
const modules = [];
const unexposed = [];
const views = read("web/views.js").split("VIEW_SLOTS = Object.freeze({")[1].split("});")[0];
const titles = Object.fromEntries(
    [...views.matchAll(/(\w+): "([^"]+)"/g)].map(([, id, title]) => [id, title]),
);

// The shipped default is not the user's choice. In particular, not every core slot has its own picker.
for (const target of new Set([...Object.keys(DEFAULTS), ...Object.keys(CORE_POINTS)])) {
    const spec = CORE_POINTS[target];
    const owner = DEFAULTS[target]?.split(":")[1] ?? "core";

    points.push({
        target,
        owner,
        title: spec?.title ?? titles[target],
        mode: spec?.mode ?? "slot",
        run: spec?.runs,
        selectable: !spec || spec.selectable === true,
        source: spec ? "web/points.js" : "web/shipped-points.js",
        contract: spec ? "docs/extensions/points.md" : `types/pocket.d.ts ViewMap["${target}"]`,
    });
}

// Only the shipped declaration forms. Never execute a module to discover what it might register.
function inspect(owner, path) {
    const js = read(path);
    const at = (match) => location(path, js, match);
    const definition =
        /\bpocket\.definePoint\("([\w-]+)",\s*\{\s*mode: "(slot|list|keyed)",\s*title: "([^"]+)"/g;

    for (const match of js.matchAll(definition)) {
        const [, id, mode, title] = match;

        points.push({ target: `${owner}.${id}`, owner, mode, title, source: at(match) });
    }

    // The session list uses a helper to define its slots. The app names them for older views too.
    for (const target of Object.values(SESSION_PARTS)) {
        const [module, id] = target.split(".");
        const match = module === owner && new RegExp(`\\bslot\\("${id}", "([^"]+)"`).exec(js);

        if (match) {
            points.push({ target, owner, mode: "slot", title: match[1], source: at(match) });
        }
    }

    const registration =
        /\bpocket\.(page|panel|sheet)\(\{\s*id(?:: "([\w.:-]+)")?,\s*title(?:: "([^"]+)")?,[^{}]*/g;

    for (const match of js.matchAll(registration)) {
        const [, kind, name, label] = match;
        const id = name ?? /\bconst id = "([\w.:-]+)";/.exec(js)?.[1];
        const title = label ?? /\bconst title = "([^"]+)";/.exec(js)?.[1];
        const settings = /\bsettings\b/.test(match[0]);
        const frame = /\bframe: "(\w+)"/.exec(match[0])?.[1];
        const spec =
            id &&
            !EDIT_LOCKED.has(`${owner}.ts`) &&
            screenInfo(owner, kind, id, { settings, frame });
        const entry = { owner, kind, id, title, source: at(match) };

        if (spec) {
            screens.push({ ...entry, ...spec });
        } else {
            unexposed.push({
                ...entry,
                status: "protected",
                reason: EDIT_LOCKED.has(`${owner}.ts`)
                    ? editRefusal(`${owner}.ts`)
                    : settings
                      ? "Owner settings of a module"
                      : "No fixed id",
            });
        }
    }
}

for (const owner of shippedPlugins.names()) {
    const file = `${owner}.ts`;
    const plugin = shippedPlugins.get(file);
    const base = `src/server/extensions/${owner}`;
    const source = `${base}.ts`;
    const reason =
        shippedPlugins.problems.get(file) ?? (!plugin ? "No declaration" : editRefusal(file));
    const ts = read(source);
    const entry = /\bweb\??\.client\((?:"([\w.-]+)"|web\.module)/.exec(ts);
    const client = entry && (entry[1] ?? owner);
    const single = client && /\.m?js$/.test(client);
    const browser = client
        ? `src/server/extensions/${client}${single ? "" : "/index.js"}`
        : undefined;

    // These are source locations, not endpoints a contribution can call.
    const routes = [...ts.matchAll(/\bweb\??\.route\(\s*"(\w+)",\s*"([^"]+)"/g)].map((match) => ({
        method: match[1],
        path: match[2],
        source: location(source, ts, match),
    }));

    modules.push({
        owner,
        title: plugin?.title,
        description: plugin?.library.line,
        tools: plugin?.tools,
        commands: plugin?.commands,
        routes: routes.length ? routes : undefined,
        source,
        browser,
        edit: reason ? "unavailable" : "eligible",
        reason,
    });

    if (single) {
        inspect(owner, browser);
    } else if (client) {
        const folder = `src/server/extensions/${client}`;

        for (const name of readdirSync(new URL(folder, root))) {
            if (/\.m?js$/.test(name)) {
                inspect(owner, `${folder}/${name}`);
            }
        }
    }
}

// A case in the host's switch is not a public screen. Some of its children may be public points.
const dispatch = "web/sheets.js";
const source = read(dispatch);
const imports = new Map();

for (const [, names, path] of source.matchAll(/import \{([^}]+)\} from "\.\/([^"]+)"/g)) {
    for (const name of names.split(",")) {
        imports.set(name.trim(), `web/${path}`);
    }
}

const parsed = new Map();

/** A file's functions and constants by name, and where the components it imports are. */
function parse(path) {
    if (!parsed.has(path)) {
        const js = read(path);
        const bodies = js.matchAll(
            /^(?:export )?(?:function |const )(\w+)[\s\S]*?\n(?:}|\);|\S.*;)$/gm,
        );
        const from = new Map();

        for (const [, names, file] of js.matchAll(/import \{([^}]+)\} from "(\.[^"]+)"/g)) {
            for (const name of names.split(",")) {
                from.set(
                    name.trim(),
                    new URL(file, new URL(path, root)).href.slice(root.href.length),
                );
            }
        }

        parsed.set(path, {
            bodies: new Map(Array.from(bodies, ([body, name]) => [name, body])),
            from,
        });
    }

    return parsed.get(path);
}

/** The points that a host component draws through: in its own code, in its file's, or in a component it shows. */
function composable(component, path) {
    const found = new Set();
    const seen = new Set();
    const queue = component && path ? [[component, path]] : [];

    for (const [name, file] of queue) {
        const key = `${file}#${name}`;
        const { bodies, from } = parse(file);
        const body = seen.has(key) ? "" : (bodies.get(name) ?? "");

        seen.add(key);

        for (const [, point] of body.matchAll(/\b(?:renderView|listViews)\(\s*"([\w.:-]+)"/g)) {
            found.add(point);
        }

        for (const [word] of body.matchAll(/\b\w+\b/g)) {
            if (bodies.has(word)) {
                queue.push([word, file]);
            }
        }

        for (const [, child] of body.matchAll(/<\$\{(\w+)\}/g)) {
            if (from.has(child) && child !== "Sheet") {
                queue.push([child, from.get(child)]);
            }
        }
    }

    return [...found];
}

/**
 * What a sheet without a public body is, from the code alone. `missing` is an ordinary one that needs work in the host:
 * never call it protected.
 */
function statusOf(id, component, path) {
    if (Object.hasOwn(PROTECTED_SHEETS, id)) {
        return { status: "protected", reason: PROTECTED_SHEETS[id] };
    }

    if (id === "ext") {
        return { status: "host", reason: "It shows a module's sheet: use that sheet's own target" };
    }

    const through = composable(component, path);

    return through.length ? { status: "composable", points: through } : { status: "missing" };
}

for (const match of source.matchAll(/^ +case "([\w-]+)":/gm)) {
    const id = match[1];
    const body = source.slice(match.index).split("break;", 1)[0];
    const component = /<\$\{(\w+)\}/.exec(body)?.[1];
    const entry = {
        owner: "core",
        kind: "sheet",
        id,
        component,
        implementation: imports.get(component),
        source: location(dispatch, source, match),
    };
    const spec = screenInfo("core", "sheet", id);

    if (spec) {
        screens.push({ ...entry, ...spec, id: spec.schema.properties.id.const });
    } else {
        unexposed.push({ ...entry, ...statusOf(id, component, entry.implementation) });
    }
}

// Host panels and pages have no case in the sheet stack. Read the same bounded contracts as the client.
for (const spec of Object.values(CORE_SCREENS)) {
    const { kind, id } = spec.schema.properties;

    if (kind.const !== "sheet") {
        screens.push({
            owner: "core",
            kind: kind.const,
            id: id.const,
            source: "web/screens.js",
            ...spec,
        });
    }
}

const withStatus = process.argv[2] === "--status";
const words = process.argv.slice(withStatus ? 3 : 2).join(" ");
const query = words.toLowerCase();
const matches = (row) =>
    [
        row.kind ? screenTarget(row.owner, row.kind, row.id) : row.target,
        row.owner,
        row.id,
        row.title,
        row.description,
        row.tools,
        row.commands,
        ...Object.values(row.data ?? {}).map((schema) => schema?.title),
        row.source,
        row.implementation,
        row.component?.replace(/([a-z])([A-Z])/g, "$1 $2"),
    ].some((field) => field?.toString().toLowerCase().includes(query));
const selected = [...points, ...screens, ...unexposed].filter(matches);
const owners = new Set(selected.map((row) => row.owner));
const found = modules.filter((row) => matches(row) || owners.has(row.owner));
const packageVersion = JSON.parse(read("package.json")).version;

console.log(
    JSON.stringify({
        packageVersion,
        liveState: withStatus ? readStatus(packageVersion, found, words) : "unknown",
        guide: "docs/extensions/customize.md",
        paths: {
            points: "Contribute to the smallest matching point. Read its props, choice and required parts first.",
            screens:
                "Contribute only if registered. Required BuiltIn means wrap only. Use only delegated actions.",
            liveState:
                "Optional --status < extensions/.status.json: last loads only. Off is not active. Check held or failed edits before drafting. No load proves a view registered, was chosen or drew.",
            contribution:
                "apply_customization on the drop-in. A selected view is local. Undo preserves newer choices.",
            modules:
                "If eligible: extensions/.edits/<owner>/draft/ then apply_customization on <owner>.ts. Owner approval; shared revision; Undo only the current revision.",
            unexposed:
                "No public body. status protected: closed on purpose, see reason. composable: these points draw some of it; check that yours does. host: see reason. missing: ordinary, but the host must change first.",
        },
        points: points.filter(matches),
        screens: screens.filter(matches),
        modules: found,
        unexposed: unexposed.filter(matches),
    }),
);
