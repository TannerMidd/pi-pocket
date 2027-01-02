/** Opt-in source Undo for one existing drop-in. See customize.md. Never load the module. */
import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmdirSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = /^[a-f0-9]{64}$/;
const integer = (value) => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
const stat = (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
// Bytes alone would let an identical replacement stand in for a file the edit added.
const stamp = (s) => `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function refuse(reason, ...conflicts) {
    throw Object.assign(new Error(reason), { reason, conflicts });
}

function usage() {
    throw new Error(
        "begin | seal --slot N --expect path=sha256|- … | status [--slot N] | restore [--slot N] [--check]; all require --root /absolute/data --kind extension --name desk",
    );
}

// All files in the module folder must be unambiguous source. Never skip a path in that tree.
const source = /\.(?:[cm]?[jt]s|css)$/i;
const segment = (s) =>
    /^[a-z0-9_-][a-z0-9_.-]*$/i.test(s) &&
    !s.endsWith(".") &&
    !/^(?:node_modules|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s);

function owned(name, path) {
    const parts = path.split("/");

    return (
        path === `${name}.ts` ||
        path === `${name}.js` ||
        (parts.length > 1 && parts[0] === name && parts.every(segment) && source.test(path))
    );
}

function options() {
    const string = { type: "string", multiple: true };
    const { positionals, values: v } = parseArgs({
        allowPositionals: true,
        options: {
            root: string,
            kind: string,
            name: string,
            slot: string,
            expect: string,
            check: { type: "boolean" },
        },
    });
    const [action] = positionals;
    const [root] = v.root ?? [];
    const [name] = v.name ?? [];
    const [slot] = v.slot ?? [];

    if (
        positionals.length !== 1 ||
        !["begin", "seal", "restore", "status"].includes(action) ||
        v.root?.length !== 1 ||
        !isAbsolute(root) ||
        resolve(root) !== root ||
        v.kind?.length !== 1 ||
        v.kind[0] !== "extension" ||
        v.name?.length !== 1 ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) ||
        !segment(name) ||
        (v.slot && (action === "begin" || v.slot.length !== 1 || !integer(slot))) ||
        (action === "seal" && !slot) ||
        (action !== "seal" && v.expect) ||
        (v.check && action !== "restore")
    ) {
        usage();
    }

    if (action === "seal" && !v.expect) {
        refuse("missing_expectations");
    }

    const expect = new Map();
    const seen = new Set();

    for (const spec of v.expect ?? []) {
        const split = spec.lastIndexOf("=");
        const path = spec.slice(0, split);
        const hash = spec.slice(split + 1);

        if (
            split < 1 ||
            !owned(name, path) ||
            seen.has(path.toLowerCase()) ||
            !(hash === "-" || digest.test(hash))
        ) {
            refuse("invalid_expectation", path);
        }

        expect.set(path, hash);
        seen.add(path.toLowerCase());
    }

    return { action, root, name, slot: Number(slot), expect, check: v.check };
}

// Check each path component, including those leading to .before. No recursive mkdir through links.
function directory(path, create = false) {
    if (create && !stat(path)) {
        mkdirSync(path, { mode: 0o700 });
    }

    const s = stat(path);

    if (!s?.isDirectory() || realpathSync.native(path) !== path) {
        refuse("unsafe_directory", path);
    }

    return s;
}

function read(path) {
    const s = stat(path);

    if (!s?.isFile() || s.nlink !== 1n || (s.mode & 0o7000n) !== 0n) {
        refuse("unsafe_or_missing_file", path);
    }

    // Bound each read, including a damaged manifest. A browser file can be at most 8 MiB.
    if (s.size > 8n * 1024n * 1024n) {
        refuse("oversize_file", path);
    }

    const fd = openSync(
        path,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );

    try {
        if (stamp(fstatSync(fd, { bigint: true })) !== stamp(s)) {
            refuse("changed_during_read", path);
        }

        const bytes = readFileSync(fd);
        const end = stat(path);

        if (!end?.isFile() || end.nlink !== 1n || stamp(end) !== stamp(s)) {
            refuse("changed_during_read", path);
        }

        const info = {
            sha256: sha(bytes),
            stamp: stamp(s),
            mode: Number(s.mode & 0o777n),
            owner: `${s.uid}:${s.gid}`,
        };

        return { bytes, info };
    } finally {
        closeSync(fd);
    }
}

function parent(base, path, create = false) {
    directory(base);

    let folder = base;

    for (const part of path.split("/").slice(0, -1)) {
        folder = join(folder, part);
        directory(folder, create);
    }
}

function scan(base, name, backup = false) {
    directory(base);

    const files = {};
    const seen = new Set();

    const take = (path) => {
        if (seen.size >= 2000) {
            refuse("too_many_files", path);
        }

        if (!owned(name, path) || seen.has(path.toLowerCase())) {
            refuse("ambiguous_source", path);
        }

        seen.add(path.toLowerCase());
        files[path] = read(join(base, path)).info;
    };

    let folders = 0;

    const walk = (folder) => {
        const dir = join(base, folder);

        if (++folders > 500) {
            refuse("too_many_folders", folder);
        }

        directory(dir);

        for (const item of readdirSync(dir).sort()) {
            const path = `${folder}/${item}`;
            const s = stat(join(base, path));

            if (s?.isSymbolicLink() || (!s?.isDirectory() && !s?.isFile())) {
                refuse("unsafe_path", path);
            }

            if (s.isDirectory()) {
                if (!segment(item)) {
                    refuse("unsafe_path", path);
                }

                walk(path);
            } else {
                take(path);
            }
        }
    };

    const names = readdirSync(base);
    const server = `${name}.ts`;
    const sibling = `${name}.js`;
    const index = `${name}/index.js`;

    if (backup && names.some((file) => ![name, server, sibling].includes(file))) {
        refuse("corrupt_checkpoint", base);
    }

    if (!backup && stat(join(base, `${name}.gallery.json`))) {
        refuse("gallery_changed", `${name}.gallery.json`);
    }

    for (const file of [server, sibling, name]) {
        if (stat(join(base, file)) && !names.includes(file)) {
            refuse("ambiguous_source", file);
        }
    }

    take(server);

    if (names.includes(sibling)) {
        take(sibling);
    }

    if (names.includes(name)) {
        walk(name);
    }

    if (Boolean(files[index]) === Boolean(files[sibling])) {
        refuse(files[index] ? "dual_web_entry" : "missing_web_entry", sibling, index);
    }

    return files;
}

function differences(left, right, same = equal) {
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
        (path) => !same(left[path], right[path]),
    );
}

const sameBytes = (a, b) => a?.sha256 === b?.sha256;

function match(left, right, reason, same) {
    const conflicts = differences(left, right, same);

    if (conflicts.length) {
        refuse(reason, ...conflicts);
    }
}

// A checksum detects damaged metadata. A local backup is not an authority against a malicious writer.
function save(folder, data) {
    const temp = join(folder, ".manifest.tmp");
    const content = { ...data, checksum: sha(JSON.stringify(data)) };

    writeFileSync(temp, JSON.stringify(content, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, join(folder, "manifest.json"));
}

function load(folder, name, slot) {
    directory(folder);

    const path = join(folder, "manifest.json");
    const invalid = () => refuse("corrupt_checkpoint", path);

    if (stat(join(folder, ".stage"))) {
        refuse("incomplete_restore", folder);
    }

    if (!equal(readdirSync(folder).sort(), ["files", "manifest.json"])) {
        invalid();
    }

    const raw = read(path).bytes.toString();
    let record;

    try {
        record = JSON.parse(raw);
    } catch {
        invalid();
    }

    if (!record || raw !== JSON.stringify(record, null, 2) + "\n") {
        invalid();
    }

    const { checksum, ...data } = record;
    const { state, before, after, restored } = data;

    if (
        checksum !== sha(JSON.stringify(data)) ||
        data.schema !== 1 ||
        data.name !== name ||
        data.kind !== "extension" ||
        data.slot !== slot ||
        !["open", "noop", "sealed", "restored"].includes(state) ||
        (state === "open") !== (after === undefined) ||
        (state === "restored") !== (restored !== undefined) ||
        (restored && (!Number.isSafeInteger(data.through) || data.through < slot))
    ) {
        invalid();
    }

    for (const map of [
        before,
        ...(after !== undefined ? [after] : []),
        ...(restored !== undefined ? [restored] : []),
    ]) {
        if (
            !map?.[`${name}.ts`] ||
            Boolean(map[`${name}.js`]) === Boolean(map[`${name}/index.js`])
        ) {
            invalid();
        }

        for (const [file, info] of Object.entries(map)) {
            if (
                !owned(name, file) ||
                !digest.test(info?.sha256) ||
                !/^\d+:\d+:-?\d+:-?\d+:\d+$/.test(info.stamp) ||
                !Number.isInteger(info.mode) ||
                info.mode < 0 ||
                info.mode > 0o777 ||
                !/^\d+:\d+$/.test(info.owner)
            ) {
                invalid();
            }
        }
    }

    match(before, scan(join(folder, "files"), name, true), "corrupt_checkpoint", sameBytes);

    if (restored) {
        match(before, restored, "corrupt_checkpoint", sameBytes);
    }

    return data;
}

function begin(base, history, name, slot, before) {
    const folder = join(history, String(slot));
    const files = join(folder, "files");

    mkdirSync(folder, { mode: 0o700 });
    mkdirSync(files, { mode: 0o700 });

    for (const path of Object.keys(before)) {
        parent(files, path, true);
        parent(base, path);
        writeFileSync(join(files, path), read(join(base, path)).bytes, { flag: "wx", mode: 0o600 });
    }

    match(before, scan(files, name, true), "corrupt_checkpoint", sameBytes);
    match(before, scan(base, name), "changed_during_copy");
    save(folder, { schema: 1, kind: "extension", name, slot, state: "open", before });

    return { slot, state: "open", files: Object.keys(before) };
}

function seal(base, folder, data, live, expect) {
    const { before, slot } = data;
    const changes = differences(before, live);
    const conflicts = [...new Set([...changes, ...expect.keys()])].filter((path) => {
        const wanted = expect.get(path);

        if (wanted === "-") {
            return !before[path] || !!stat(join(base, path));
        }

        return (
            !wanted ||
            live[path]?.sha256 !== wanted ||
            (before[path] &&
                (before[path].mode !== live[path].mode || before[path].owner !== live[path].owner))
        );
    });

    if (conflicts.length) {
        refuse("unexpected_changes", ...conflicts);
    }

    const state = differences(before, live, sameBytes).length ? "sealed" : "noop";

    save(folder, { ...data, state, after: live });

    return { slot, state, changes };
}

function restore(base, folder, data, live, check, through) {
    const { slot, name, before } = data;
    const entry = `${name}.ts`;
    const changes = differences(before, live, sameBytes);
    const writes = changes.filter((path) => before[path] && path !== entry);
    const removes = changes.filter((path) => !before[path]);
    const stage = join(folder, ".stage");
    const device = directory(folder).dev;

    // An unchanged entry needs a fresh watcher too if a removed helper folder must be recreated.
    if (changes.includes(entry) || writes.some((file) => !stat(dirname(join(base, file))))) {
        writes.push(entry);
    }

    const order = [...writes, ...removes];

    for (const path of order) {
        let dir = dirname(join(base, path));

        while (!stat(dir)) {
            dir = dirname(dir);
        }

        if (directory(dir).dev !== device || stat(join(base, path))?.isDirectory()) {
            refuse("unsafe_destination", path);
        }
    }

    if (check) {
        return { slot, state: "sealed", order };
    }

    mkdirSync(stage, { mode: 0o700 });

    const applied = [];
    const staged = new Map();

    try {
        for (const path of writes) {
            const files = join(folder, "files");
            const temp = join(stage, String(staged.size));

            parent(files, path);
            directory(stage);
            writeFileSync(temp, read(join(files, path)).bytes, {
                flag: "wx",
                mode: before[path].mode,
            });
            const { info } = read(temp);

            staged.set(path, { temp, info });

            if (
                !sameBytes(before[path], info) ||
                before[path].mode !== info.mode ||
                before[path].owner !== info.owner
            ) {
                refuse("cannot_stage", path);
            }
        }

        match(live, scan(base, name), "source_drift");

        for (const path of order) {
            const target = join(base, path);

            const prepared = staged.get(path);

            directory(stage);

            if (prepared && !equal(read(prepared.temp).info, prepared.info)) {
                refuse("stage_drift", path);
            }

            if (stat(join(base, `${name}.gallery.json`))) {
                refuse("gallery_changed", `${name}.gallery.json`);
            }

            parent(base, path, !live[path]);

            if (live[path] ? !equal(live[path], read(target).info) : stat(target)) {
                refuse("source_drift", path);
            }

            if (prepared) {
                renameSync(prepared.temp, target);
            } else {
                unlinkSync(target);
            }

            applied.push(path);
        }

        const restored = scan(base, name);

        match(before, restored, "source_drift", sameBytes);
        rmdirSync(stage);
        save(folder, { ...data, state: "restored", restored, through });

        return { slot, state: "restored", applied };
    } catch (error) {
        if (applied.length) {
            throw Object.assign(error, {
                failure: error.message,
                reason: "partial_restore",
                applied,
                remaining: order.slice(applied.length),
            });
        }

        throw error;
    }
}

function run({ action, name, root, slot, expect, check }) {
    const base = join(root, "extensions");
    const history = join(base, ".before", name);
    const lock = join(history, ".lock");
    const writing = action !== "status" && !check;

    if (
        /(?:^|[\\/])(?:src[\\/]server|\.before|\.edits|node_modules)(?:[\\/]|$)/i.test(root) ||
        root === sep
    ) {
        refuse("unsafe_directory", root);
    }

    // Names alone, not the contents of any installed module.
    if (
        readdirSync(new URL("../../src/server/extensions/", import.meta.url)).includes(`${name}.ts`)
    ) {
        refuse("built_in", name);
    }

    directory(root);
    directory(base);
    const current = scan(base, name);

    directory(dirname(history), action === "begin");
    directory(history, action === "begin");

    if (stat(lock)) {
        refuse("locked", lock);
    }

    if (writing) {
        try {
            mkdirSync(lock, { mode: 0o700 });
        } catch (error) {
            if (error.code === "EEXIST") {
                refuse("locked", lock);
            }

            throw error;
        }
    }

    try {
        const slots = readdirSync(history)
            .filter((value) => value !== ".lock")
            .map((value) => {
                if (!integer(value)) {
                    refuse("unknown_slot", value);
                }

                directory(join(history, value));

                return Number(value);
            })
            .sort((a, b) => b - a);
        const latest = slots[0] ?? 0;
        const folder = (n) => join(history, String(n));

        if (action === "begin") {
            // A legacy numbered copy is a barrier, never a restore candidate. Allocate above it.
            if (
                latest &&
                stat(join(folder(latest), "manifest.json")) &&
                load(folder(latest), name, latest).state === "open"
            ) {
                refuse("unsealed_slot", latest);
            }

            if (!Number.isSafeInteger(latest + 1)) {
                refuse("unknown_slot", latest);
            }

            return begin(base, history, name, latest + 1, current);
        }

        if (!latest || (slot && !slots.includes(slot))) {
            refuse("unknown_slot", slot || null);
        }

        if (action === "seal" && slot !== latest) {
            refuse("stale_slot", slot);
        }

        // Walk back through *verified* restores only. Their fresh stamps replace the old ones
        // only when each before image exactly matches the preceding edit, stamps included.
        const chain = [];

        for (let n = latest; n > 0; n--) {
            const data = load(folder(n), name, n);
            const { state } = data;

            if (action === "status" && (!slot || n === slot)) {
                return {
                    slot: n,
                    state,
                    conflicts: differences(data.restored ?? data.after ?? data.before, current),
                };
            }

            if (action === "seal") {
                if (state !== "open") {
                    refuse("not_open", n);
                }

                match(current, scan(base, name), "source_drift");

                return seal(base, folder(n), data, current, expect);
            }

            if (state === "restored") {
                if (slot === n) {
                    refuse("already_restored", n);
                }

                // A restore of 2 after 3 already checked 3. Do not compare its obsolete stamps again.
                if (data.through > latest) {
                    refuse("unknown_slot", data.through);
                }

                while (chain.length && chain.at(-1).slot <= data.through) {
                    chain.pop();
                }

                chain.push(data);
                continue;
            }

            if (state !== "sealed" || (slot && slot !== n)) {
                refuse(state === "open" ? "unsealed_slot" : "stale_slot", n);
            }

            let live = current;

            for (const link of chain) {
                match(link.restored, live, "source_drift");
                live = link.before;
            }

            match(data.after, live, "source_drift");

            return restore(base, folder(n), data, current, check, latest);
        }

        refuse("already_restored", latest);
    } finally {
        if (writing) {
            rmdirSync(lock);
        }
    }
}

try {
    console.log(JSON.stringify({ ok: true, ...run(options()) }));
} catch (error) {
    const { reason, conflicts = [], applied, remaining, failure } = error;

    console.log(
        JSON.stringify({
            ok: false,
            reason: reason ?? error.message,
            conflicts,
            applied,
            remaining,
            failure,
        }),
    );
    process.exitCode = reason && !applied ? 2 : 1;
}
