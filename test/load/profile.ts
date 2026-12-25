/** What blocked the main thread: a CPU profile, cut to the moments in which a 5 ms heartbeat came late. */
import { Session } from "node:inspector/promises";

type Node = {
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number };
    children?: number[];
};

const now = () => Number(process.hrtime.bigint() / 1000n);

export class Blocks {
    #session = new Session();
    #beats: { from: number; to: number }[] = [];
    #timer: NodeJS.Timeout | undefined;
    #last = now();
    #startedAt = 0;

    async start(): Promise<void> {
        this.#beats = [];
        this.#session.connect();
        await this.#session.post("Profiler.enable");
        await this.#session.post("Profiler.setSamplingInterval", { interval: 1000 });
        await this.#session.post("Profiler.start");
        this.#startedAt = now();
        this.#last = now();
        this.#timer = setInterval(() => {
            const at = now();

            if (at - this.#last > 25_000) {
                this.#beats.push({ from: this.#last, to: at });
            }

            this.#last = at;
        }, 5);
    }

    /** The late heartbeats (over 25 ms), and which code the time in them went to, as "what called it". */
    async stop() {
        clearInterval(this.#timer);
        const { profile } = await this.#session.post("Profiler.stop");

        this.#session.disconnect();
        const nodes = new Map<number, Node>();
        const parent = new Map<number, number>();

        for (const node of profile.nodes as Node[]) {
            nodes.set(node.id, node);

            for (const child of node.children ?? []) {
                parent.set(child, node.id);
            }
        }

        const name = (node: Node) =>
            `${node.callFrame.functionName || "(anon)"} ${node.callFrame.url.replace(/^.*\/(src\/server|@earendil-works|node_modules)\//, "")}:${node.callFrame.lineNumber + 1}`;

        const label = (id: number): { leaf: string; owner: string } => {
            const stack: Node[] = [];

            for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
                stack.push(nodes.get(at)!);
            }

            const leaf = stack[0]!;
            // The two nearest frames with a file: a native call says nothing without who called it.
            const named = stack.filter((node) =>
                /\/(src\/server|@earendil-works|node_modules)\//.test(node.callFrame.url),
            );

            return {
                leaf: leaf.callFrame.functionName,
                owner: named.slice(0, 2).map(name).join(" < ") || leaf.callFrame.functionName,
            };
        };

        const spans = this.#beats.sort((a, b) => a.from - b.from);
        const owners = new Map<string, { ms: number; worst: number }>();
        // The profiler has a clock of its own on some systems: both start together.
        let at = this.#startedAt;
        let index = 0;
        const inSpan = new Map<string, number>();

        const closeSpan = () => {
            for (const [owner, ms] of inSpan) {
                const total = owners.get(owner) ?? { ms: 0, worst: 0 };

                total.ms += ms;
                total.worst = Math.max(total.worst, ms);
                owners.set(owner, total);
            }

            inSpan.clear();
        };

        for (const [sample, delta] of (profile.timeDeltas ?? []).entries()) {
            at += delta;

            while (index < spans.length && at > spans[index]!.to) {
                closeSpan();
                index++;
            }

            if (index < spans.length && at >= spans[index]!.from) {
                const { leaf, owner } = label(profile.samples![sample]!);

                if (leaf !== "(idle)") {
                    const key = `${leaf} | ${owner}`;

                    inSpan.set(key, (inSpan.get(key) ?? 0) + delta / 1000);
                }
            }
        }

        closeSpan();
        const lengths = spans.map((span) => (span.to - span.from) / 1000).sort((a, b) => b - a);

        return {
            blocks: {
                over25: lengths.length,
                over50: lengths.filter((ms) => ms > 50).length,
                over100: lengths.filter((ms) => ms > 100).length,
                sumMs: Math.round(lengths.reduce((a, b) => a + b, 0)),
                worstMs: lengths.slice(0, 5).map(Math.round),
            },
            top: [...owners]
                .sort((a, b) => b[1].ms - a[1].ms)
                .slice(0, 22)
                .map(
                    ([owner, { ms, worst }]) =>
                        `${Math.round(ms)} ms (worst ${Math.round(worst)}) ${owner}`,
                ),
        };
    }
}
