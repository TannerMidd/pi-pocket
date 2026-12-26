/** Asks the server for something small all the time, from another process, and prints how long each answer took. */
import { request } from "node:http";

const [port, token] = process.argv.slice(2);
const times: { at: number; ms: number }[] = [];
let stop = false;

const ask = () =>
    new Promise<void>((resolve) => {
        const at = performance.now();
        const call = request(
            {
                host: "127.0.0.1",
                port,
                path: "/api/me",
                headers: { authorization: `Bearer ${token}`, "x-pocket": "1" },
            },
            (response) => {
                response.resume();
                response.on("end", () => {
                    times.push({ at: Date.now(), ms: performance.now() - at });
                    resolve();
                });
            },
        );

        call.on("error", () => resolve());
        call.end();
    });

process.on("message", (message: string) => {
    if (message === "take") {
        const taken = times
            .splice(0)
            .map((each) => each.ms)
            .sort((a, b) => a - b);
        const at = (part: number) =>
            Math.round(
                (taken[Math.min(taken.length - 1, Math.floor(taken.length * part))] ?? 0) * 10,
            ) / 10;

        process.send!({
            count: taken.length,
            p50: at(0.5),
            p95: at(0.95),
            p99: at(0.99),
            max: at(1),
            over100: taken.filter((ms) => ms > 100).length,
        });
    } else {
        stop = true;
        process.disconnect!();
    }
});

while (!stop) {
    await ask();
    await new Promise((resolve) => setTimeout(resolve, 20));
}
