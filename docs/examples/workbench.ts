/**
 * Workbench puts sessions side by side under tabs, and gives each one a brief: its goal, and what done means.
 * An example drop-in: copy it and the `workbench` folder into `~/.pi-pocket/extensions/`, then ask Pi to turn it on.
 * The server part keeps the briefs, and gives Pi a tool that reads the brief of its own session. It runs nothing.
 */
import { randomUUID } from "node:crypto";
import { defineDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
// A type import is gone when the module runs. In the drop-in folder the types are beside this file: ./_pocket.d.ts
import type { Host, Web, WebRequest } from "../../types/pocket.d.ts";

type Brief = { goal: string; points: { id: string; text: string; done: boolean }[] };

const MOST_POINTS = 50;
const MOST_TEXT = 500;
const EMPTY: Brief = { goal: "", points: [] };

/** A session's brief. A document kind is stored data: named after the module, and never renamed. */
const BriefDoc = defineDoc<Brief>({
    kind: "x.workbench.brief",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    checkpointWhen: () => false,
    initial: () => ({ goal: "", points: [] }),
});

/** The brief as Pi reads it. */
function inWords({ goal, points }: Brief): string {
    if (goal === "" && points.length === 0) {
        return "This session has no brief.";
    }

    return [
        goal && `Goal: ${goal}`,
        points.length > 0 && "Done means:",
        ...points.map(({ text, done }) => `- [${done ? "x" : " "}] ${text}`),
    ]
        .filter(Boolean)
        .join("\n");
}

// It only reads, so it can run again after a restart, and in plan mode.
const readBrief = Object.assign(
    defineTool({
        name: "workbench_brief",
        description:
            "Read this session's brief: the goal, and what done means, as the person wrote them. Read it before you say that work is done.",
        parameters: obj({}),
        replay: "safe",
        execute: async (_args, api, context) => {
            const brief = (await api.snapshot(BriefDoc, api.conversationId, context)) ?? EMPTY;

            return { output: [{ type: "text" as const, text: inWords(brief) }], details: brief };
        },
    }),
    { annotations: { readOnlyHint: true } },
);

export const pocketApi = 2;

export default function createWorkbench(_host: Host, web: Web) {
    /** The session that a request names, when this person can see it. */
    const sessionOf = (request: WebRequest) => {
        const found = request.sessions().find(({ id }) => String(id) === request.params.id);

        if (found === undefined) {
            throw web.error(404, "No such session");
        }

        return found.id as never;
    };

    const words = (value: unknown) => {
        if (typeof value !== "string" || value.length > MOST_TEXT) {
            throw web.error(400, `Write ${MOST_TEXT} characters at most.`);
        }

        return value.trim();
    };

    web.route(
        "GET",
        "briefs/:id",
        async (request) =>
            (await request.snapshot(BriefDoc, sessionOf(request), request.context)) ?? EMPTY,
    );

    // One change at a time, so 2 tabs never write over each other: { goal }, { add }, { point, done }, or { remove }.
    web.route("PATCH", "briefs/:id", async (request) => {
        const id = sessionOf(request);
        const { goal, add, point, done, remove } = request.body;

        const brief = await request.commit(async (tx) => {
            const doc = await tx.doc(BriefDoc, id);

            if (goal !== undefined) {
                doc.goal = words(goal);
            } else if (add !== undefined) {
                const text = words(add);

                if (doc.points.length >= MOST_POINTS) {
                    throw web.error(400, `A brief has ${MOST_POINTS} points at most.`);
                }

                if (text !== "" && !doc.points.some((each) => each.text === text)) {
                    doc.points.push({ id: randomUUID(), text, done: false });
                }
            } else if (remove !== undefined) {
                doc.points = doc.points.filter((each) => each.id !== remove);
            } else {
                const found = doc.points.find((each) => each.id === point);

                if (found === undefined) {
                    throw web.error(404, "That point is gone.");
                }

                found.done = done === true;
            }

            return { goal: doc.goal, points: doc.points.map((each) => ({ ...each })) };
        });

        web.send("brief", { id });

        return brief;
    });

    // For the routes of other modules. It answers for the person who asked there, so it shows nothing more to them.
    web.provide?.({
        async progress(request: WebRequest, ids: readonly number[]) {
            const seen = request.sessions().filter(({ id }) => ids.includes(id));

            return Promise.all(
                seen.map(async ({ id }) => {
                    const { points } =
                        (await request.snapshot(BriefDoc, id as never, request.context)) ?? EMPTY;

                    return {
                        id,
                        done: points.filter((each) => each.done).length,
                        total: points.length,
                    };
                }),
            );
        },
    });

    web.client("workbench", { access: "owner" });

    // Each person's own, on all their devices. How wide the sides are stays in the browser.
    web.preferences?.([
        {
            name: "beside",
            label: "Sessions beside the one in front",
            type: "number",
            default: 2,
            min: 1,
            max: 3,
        },
        {
            name: "list",
            label: "Keep the session list open in a session",
            type: "boolean",
            default: false,
        },
    ]);

    return defineExtension({ name: "example-workbench", tools: [readBrief] });
}
