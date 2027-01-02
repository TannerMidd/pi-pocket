// Resolve the same declaration at each labelled entry point and again on the press. A view can still
// ask to open its own routes, but only the actual host row takes this path. No callback gets the press.
import { bindingFor, COMMAND_SCREEN, COMMANDS } from "./command-bindings.js";
import { openFind } from "./find-open.js";
import { serviceOf } from "./points.js";
import { takePress } from "./press.js";
import { safeMode } from "./safe-mode.js";
import { screenAddress, screenTarget } from "./screen-address.js";
import { visitNow } from "./sessions.js";
import { scoped, store, viewSynced } from "./store.js";
import { viewRules } from "./views.js";
import { WIDE } from "./wide.js";

// The list in hello is already filtered for this person. A retained browser version, even if
// it still draws during a live edit, cannot supply any of the three registrations for a press.
function listed(record) {
    const entry = record && store.state.server?.ui?.find((item) => item.module === record.module);

    return (
        entry &&
        entry.url === record.url &&
        entry.edit?.revision === record.edit &&
        (entry.shipped === true) === record.shipped &&
        (entry.reports === true) === record.reports &&
        !entry.locked &&
        !record.retiring &&
        !record.locked
    );
}

// The SDK copied and checked these own fields at registration. A conditional, stateful or
// callback-driven control is not evidence of an unconditional open. Do not call it to find out.
function staticOpen(spec) {
    return (
        (spec.listed === undefined || spec.listed === true) &&
        spec.run === undefined &&
        spec.available === undefined &&
        spec.getLabel === undefined &&
        spec.getTitle === undefined &&
        spec.pressed === undefined &&
        spec.current === undefined &&
        spec.press === undefined &&
        spec.pins === undefined &&
        !spec.keepMenu
    );
}

function sourceName(id, origin) {
    if (Object.hasOwn(COMMANDS, id)) {
        return id;
    }

    if (!origin || origin.record.shipped || !staticOpen(origin.spec)) {
        return null;
    }

    const { record, spec, kind } = origin;

    if (kind === "panel") {
        return screenTarget(record.module, kind, spec.id);
    }

    const opens = ["page", "sheet", "panel"].find(
        (field) => Object.hasOwn(spec, field) && spec[field] !== undefined,
    );

    return opens && screenTarget(record.module, opens, spec[opens]);
}

// A public body alone is not enough: some sheets need private opening props. Its own, listed
// launcher action proves that the start screen is public with no payload, and keeps an original
// reachable even when a different labelled control is redirected. Use neither action's run().
function moduleDestination(host, target, session, piece) {
    const [, module, kind, id] = screenAddress(target);
    const record = host.ready(module);

    if (!listed(record) || record.shipped || (kind === "panel" && session === null)) {
        return null;
    }

    const screen = host.screen(target);
    const source = record.adds[kind].get(id);

    if (
        !source ||
        screen?.record !== record ||
        source.settings ||
        source.frame === "own" ||
        source.available !== undefined ||
        (source.address && store.state.family)
    ) {
        return null;
    }

    // A history address alone never opts in. Keep the page's closed set on this exact registration.
    if (
        piece !== undefined &&
        (kind !== "page" ||
            source.address !== true ||
            !Object.hasOwn(source, "commandPieces") ||
            !source.commandPieces?.includes(piece))
    ) {
        return null;
    }

    for (const opener of record.adds.launcher.values()) {
        if (Object.hasOwn(opener, kind) && opener[kind] === id && staticOpen(opener)) {
            return {
                source,
                opener,
                label: `${source.title} (${module})${piece ? ` · ${piece}` : ""}`,
                open:
                    piece === undefined
                        ? () => host.open[kind](module, id)
                        : () => host.open.page(module, id, { piece }),
            };
        }
    }

    return null;
}

// Installed commands have distinct product identities. Neither an edit nor a recovery row
// counts as an installed command, and a module cannot opt a core command in by naming it.
function destination(host, id, session) {
    if (typeof id !== "string") {
        return moduleDestination(host, id.page, session, id.piece);
    }

    if (!Object.hasOwn(COMMANDS, id)) {
        return moduleDestination(host, id, session);
    }

    const command = COMMANDS[id];
    const { family, name, module } = command;

    if (family === "find") {
        return (
            session !== null && {
                source: command,
                label: "Find in this session",
                open: () => openFind(),
            }
        );
    }

    const record = host.ready(module);
    const source = record?.adds.launcher.get(name);

    if (!source || source.listed === false || !record.shipped || record.edit || !listed(record)) {
        return null;
    }

    const service = serviceOf(family);
    const label = source.label;

    if (family === "core:media" && service?.available(name)) {
        return { source, label, open: () => service.open(name) };
    }

    if (family === "core:automations" && session !== null && service?.get()[name]) {
        return { source, label, open: () => service.open(session, name) };
    }

    return null;
}

function resolve(host, id, surface, origin) {
    const {
        me,
        auth,
        connection,
        streamId,
        board,
        page,
        missing,
        conversationId: session,
        view,
        sheet,
        launcher,
    } = store.state;

    if (
        me?.role !== "owner" ||
        scoped() ||
        safeMode() ||
        auth ||
        connection !== "open" ||
        !streamId ||
        board ||
        page ||
        missing ||
        (surface === "launcher" ? !launcher : launcher || sheet?.type !== surface) ||
        (session !== null && (!viewSynced(session) || view.conversation.kind !== "session"))
    ) {
        return null;
    }

    const choice = viewRules(COMMAND_SCREEN);
    const layout = WIDE.matches ? "wide" : "phone";
    const context = session === null ? "home" : "session";
    const rule = choice && bindingFor(choice.data.bindings, id, { surface, layout, context });

    if (!rule || rule.to === id) {
        return null;
    }

    const author = host.registration(choice.id);

    if (!listed(author.record)) {
        return null;
    }

    if (origin) {
        const { record, spec, kind } = origin;

        if (
            host.ready(record.module) !== record ||
            record.adds[kind].get(spec.id) !== spec ||
            (kind === "rail" && host.opened(record, spec))
        ) {
            return null;
        }
    }

    const from = destination(host, id, session);
    const to = destination(host, rule.to, session);

    return (
        from &&
        to && {
            stamp: [
                me.id,
                streamId,
                visitNow(),
                session,
                sheet,
                layout,
                author.spec,
                rule,
                from.source,
                from.opener,
                from.label,
                to.source,
                to.opener,
                to.label,
            ],
            from,
            to,
        }
    );
}

/** Only the caller that draws this label can use the matching run. Never substitute another action on a stale press. */
export function commandRow(host, item, surface, label, origin) {
    const id = surface && sourceName(item, origin);
    const shown = id && resolve(host, id, surface, origin);

    if (!shown) {
        return null;
    }

    function press(event, which) {
        if (
            !(event instanceof Event) ||
            !event.target?.isConnected ||
            !(
                event.type === "click" ||
                (surface === "launcher" &&
                    event.type === "keydown" &&
                    event.key === "Enter" &&
                    !event.repeat)
            ) ||
            !takePress(event)
        ) {
            return false;
        }

        const now = resolve(host, id, surface, origin);

        if (!now || !shown.stamp.every((value, index) => value === now.stamp[index])) {
            return false;
        }

        now[which].open();

        return true;
    }

    return {
        label: `${label} → ${shown.to.label}`,
        run: (event) => press(event, "to"),
        original: shown.from.opener && ((event) => press(event, "from")),
    };
}
