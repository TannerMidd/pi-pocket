const labels = {
    oldDetails: "Finding old details",
    currentPlan: "Following the current plan",
    recentDetails: "Using recent details",
    openDecision: "Not inventing a decision",
} as const;

const kinds = Object.keys(labels) as (keyof typeof labels)[];

type Counts = { pairs: number; off: number; on: number };

/** Pass counts must compare the same questions in both settings. Supply public-safe prose only. */
export type ReaderReportInput = {
    results: Partial<Record<keyof typeof labels, Counts>>;
    exactOldDetails?: Counts;
    savedAnswers: number;
    matchedPairs: number;
    interruptedAnswers: number | null;
    unknownAnswers: number | null;
    scope: string;
    example?: string;
    coverageNote?: string;
};

function checkCount(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) {
        throw new Error("Counts must be nonnegative whole numbers.");
    }
}

function checkInput(data: ReaderReportInput): void {
    checkCount(data.savedAnswers);
    checkCount(data.matchedPairs);

    for (const n of [data.interruptedAnswers, data.unknownAnswers]) {
        if (n !== null) {
            checkCount(n);
        }
    }

    for (const counts of [...kinds.map((k) => data.results[k]), data.exactOldDetails]) {
        if (!counts) {
            continue;
        }

        const { pairs, off, on } = counts;

        for (const n of [pairs, off, on]) {
            checkCount(n);
        }

        if (off > pairs || on > pairs || pairs * 2 > data.savedAnswers) {
            throw new Error("A comparison cannot exceed its available answers.");
        }
    }

    const pairs = kinds.reduce((sum, k) => sum + (data.results[k]?.pairs ?? 0), 0);

    if (pairs !== data.matchedPairs || 2 * pairs > data.savedAnswers) {
        throw new Error("The matched pair count must agree with the whole-task counts.");
    }

    if (!data.scope.trim()) {
        throw new Error("Describe which conversations this test covers.");
    }
}

function numberOf(n: number, noun: string): string {
    return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function taskVerdict(data: ReaderReportInput): string {
    if (data.matchedPairs === 0) {
        return "No whole task had a scored answer in both settings.";
    }

    if (data.matchedPairs === 1) {
        return "Only 1 whole task had two scored answers. That cannot establish a pattern.";
    }

    const compared = kinds.filter((k) => data.results[k]?.pairs);
    const higher = compared.filter((k) => data.results[k]!.on > data.results[k]!.off);
    const lower = compared.filter((k) => data.results[k]!.on < data.results[k]!.off);

    if (higher.length && lower.length) {
        return "With recall on, Pi got more tasks right in some groups but fewer in others.";
    }

    const different = [...higher, ...lower];

    if (!different.length) {
        return "The two settings had the same number of correct answers in each group tested.";
    }

    const setting = higher.length ? "on" : "off";

    if (different.length === 1) {
        const key = different[0]!;
        const kind = labels[key].toLowerCase();
        const caution = data.results[key]!.pairs === 1 ? " Only 1 such task was compared." : "";
        const rest = compared.length > 1 ? " The other scores were tied." : "";

        return `Pi did better at ${kind} with recall ${setting} in this test.${caution}${rest}`;
    }

    const groups = different.length === compared.length ? "each group tested" : "some groups";
    const rest = different.length < compared.length ? " The rest had equal counts." : "";

    return `Pi got more tasks right in ${groups} with recall ${setting}.${rest}`;
}

function coverage(data: ReaderReportInput): string {
    const outside = data.savedAnswers - data.matchedPairs * 2;
    const notes = [
        `The test saved ${numberOf(data.savedAnswers, "answer")}. For ${numberOf(data.matchedPairs, "question")}, we could score the whole task with recall both off and on.`,
    ];

    if (outside) {
        notes.push(`${numberOf(outside, "saved answer")} fell outside that comparison.`);
    }

    if (data.interruptedAnswers === null) {
        notes.push("The number of interrupted attempts is unknown.");
    } else if (data.interruptedAnswers > 0) {
        const n = data.interruptedAnswers;

        notes.push(
            `${numberOf(n, "attempt")} ${n === 1 ? "was" : "were"} interrupted, not scored as wrong.`,
        );
    }

    if (data.unknownAnswers === null) {
        notes.push("The number of other unknown outcomes is unavailable.");
    } else if (data.unknownAnswers > 0) {
        const n = data.unknownAnswers;

        notes.push(`${numberOf(n, "other outcome")} ${n === 1 ? "was" : "were"} unknown.`);
    }

    return notes.join(" ");
}

export function renderReaderReport(data: ReaderReportInput): string {
    checkInput(data);

    const exact = data.exactOldDetails;
    const headline = exact?.pairs
        ? `Pi gave both old details in ${exact.on} out of ${numberOf(exact.pairs, "answer")} with recall on, compared with ${exact.off} out of ${exact.pairs} with it off.`
        : taskVerdict(data);
    const example =
        data.example?.trim() ||
        "For example, an old-detail question might ask which error code a crash report showed and which file it named.";
    const rows = kinds.map((k) => {
        const c = data.results[k];
        const counts = !c?.pairs
            ? "No matched answers to compare."
            : c.on === c.off
              ? `${c.on} out of ${c.pairs} in each setting.`
              : `${c.off} out of ${c.pairs} with recall off; ${c.on} out of ${c.pairs} with it on.`;

        return `- **${labels[k]}:** ${counts}`;
    });
    const sections = [
        "# Does looking back help Pi in a long chat?",
        `**${headline}**`,
        "Recall lets Pi reopen earlier messages after a long chat has been shortened to a summary.",
        example,
        "## How many whole tasks did Pi get right?",
    ];

    if (exact?.pairs) {
        sections.push(`Giving both details was a separate check. ${taskVerdict(data)}`);
    } else if (exact) {
        sections.push(
            "No paired answers were available for a separate check of the exact details.",
        );
    }

    sections.push(rows.join("\n"), "## What this test covers", data.scope.trim());

    if (data.coverageNote?.trim()) {
        sections.push(data.coverageNote.trim());
    }

    sections.push(coverage(data), "These counts do not tell us how Pi will do in other chats.");

    return `${sections.join("\n\n")}\n`;
}

if (import.meta.main) {
    const { readFileSync } = await import("node:fs");

    process.stdout.write(renderReaderReport(JSON.parse(readFileSync(0, "utf8"))));
}
