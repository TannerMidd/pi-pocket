// Crash helpers: run tear/wt-crash-child.ts, kill it with SIGKILL when it reaches the git command, and report.
import { spawn } from "node:child_process";
import { join } from "node:path";

export async function crashAt(
    env: { DATA: string; CWD: string; HOME_DIR: string; OP: string; AT: string; SESSION?: string },
    root: string,
): Promise<string> {
    const child = spawn(process.execPath, [join(import.meta.dirname, "crash-child.ts")], {
        env: {
            ...process.env,
            ...env,
            PI_CODING_AGENT_DIR: join(root, "agent"),
            PI_POCKET_GUARD: "off",
            PI_POCKET_DIR: join(root, "pocket"),
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";

    child.stderr.on("data", (d: Buffer) => {
        err += d.toString();
    });

    return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`crash child timed out: ${out} ${err.slice(-500)}`));
        }, 30_000);

        child.stdout.on("data", (d: Buffer) => {
            out += d.toString();

            if (/^(HIT|DONE|ERR)/m.test(out)) {
                child.kill("SIGKILL");
            }
        });
        child.on("exit", () => {
            clearTimeout(timer);
            resolve(out.trim());
        });
    });
}
