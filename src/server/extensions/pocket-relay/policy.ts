/** The stock poll, reconnect, and guide policy. It never gets a connector's credentials or stored state. */
import type { RelayPolicy } from "pi-pocket/api/relay";

const BACKOFF_MIN = 5_000;
const BACKOFF_MAX = 15 * 60_000;
const RETRY_AFTER_MAX = 24 * 3_600_000;
/** A stream that ran this long before it ended was well: its backoff starts again. */
const STABLE = 60_000;
const DEFAULT =
    "A message came through the relay. Read it. Answer it when it asks something of you, or when the owner's instructions say so.";

const backoff = (failures: number, min: number): number =>
    Math.min(BACKOFF_MAX, min * 2 ** Math.max(0, failures - 1)) * (1 + Math.random() * 0.2);

export const policy: RelayPolicy = {
    async run(connection) {
        let failures = 0;

        while (!connection.signal.aborted) {
            const started = Date.now();
            const result = await connection.connect();

            if (result === "stopped" || connection.signal.aborted) {
                return;
            }

            if (result === "ok" && connection.shape === "poll") {
                failures = 0;
                await connection.sleep(connection.interval * 1000);
                continue;
            }

            // A stream that ends by itself connects again soon; one that keeps ending backs off.
            if (Date.now() - started > STABLE) {
                failures = 0;
            }

            failures += 1;

            if (result === "ok") {
                await connection.sleep(backoff(failures, 1000));
                continue;
            }

            // A service's retry-after is a floor, not the wait: one of 0, or 1 s each time, still backs off.
            const wait = Math.min(
                RETRY_AFTER_MAX,
                Math.max(
                    result.retryAfter ?? 0,
                    backoff(failures, result.retryAfter === undefined ? BACKOFF_MIN : 1000),
                ),
            );

            connection.waiting(wait);
            await connection.sleep(wait);
        }
    },
    instructions(name, instructions, canReply) {
        const own = instructions.trim() || DEFAULT;

        return canReply
            ? `${own}\n\nTo answer, call relay_reply with connector "${name}" and reply_to set to the event id. Your answer goes to the people there: never put secrets or private data in it.`
            : `${own}\n\nThis connector only listens: there is no way to answer there.`;
    },
};
