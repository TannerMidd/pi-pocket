/** The owner creates projects with tasks. A dashboard service sums only the caller's open work. */
import type { Host, Web, WebRequest } from "pi-pocket";

export const pocketApi = 2;

export interface Workload {
    open(request: WebRequest): Promise<{ project: string; tasks: number; hours: number }[]>;
}

export default function setup(_host: Host, web: Web) {
    const policy = { typed: true, grants: true, services: "read", scope: "app" } as const;

    web.records("projects", {
        ...policy,
        versions: [{ version: 1, fields: { name: "string" } }],
    });
    const tasks = web.records("tasks", {
        ...policy,
        versions: [
            {
                version: 1,
                large: true,
                fields: {
                    project: { ref: "projects" },
                    title: "string",
                    done: "boolean",
                    hours: "number",
                },
                indexes: { workload: ["done", "project", "title"], byTitle: ["title"] },
            },
        ],
    });

    web.client("project-data.js");
    web.route("GET", "work", (request) =>
        tasks.query(request, {
            join: { via: "project" },
            orderBy: ["title"],
            limit: 50,
        }),
    );
    web.route("POST", "work", async (request) => {
        const { project, title, hours, revision, linkedRevision } = request.body;

        if (
            typeof project !== "string" ||
            !project.trim() ||
            typeof title !== "string" ||
            !title.trim() ||
            typeof hours !== "number" ||
            !Number.isFinite(hours) ||
            hours < 0 ||
            typeof revision !== "string" ||
            typeof linkedRevision !== "string"
        ) {
            throw web.error(400, "Give a project, task, hours and both revisions.");
        }

        await web.saveRecords(request, {
            projects: {
                revision: linkedRevision,
                changes: [{ add: { name: project.trim() }, as: "new" }],
            },
            tasks: {
                revision,
                changes: [{ add: { project: "@new", title: title.trim(), hours, done: false } }],
            },
        });

        return { saved: true };
    });
    web.route("POST", "finish", async (request) => {
        const { revision, id } = request.body;

        if (typeof revision !== "string" || typeof id !== "string") {
            throw web.error(400, "Give the task id and revision.");
        }

        const task = (await tasks.query(request, { id })).rows[0];

        if (!task) {
            throw web.error(409, "Read the tasks again.");
        }

        await tasks.save(request, revision, [
            { replace: id, fields: { ...task.fields, done: true } },
        ]);

        return { saved: true };
    });
    web.provide(
        {
            async open(request) {
                const page = await tasks.query(request, {
                    where: { done: false },
                    orderBy: ["project", "title"],
                    join: { via: "project" },
                    groupBy: "project",
                    aggregate: { hours: { op: "sum", field: "hours" } },
                    limit: 1000,
                });

                return page.groups!.map(({ linked, count, aggregate }) => ({
                    project: String(linked!.fields.name),
                    tasks: count,
                    hours: aggregate.hours!,
                }));
            },
        } satisfies Workload,
        { capability: "project-workload" },
    );
}
