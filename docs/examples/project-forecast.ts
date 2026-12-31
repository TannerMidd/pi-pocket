/** An alternative workload provider. Use a flat forecast, not a project table and a join. */
import type { Host, Web } from "pi-pocket";
import type { Workload } from "./project-data.ts";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    const shifts = web.records("tasks", {
        scope: "app",
        typed: true,
        services: "read",
        grants: true,
        versions: [
            {
                version: 1,
                fields: { job: "string", minutes: "number" },
                indexes: { schedule: ["job"] },
            },
        ],
    });

    web.route("GET", "shifts", (request) => shifts.query(request, { orderBy: ["job"] }));
    web.route("POST", "shifts", async (request) => {
        const { revision, job, minutes } = request.body;

        if (
            typeof revision !== "string" ||
            typeof job !== "string" ||
            !job.trim() ||
            typeof minutes !== "number" ||
            !Number.isFinite(minutes) ||
            minutes <= 0
        ) {
            throw web.error(400, "Give the current revision, job and minutes.");
        }

        const result = await shifts.save(request, revision, [
            { add: { job: job.trim(), minutes } },
        ]);

        return { revision: result.revision };
    });
    web.provide(
        {
            async open(request) {
                const page = await shifts.query(request, {
                    groupBy: "job",
                    orderBy: ["job"],
                    aggregate: { minutes: { op: "sum", field: "minutes" } },
                    limit: 1000,
                });

                return page.groups!.map(({ key, count, aggregate }) => ({
                    project: String(key),
                    tasks: count,
                    hours: aggregate.minutes! / 60,
                }));
            },
        } satisfies Workload,
        { capability: "project-workload" },
    );
}
