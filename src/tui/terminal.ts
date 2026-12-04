/**
 * What pocket-tui writes to the terminal besides its screen: the program status (OSC 7501), sent only to a terminal
 * that says it takes it, and the resume command (OSC 7577), sent only with the token the terminal gave. Each writer
 * takes the function that writes, so the tests read the bytes.
 */
import { accessSync, constants, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
    DEVICE_ATTRIBUTES_QUERY,
    type ResumeCommand,
    resumeClear,
    resumeReport,
    sameReport,
    STATUS_QUERY,
    type StatusReport,
    statusReport,
    statusSupport,
    terminalTitle,
} from "./rex.ts";

/** Strip recognized OSC 7501 and DA1 probe replies, returning any ordinary user input typed during startup (finding 34). */
export function extractProbeLeftover(raw: string): string {
    return raw
        .replace(/\x1b\]7501;\?[^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
        .replace(/\x1b\[\?[0-9;]*c/g, "");
}

export interface StatusProbeResult {
    supported: boolean;
    /** Any ordinary user bytes (typing) received during the probe, to replay once the TUI starts. */
    leftover: string;
    /** True when the person pressed Ctrl+C during the startup probe. */
    interrupted: boolean;
}

/**
 * Ask the terminal whether it takes OSC 7501, before the screen starts (finding 34):
 * - honors `Ctrl+C` (`\x03`) immediately instead of swallowing it during the timeout
 * - preserves any non-protocol user typing in `leftover` so startup input is never lost
 * - `POCKET_TUI_STATUS=1` or `0` decides without asking
 */
export function probeStatusSupport(
    input: NodeJS.ReadStream = process.stdin,
    output: NodeJS.WriteStream = process.stdout,
    timeoutMs = 350,
): Promise<StatusProbeResult> {
    const forced = process.env.POCKET_TUI_STATUS;

    if (forced === "1" || forced === "0") {
        return Promise.resolve({ supported: forced === "1", leftover: "", interrupted: false });
    }

    if (!input.isTTY || !output.isTTY) {
        return Promise.resolve({ supported: false, leftover: "", interrupted: false });
    }

    return new Promise((resolve) => {
        const wasRaw = input.isRaw;
        let heard = "";

        const finish = (supported: boolean, interrupted = false) => {
            clearTimeout(timer);
            input.off("data", hear);
            input.setRawMode(wasRaw);
            input.pause();
            resolve({
                supported,
                leftover: interrupted ? "" : extractProbeLeftover(heard),
                interrupted,
            });
        };

        const hear = (chunk: Buffer) => {
            const text = chunk.toString("latin1");

            if (text.includes("\u0003")) {
                finish(false, true);

                return;
            }

            heard += text;
            const supported = statusSupport(heard);

            if (supported !== undefined) {
                finish(supported);
            }
        };

        const timer = setTimeout(() => finish(false), timeoutMs);

        input.setRawMode(true);
        input.on("data", hear);
        input.resume();
        output.write(STATUS_QUERY + DEVICE_ATTRIBUTES_QUERY);
    });
}

/** Compatibility wrapper returning only whether OSC 7501 is supported. */
export async function detectStatusSupport(
    input: NodeJS.ReadStream = process.stdin,
    output: NodeJS.WriteStream = process.stdout,
    timeoutMs = 350,
): Promise<boolean> {
    return (await probeStatusSupport(input, output, timeoutMs)).supported;
}

/** Sends a status report when it changes, to a terminal that takes them; nothing to one that does not. */
export class StatusOutput {
    readonly supported: boolean;
    readonly #write: (bytes: string) => void;
    #last: StatusReport | undefined;

    constructor(write: (bytes: string) => void, supported: boolean) {
        this.#write = write;
        this.supported = supported;
    }

    /** Report `status`, unless it is the record the terminal has. */
    set(status: StatusReport): void {
        if (!this.supported || sameReport(this.#last, status)) {
            return;
        }

        this.#last = status;
        this.#write(statusReport(status));
    }

    /** Report the last status again: the terminal may have dropped it (after a stop and continue). */
    again(): void {
        if (this.supported && this.#last !== undefined) {
            this.#write(statusReport(this.#last));
        }
    }

    /** Remove the record: the person quit. */
    clear(): void {
        if (this.supported && this.#last !== undefined) {
            this.#last = undefined;
            this.#write(statusReport({ state: "clear" }));
        }
    }
}

/** Sends the resume command when it changes, with the terminal's token; nothing without a token. */
export class ResumeOutput {
    readonly #write: (bytes: string) => void;
    readonly #token: string | undefined;
    readonly #pid: number;
    readonly #now: () => number;
    #last: string | undefined;
    #command: ResumeCommand | undefined;

    constructor(
        write: (bytes: string) => void,
        token: string | undefined,
        pid = process.pid,
        now = Date.now,
    ) {
        this.#write = write;
        this.#token = token;
        this.#pid = pid;
        this.#now = now;
    }

    get enabled(): boolean {
        return this.#token !== undefined;
    }

    #sender() {
        return { token: this.#token!, pid: this.#pid, time: Math.floor(this.#now() / 1000) };
    }

    /**
     * Report `command`, unless it is the one reported last. A command the protocol cannot carry clears the record
     * instead, so the terminal does not bring back an older one.
     */
    report(command: ResumeCommand): void {
        const key = JSON.stringify(command);

        if (this.#token === undefined || key === this.#last) {
            return;
        }

        this.#last = key;
        this.#command = command;
        this.#write(resumeReport(command, this.#sender()) ?? resumeClear(this.#sender()));
    }

    /** Report the last command again, with the time now: after a stop and continue, another program may have reported. */
    again(): void {
        const command = this.#command;

        if (command !== undefined) {
            this.#last = undefined;
            this.report(command);
        }
    }

    /** Remove the record: the person quit pocket-tui. Never at SIGHUP or SIGTERM, when the record is needed. */
    clear(): void {
        if (this.#token === undefined || this.#command === undefined) {
            return;
        }

        this.#last = undefined;
        this.#command = undefined;
        this.#write(resumeClear(this.#sender()));
    }
}

/** Sends the terminal title (OSC 2) when it changes, so Rex tabs and terminal windows show the active session. */
export class TitleOutput {
    readonly #write: (bytes: string) => void;
    #last: string | undefined;

    constructor(write: (bytes: string) => void) {
        this.#write = write;
    }

    set(title: string): void {
        const bytes = terminalTitle(title);

        if (bytes === this.#last) {
            return;
        }

        this.#last = bytes;
        this.#write(bytes);
    }

    clear(): void {
        if (this.#last !== undefined) {
            this.#last = undefined;
            this.#write(terminalTitle(""));
        }
    }
}

/** The real path of `name` as PATH finds it, if it is there and can run. */
export function onPath(name: string, path = process.env.PATH ?? ""): string | undefined {
    for (const folder of path.split(delimiter)) {
        if (folder === "") {
            continue;
        }

        const file = join(folder, name);

        try {
            accessSync(file, constants.X_OK);

            return realpathSync(file);
        } catch {
            // Not here.
        }
    }

    return undefined;
}
