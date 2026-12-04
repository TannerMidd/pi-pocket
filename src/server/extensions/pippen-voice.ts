/**
 * Pippen voice: speaks PiP's replies aloud with a small local voice model. Synthesis runs on this server (ONNX Runtime
 * with an 18.2M FP16 Kyutai Pocket TTS and Mimi decoder model, fine-tuned on synthetic Pippen speech — CC-BY-4.0
 * weights derived from Kyutai's ungated `kyutai/pocket-tts-without-voice-cloning` and `kyutai/mimi`, with synthetic
 * training data from VoxCPM2 and Qwen3-TTS, Apache-2.0; no real human voice was recorded or cloned). Set up links
 * Hush's or Pulse Nano's local ONNX runtime into its own folder when present (or installs `onnxruntime-node`) and downloads the model
 * (about 38 MB) from the TannerMidd/pippen-voice release, each file checked against a pinned manifest of SHA-256 sums.
 * Audio stays in memory, and after setup it uses no network.
 */
import {
    copyFileSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readlinkSync,
    renameSync,
    rmSync,
    symlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import { ONNX_RUNTIME_NODE_VERSION, onnxPlatformUnsupportedReason } from "../onnx-runtime.ts";
import {
    buildModelStatus,
    createJsonLineEngine,
    DEFAULT_IDLE_MS,
    downloadModelBundle,
    fetchKeepingHttps,
    hasOnnxRuntime,
    INSTALL_TIMEOUT_MS,
    installOnnxRuntime,
    type ModelManifest,
    readInstalledVersion,
    readModelManifest,
    swapIn,
} from "./local-models/local-model.ts";

export { fetchKeepingHttps, swapIn };

/** The release that hosts `manifest.json` and the files it lists: PI_POCKET_PIPPEN_VOICE_URL names a mirror. */
export const DEFAULT_MODELS_URL =
    "https://github.com/TannerMidd/pippen-voice/releases/download/v0.1.0";

/** The default release's manifest, pinned: its host is a transport, not a trust root. */
export const PINNED_MANIFEST = Object.freeze({
    version: "0.1.0",
    bytes: 1424,
    sha256: "5551153dc07bbfc7fea82841c43b3e76493fa1f11a7f0b3400c7749068b14f3d",
});

/** The model files the engine loads: the manifest must list each with its byte size and SHA-256. */
export const MODEL_FILES = [
    "text_conditioner_fp16.onnx",
    "lm_main_fp16.onnx",
    "lm_flow_fp16.onnx",
    "mimi_decoder_fp16.onnx",
    "bos_before_voice.f32",
    "pippen_prompt_5s.f32",
    "vocab.json",
    "token_scores.json",
    "bundle.json",
] as const;

/** About what the files weigh, for the sheet before the manifest is read. */
const MODEL_MB = 38;
const MAX_FILE_BYTES = 256 * 1024 ** 2;

/** Maximum accepted character length for a synthesis request. */
export const MAX_TEXT_CHARS = 2000;
const DEFAULT_SAMPLE_RATE = 24_000;
/** Maximum queued synthesis requests from other users while one synthesis runs. */
const MAX_QUEUED = 4;

function configuredIdleMs(): number {
    const raw = process.env.PIPPEN_VOICE_IDLE_MS;

    if (raw !== undefined) {
        const parsed = Number.parseInt(raw, 10);

        if (Number.isInteger(parsed) && parsed >= 100) {
            return parsed;
        }
    }

    return DEFAULT_IDLE_MS;
}

export type Manifest = ModelManifest;

/** Read and check `manifest.json`: against the pin for the default release, and its entries' shape always. */
export async function readManifest(
    base: string,
    signal: AbortSignal,
    options: {
        fetchImpl?: typeof fetch;
        pin?: { version: string; bytes: number; sha256: string };
        defaultUrl?: string;
    } = {},
): Promise<Manifest> {
    return readModelManifest(base, signal, {
        feature: "Pippen voice",
        files: MODEL_FILES,
        maxFileBytes: MAX_FILE_BYTES,
        pin: options.pin ?? PINNED_MANIFEST,
        defaultUrl: options.defaultUrl ?? DEFAULT_MODELS_URL,
        fetchImpl: options.fetchImpl,
    });
}

/**
 * Make `to` a copy of the folder tree `from` that does not depend on it: each file is hard-linked, or copied when a link
 * cannot be made (another device), so removing `from` later leaves `to` whole.
 */
export function linkTree(from: string, to: string): void {
    mkdirSync(to, { recursive: true });

    for (const item of readdirSync(from, { withFileTypes: true })) {
        const source = join(from, item.name);
        const target = join(to, item.name);

        if (item.isDirectory()) {
            linkTree(source, target);
        } else if (item.isSymbolicLink()) {
            symlinkSync(readlinkSync(source), target);
        } else if (item.isFile()) {
            try {
                linkSync(source, target);
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;

                if (code !== "EXDEV" && code !== "EPERM" && code !== "EMLINK") {
                    throw error;
                }

                copyFileSync(source, target);
            }
        }
    }
}

// ─── Speech text normalization ───────────────────────────────────────────────

const ONES = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES = ["", "thousand", "million", "billion", "trillion"];

const ORDINAL_ONES: Record<string, string> = {
    one: "first",
    two: "second",
    three: "third",
    five: "fifth",
    eight: "eighth",
    nine: "ninth",
    twelve: "twelfth",
};

const MONTHS = [
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

function yearToWords(year: number): string {
    const century = Math.floor(year / 100);
    const rem = year % 100;

    if (year >= 2000 && year <= 2009) {
        return rem === 0 ? "two thousand" : `two thousand ${ONES[rem]}`;
    }

    const hi = underThousandToWords(century);

    if (rem === 0) {
        return `${hi} hundred`;
    }

    if (rem < 10) {
        return `${hi} oh ${ONES[rem]}`;
    }

    return `${hi} ${underThousandToWords(rem)}`;
}

function decadeTailToWords(tensDigit: number): string {
    if (tensDigit === 0) {
        return "hundreds";
    }

    if (tensDigit === 1) {
        return "tens";
    }

    return `${TENS[tensDigit]!.slice(0, -1)}ies`;
}

function decadeToWords(century: number, tensDigit: number): string {
    if (century === 20 && tensDigit === 0) {
        return "two thousands";
    }

    return `${underThousandToWords(century)} ${decadeTailToWords(tensDigit)}`;
}

function timeToWords(hour: number, minute: number, rawMeridiem?: string): string {
    const hourWords = integerToWords(String(hour));
    const meridiem =
        rawMeridiem === undefined ? "" : rawMeridiem.toLowerCase().startsWith("a") ? " AM" : " PM";

    if (minute === 0) {
        if (meridiem !== "") {
            return `${hourWords}${meridiem}`;
        }

        return hour >= 1 && hour <= 12 ? `${hourWords} o'clock` : `${hourWords} hundred`;
    }

    if (minute < 10) {
        return `${hourWords} oh ${ONES[minute]}${meridiem}`;
    }

    return `${hourWords} ${integerToWords(String(minute))}${meridiem}`;
}

function isPlainYear(raw: string): boolean {
    if (!/^(?:19|20)\d\d$/.test(raw)) {
        return false;
    }

    const value = Number(raw);

    return value >= 1900 && value <= 2099;
}

function underThousandToWords(n: number): string {
    const parts: string[] = [];
    const hundreds = Math.floor(n / 100);
    const rem = n % 100;

    if (hundreds > 0) {
        parts.push(`${ONES[hundreds]} hundred`);
    }

    if (rem > 0) {
        if (rem < 20) {
            parts.push(ONES[rem]!);
        } else {
            const ten = Math.floor(rem / 10);
            const one = rem % 10;

            parts.push(one > 0 ? `${TENS[ten]}-${ONES[one]}` : TENS[ten]!);
        }
    }

    return parts.join(" ");
}

function integerToWords(raw: string): string {
    const cleaned = raw.replace(/,/g, "");

    if (!/^\d+$/.test(cleaned)) {
        return raw;
    }

    // Leading-zero codes (like 007) read digit by digit.
    if (cleaned.length > 1 && cleaned.startsWith("0")) {
        return [...cleaned].map((d) => ONES[Number(d)]).join(" ");
    }

    const value = Number(cleaned);

    if (!Number.isSafeInteger(value) || value > 999_999_999_999_999) {
        return [...cleaned].map((d) => ONES[Number(d)]).join(" ");
    }

    if (value === 0) {
        return "zero";
    }

    const groups: string[] = [];
    let rem = value;
    let scale = 0;

    while (rem > 0) {
        const chunk = rem % 1000;

        if (chunk > 0) {
            const words = underThousandToWords(chunk);

            groups.unshift(SCALES[scale] ? `${words} ${SCALES[scale]}` : words);
        }

        rem = Math.floor(rem / 1000);
        scale++;
    }

    return groups.join(" ");
}

function numberToWords(raw: string): string {
    const negative = raw.startsWith("-");
    const unsigned = negative ? raw.slice(1) : raw;
    const dot = unsigned.indexOf(".");

    let spoken: string;

    if (dot === -1) {
        spoken = integerToWords(unsigned);
    } else {
        const intPart = unsigned.slice(0, dot);
        const fracPart = unsigned.slice(dot + 1);
        const intWords = intPart === "" ? "zero" : integerToWords(intPart);
        const fracWords = [...fracPart].map((d) => ONES[Number(d)] ?? d).join(" ");

        spoken = `${intWords} point ${fracWords}`;
    }

    return negative ? `minus ${spoken}` : spoken;
}

function ordinalToWords(raw: string): string {
    const words = integerToWords(raw);
    const parts = words.split(/([ -])/);
    const last = parts.at(-1) ?? "";
    let replacement: string;

    if (ORDINAL_ONES[last] !== undefined) {
        replacement = ORDINAL_ONES[last];
    } else if (last.endsWith("y")) {
        replacement = `${last.slice(0, -1)}ieth`;
    } else {
        replacement = `${last}th`;
    }

    parts[parts.length - 1] = replacement;

    return parts.join("");
}

const UNITS: Readonly<Record<string, [string, string]>> = {
    kb: ["kilobyte", "kilobytes"],
    kib: ["kilobyte", "kilobytes"],
    mb: ["megabyte", "megabytes"],
    mib: ["megabyte", "megabytes"],
    gb: ["gigabyte", "gigabytes"],
    gib: ["gigabyte", "gigabytes"],
    tb: ["terabyte", "terabytes"],
    tib: ["terabyte", "terabytes"],
    ms: ["millisecond", "milliseconds"],
    sec: ["second", "seconds"],
    secs: ["second", "seconds"],
    s: ["second", "seconds"],
    min: ["minute", "minutes"],
    mins: ["minute", "minutes"],
    hr: ["hour", "hours"],
    hrs: ["hour", "hours"],
    hz: ["hertz", "hertz"],
    khz: ["kilohertz", "kilohertz"],
    mhz: ["megahertz", "megahertz"],
    ghz: ["gigahertz", "gigahertz"],
    mm: ["millimeter", "millimeters"],
    cm: ["centimeter", "centimeters"],
    km: ["kilometer", "kilometers"],
    mg: ["milligram", "milligrams"],
    kg: ["kilogram", "kilograms"],
};

const CODE_EXTENSIONS = new Set([
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "json",
    "md",
    "css",
    "html",
    "py",
    "sh",
    "rs",
    "go",
    "yml",
    "yaml",
    "toml",
    "sql",
    "onnx",
    "wav",
    "txt",
]);

function unitLabel(amount: string, unit: string): string {
    const entry = UNITS[unit.toLowerCase()];

    if (entry === undefined) {
        return unit;
    }

    const value = Number(amount.replace(/,/g, ""));

    return value === 1 ? entry[0] : entry[1];
}

function capText(text: string, maxChars: number): string {
    if (text.length <= maxChars) {
        return text;
    }

    const slice = text.slice(0, maxChars);
    const cut = slice.lastIndexOf(" ");

    return (cut > maxChars * 0.7 ? slice.slice(0, cut) : slice).trimEnd();
}

/**
 * Sanitize, cap, and normalize text on the server before synthesis: strips control characters and stray code fences,
 * caps length at `maxChars` (2,000), and expands common numbers, units, versions, URLs, file paths, and code tokens
 * into natural spoken English.
 */
export function normalizeSpeechText(input: string, maxChars = MAX_TEXT_CHARS): string {
    // Strip ASCII control characters (except whitespace) and stray fenced code blocks if called directly.
    let text = String(input ?? "")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
        .replace(/```[\s\S]*?```/g, "a code block")
        .replace(/`([^`\n]+)`/g, "$1")
        .replace(/\r\n?/g, "\n")
        .replace(/[’‘]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/\s+/g, " ")
        .trim();

    if (text === "") {
        return "";
    }

    text = capText(text, maxChars);

    // URLs: speak host cleanly rather than reading raw protocol punctuation.
    text = text.replace(/\bhttps?:\/\/([^\s/]+)[^\s]*/gi, (_match, host: string) =>
        host.replace(/^www\./i, "").replace(/\./g, " dot "),
    );

    // Version numbers like v0.1.0 or 1.31.1.
    text = text.replace(/\b(v)?(\d+\.\d+(?:\.\d+)+)\b/gi, (_match, v: string | undefined, ver) => {
        const parts = String(ver)
            .split(".")
            .map((part) => integerToWords(part))
            .join(" point ");

        return v ? `version ${parts}` : parts;
    });

    // File paths containing slashes (e.g. src/server/extensions/hush.ts).
    text = text.replace(/\b[\w.-]+(?:\/[\w.-]+)+\b/g, (path) =>
        path
            .split("/")
            .map((segment) => {
                const dot = segment.lastIndexOf(".");

                if (dot > 0 && CODE_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase())) {
                    return `${segment.slice(0, dot)} dot ${segment.slice(dot + 1)}`;
                }

                return segment;
            })
            .join(" "),
    );

    // Standalone filenames with known extensions (e.g. manifest.json, index.js).
    text = text.replace(/\b([A-Za-z][\w-]*)\.([A-Za-z]{2,4})\b/g, (match, stem: string, ext) =>
        CODE_EXTENSIONS.has(String(ext).toLowerCase()) ? `${stem} dot ${ext}` : match,
    );

    // ISO dates (e.g. 2026-05-01 -> "May first, twenty twenty-six") before numeric ranges.
    text = text.replace(
        /\b(1\d{3}|20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b(?![\d-])/g,
        (_match, year: string, month: string, day: string) =>
            `${MONTHS[Number(month)]} ${ordinalToWords(String(Number(day)))}, ${yearToWords(Number(year))}`,
    );

    // Decades: 1990s -> "nineteen nineties", 2000s -> "two thousands", '90s / "the 80s" -> "nineties" / "the eighties".
    text = text.replace(/\b(1[89]|20)([0-9])0s\b/g, (_match, century: string, tens: string) =>
        decadeToWords(Number(century), Number(tens)),
    );
    text = text.replace(
        /(^|[\s(])'([2-9])0s\b/g,
        (_match, lead: string, tens: string) => `${lead}${decadeTailToWords(Number(tens))}`,
    );
    text = text.replace(
        /\b(the\s+)([2-9])0s\b/gi,
        (_match, lead: string, tens: string) => `${lead}${decadeTailToWords(Number(tens))}`,
    );

    // Clock times: 10:30 -> "ten thirty", 9:05 AM -> "nine oh five AM", 10:00 -> "ten o'clock".
    text = text.replace(
        /(^|[\s(])([01]?\d|2[0-3]):([0-5]\d)(?!:\d|\d)(?:\s*(a\.m\.|p\.m\.|am|pm)(?=$|[\s.,!?;:)\]]))?/gi,
        (_match, lead: string, hh: string, mm: string, meridiem: string | undefined) =>
            `${lead}${timeToWords(Number(hh), Number(mm), meridiem)}`,
    );

    // Issue / PR numbers: #463 -> "number four hundred sixty-three".
    text = text.replace(
        /(^|[\s(])#(\d{1,3}(?:,\d{3})*|\d+)\b/g,
        (_match, lead: string, num: string) => `${lead}number ${integerToWords(num)}`,
    );

    // Code-ish operators (including single `=` -> "equals", after URLs and multi-char operators).
    text = text
        .replace(/\s*(?:=>|->)\s*/g, " to ")
        .replace(/\s*!==?\s*/g, " not equal to ")
        .replace(/\s*>=\s*/g, " greater than or equal to ")
        .replace(/\s*<=\s*/g, " less than or equal to ")
        .replace(/\s*===?\s*/g, " equals ")
        .replace(/\s*=\s*/g, " equals ")
        .replace(/(\w)\s*&\s*(\w)/g, "$1 and $2");

    // Currency ranges: $10-$20 or $10–$20.
    text = text.replace(
        /(^|[\s(])\$(\d{1,3}(?:,\d{3})*|\d+)(?:-|(?:\s*–\s*))\$(\d{1,3}(?:,\d{3})*|\d+)\b/g,
        (_match, lead: string, a: string, b: string) =>
            `${lead}${integerToWords(a)} to ${integerToWords(b)} dollars`,
    );

    // Numeric ranges: 10-20, 10–20 ms, 10-20%, 1990-1995 (before converting stray en/em dashes into pauses).
    text = text.replace(
        /(^|[\s(])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?:-|(?:\s*–\s*))(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?=$|[\s.,!?;:)\/%]|(?:\s*(?:KiB|MiB|GiB|TiB|kHz|MHz|GHz|KB|MB|GB|TB|Hz|ms|secs?|mins?|hrs?|km|cm|mm|kg|mg)\b)|(?:\s+s\b))/g,
        (_match, lead: string, a: string, b: string) => {
            if (isPlainYear(a) && isPlainYear(b)) {
                return `${lead}${yearToWords(Number(a))} to ${yearToWords(Number(b))}`;
            }

            return `${lead}${numberToWords(a)} to ${b}`;
        },
    );

    // Remaining en-dashes and em-dashes become clean spoken pauses.
    text = text.replace(/\s*[–—]\s*/g, ", ");

    // Currency: $12.50 or $42.
    text = text.replace(
        /(-?)\$(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?\b/g,
        (_match, sign: string, dollars: string, cents: string | undefined) => {
            const prefix = sign ? "minus " : "";
            const dollarVal = Number(dollars.replace(/,/g, ""));
            const dollarText = `${integerToWords(dollars)} ${dollarVal === 1 ? "dollar" : "dollars"}`;

            if (cents === undefined || cents === "00") {
                return `${prefix}${dollarText}`;
            }

            const centVal = Number(cents);
            const centText = `${integerToWords(String(centVal))} ${centVal === 1 ? "cent" : "cents"}`;

            return `${prefix}${dollarText} and ${centText}`;
        },
    );

    // Temperatures: 20°C, 72°F, 90°.
    text = text.replace(
        /(^|[\s(])(-?\d+(?:\.\d+)?)\s*°\s*([CF])?\b/g,
        (_match, lead: string, num: string, scale: string | undefined) => {
            const label =
                scale === "C"
                    ? "degrees Celsius"
                    : scale === "F"
                      ? "degrees Fahrenheit"
                      : "degrees";

            return `${lead}${numberToWords(num)} ${label}`;
        },
    );

    // Percentages: 42%, 97.8%.
    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)%/g,
        (_match, lead: string, num: string) => `${lead}${numberToWords(num)} percent`,
    );

    // Multipliers like 7.9x or 8.2×.
    text = text.replace(
        /(^|[\s(])(\d+(?:\.\d+)?)[x×]\b/g,
        (_match, lead: string, num: string) => `${lead}${numberToWords(num)} times`,
    );

    // Numeric measurements with explicit multi-letter units (36.32 MiB, 80 MB, 35 ms, 24 kHz) — before camelCase.
    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)\s*(KiB|MiB|GiB|TiB|kHz|MHz|GHz|KB|MB|GB|TB|Hz|ms|secs?|mins?|hrs?|km|cm|mm|kg|mg)\b/g,
        (_match, lead: string, num: string, unit: string) =>
            `${lead}${numberToWords(num)} ${unitLabel(num, unit)}`,
    );

    // Seconds (`s`): only when separated by a space (e.g. "2.4 s", "30 s") or attached to a decimal (e.g. "0.5s").
    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)\s+s\b/g,
        (_match, lead: string, num: string) =>
            `${lead}${numberToWords(num)} ${unitLabel(num, "s")}`,
    );
    text = text.replace(
        /(^|[\s(])(-?\d+\.\d+)s\b/g,
        (_match, lead: string, num: string) =>
            `${lead}${numberToWords(num)} ${unitLabel(num, "s")}`,
    );

    // Ordinals: 1st, 2nd, 3rd, 4th, 21st.
    text = text.replace(/\b(\d{1,3}(?:,\d{3})*|\d+)(?:st|nd|rd|th)\b/gi, (_match, num: string) =>
        ordinalToWords(num),
    );

    // snake_case and camelCase identifiers into spoken words (without splitting ALLCAPS acronyms).
    text = text.replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g, (id) =>
        id.replace(/_+/g, " "),
    );
    text = text.replace(/\b[A-Za-z][A-Za-z0-9]*\b/g, (word) => {
        if (!/[a-z][A-Z]/.test(word)) {
            return word;
        }

        return word
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .replace(/([a-z])([A-Z])/g, "$1 $2")
            .toLowerCase();
    });

    // Standalone 4-digit years (1900–2099, unformatted, not followed by count/measurement nouns).
    text = text.replace(
        /(^|[\s(])(19\d\d|20\d\d)(?=$|[\s.,!?;:)\]])(?!\s+(?:bytes|samples|pixels|px|tokens|lines|files|chars|characters|items|tests|rows|entries|commits|warnings|errors|requests)\b)/gi,
        (_match, lead: string, year: string) => `${lead}${yearToWords(Number(year))}`,
    );

    // Remaining plain integers and decimals.
    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)(?=$|[\s.,!?;:)\]])/g,
        (_match, lead: string, num: string) => `${lead}${numberToWords(num)}`,
    );

    // Clean up stray punctuation and spacing.
    text = text
        .replace(/\s+([.,!?;:])/g, "$1")
        .replace(/\s+/g, " ")
        .trim();

    return capText(text, maxChars * 2);
}

// ─── Extension ───────────────────────────────────────────────────────────────

interface SynthJob {
    id: number;
    userId: string;
    text: string;
    onChunk: (bytes: Uint8Array) => void;
    onDone: () => void;
    onError: (error: Error) => void;
    cancelled: boolean;
    started: boolean;
    finished: boolean;
}

export default function createPippenVoice(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined || typeof host.dataDir !== "string") {
        return;
    }

    const home = join(host.dataDir, "models", "pippen-voice");
    const ownRuntime = join(home, "runtime");
    const hushRuntime = join(host.dataDir, "models", "hush", "runtime");
    const pulseRuntime = join(host.dataDir, "models", "pulse-nano-runtime");
    const model = join(home, PINNED_MANIFEST.version);
    const base = (process.env.PI_POCKET_PIPPEN_VOICE_URL?.trim() || DEFAULT_MODELS_URL).replace(
        /\/+$/,
        "",
    );
    const unsupported = onnxPlatformUnsupportedReason("Pippen voice");
    const stop = new AbortController();
    let failure: string | undefined;
    let installing: Promise<void> | undefined;
    let step = "";

    // Hush and Pulse Nano delete their runtime when they are removed, so Pippen voice never loads from theirs: it
    // links a shared runtime into its own folder, and always loads from there.
    const activeRuntime = (): string | undefined =>
        hasOnnxRuntime(ownRuntime) ? ownRuntime : undefined;
    const sharedRuntime = (): string | undefined =>
        hasOnnxRuntime(hushRuntime)
            ? hushRuntime
            : hasOnnxRuntime(pulseRuntime)
              ? pulseRuntime
              : undefined;
    const modelInstalled = () => MODEL_FILES.every((name) => existsSync(join(model, name)));
    const installed = () => activeRuntime() !== undefined && modelInstalled();

    /** Link a shared runtime into Pippen voice's own folder when its own is missing. Says whether one is there now. */
    const adoptSharedRuntime = (): boolean => {
        if (hasOnnxRuntime(ownRuntime)) {
            return true;
        }

        const shared = sharedRuntime();

        if (shared === undefined) {
            return false;
        }

        mkdirSync(home, { recursive: true, mode: 0o700 });

        if (
            lstatSync(home).isSymbolicLink() ||
            lstatSync(ownRuntime, { throwIfNoEntry: false })?.isSymbolicLink()
        ) {
            throw new Error("the Pippen voice runtime folder is a symbolic link");
        }

        const staging = `${ownRuntime}.staging-${process.pid}-${Date.now()}`;

        try {
            linkTree(shared, staging);

            if (!hasOnnxRuntime(staging)) {
                throw new Error("onnxruntime-node could not be resolved after linking");
            }

            rmSync(ownRuntime, { recursive: true, force: true });
            renameSync(staging, ownRuntime);
        } finally {
            rmSync(staging, { recursive: true, force: true });
        }

        return hasOnnxRuntime(ownRuntime);
    };

    // An install that loaded from a shared runtime heals here: with no runtime at all, the status asks to set up again.
    if (modelInstalled()) {
        try {
            adoptSharedRuntime();
        } catch (error) {
            failure = `could not link the shared ONNX runtime: ${error instanceof Error ? error.message : String(error)}`;
        }
    }

    const isUpdateAvailable = (): boolean =>
        modelInstalled() && readInstalledVersion(model) !== PINNED_MANIFEST.version;

    const status = () =>
        buildModelStatus({
            unsupportedReason: unsupported,
            installing: installing !== undefined,
            step,
            ready: installed(),
            version: readInstalledVersion(model),
            latestVersion: PINNED_MANIFEST.version,
            failure,
            model: "pocket-tts-18m-fp16",
            sizeMb: MODEL_MB,
            modelLabel: "Pippen voice model",
            readySentence: "Spoken replies run on this server.",
            hasReusableRuntime: activeRuntime() !== undefined || sharedRuntime() !== undefined,
        });

    const changed = () => web.send("status", status());

    function setup(): Promise<void> {
        installing ??= (async () => {
            failure = undefined;
            mkdirSync(home, { recursive: true, mode: 0o700 });

            if (lstatSync(home).isSymbolicLink()) {
                throw new Error("the models folder is a symbolic link");
            }

            const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);

            if (!adoptSharedRuntime()) {
                step = `Installing onnxruntime-node ${ONNX_RUNTIME_NODE_VERSION}…`;
                changed();
                await installOnnxRuntime({
                    target: ownRuntime,
                    feature: "Pippen voice",
                    packageName: "pocket-pippen-voice-runtime",
                    signal,
                });
            }

            if (!modelInstalled() || isUpdateAvailable()) {
                step = "Reading the model's manifest…";
                changed();

                const manifest = await readManifest(base, signal);

                await downloadModelBundle({
                    base,
                    files: MODEL_FILES,
                    manifest,
                    target: model,
                    signal,
                    onProgress: (nextStep) => {
                        step = nextStep;
                        changed();
                    },
                });
                engine.quit();
            }
        })()
            .catch((error: unknown) => {
                failure = error instanceof Error ? error.message : String(error);
            })
            .finally(() => {
                installing = undefined;
                changed();
            });

        return installing;
    }

    let nextId = 0;
    let activeJob: SynthJob | undefined;
    const queue: SynthJob[] = [];
    let idle: ReturnType<typeof setTimeout> | undefined;

    function finishJob(job: SynthJob, finish: () => void): void {
        if (job.finished) {
            return;
        }

        job.finished = true;

        try {
            finish();
        } catch {
            // Stream already closed or cancelled.
        }
    }

    function rest(): void {
        clearTimeout(idle);
        idle =
            activeJob === undefined && queue.length === 0 && engine.isRunning()
                ? setTimeout(() => engine.quit(), configuredIdleMs())
                : undefined;
    }

    const engine = createJsonLineEngine<{ sampleRate: number }>({
        engineLabel: "The voice engine",
        offMessage: "Pippen voice is off.",
        missingRuntimeMessage: "Pippen voice's ONNX runtime is not installed.",
        stopSignal: stop.signal,
        scriptPath: join(import.meta.dirname, "pippen-voice", "engine.cjs"),
        runtimeDir: activeRuntime,
        args: [model],
        onReady: (message) => ({
            sampleRate:
                typeof message.sampleRate === "number" && message.sampleRate > 0
                    ? message.sampleRate
                    : DEFAULT_SAMPLE_RATE,
        }),
        onMessage: (raw) => {
            const message = raw as {
                id?: number;
                chunk?: string;
                done?: boolean;
                cancelled?: boolean;
                error?: string;
            };

            if (
                message.id === undefined ||
                activeJob === undefined ||
                activeJob.id !== message.id
            ) {
                return;
            }

            const job = activeJob;

            if (typeof message.chunk === "string") {
                if (!job.cancelled && !job.finished) {
                    job.onChunk(Buffer.from(message.chunk, "base64"));
                }
            } else if (message.done || message.cancelled) {
                activeJob = undefined;
                finishJob(job, job.onDone);
                pumpQueue();
            } else if (message.error !== undefined) {
                activeJob = undefined;
                finishJob(job, () =>
                    job.cancelled ? job.onDone() : job.onError(new Error(message.error)),
                );
                pumpQueue();
            }
        },
        onQuit: () => {
            clearTimeout(idle);
            idle = undefined;

            const stopped = new Error("The voice engine stopped.");

            if (activeJob !== undefined) {
                const job = activeJob;

                activeJob = undefined;
                finishJob(job, () => (job.cancelled ? job.onDone() : job.onError(stopped)));
            }

            while (queue.length > 0) {
                const job = queue.shift()!;

                finishJob(job, () => (job.cancelled ? job.onDone() : job.onError(stopped)));
            }
        },
    });

    function pumpQueue(): void {
        if (activeJob !== undefined || !engine.isRunning() || stop.signal.aborted) {
            return;
        }

        while (queue.length > 0) {
            const next = queue.shift()!;

            if (next.cancelled || next.finished) {
                finishJob(next, next.onDone);
                continue;
            }

            clearTimeout(idle);
            idle = undefined;
            activeJob = next;
            next.started = true;

            if (!engine.send({ id: next.id, op: "speak", text: next.text })) {
                activeJob = undefined;
                finishJob(next, () =>
                    next.cancelled
                        ? next.onDone()
                        : next.onError(new Error("The voice engine stopped.")),
                );
            }

            return;
        }

        rest();
    }

    function cancelJob(job: SynthJob): void {
        if (job.cancelled) {
            return;
        }

        job.cancelled = true;

        if (job.started) {
            // Close the caller's stream immediately while the child stops at its next ONNX step.
            finishJob(job, job.onDone);
            engine.send({ op: "cancel", id: job.id });
        } else {
            const index = queue.indexOf(job);

            if (index >= 0) {
                queue.splice(index, 1);
            }

            finishJob(job, job.onDone);
            rest();
        }
    }

    function cancelQueuedForUser(userId: string): void {
        for (let index = queue.length - 1; index >= 0; index--) {
            if (queue[index]!.userId === userId) {
                cancelJob(queue[index]!);
            }
        }
    }

    function cancelForUser(userId: string): void {
        if (activeJob !== undefined && activeJob.userId === userId) {
            cancelJob(activeJob);
        }

        cancelQueuedForUser(userId);
    }

    web.onDispose(() => {
        stop.abort();
        engine.quit();
    });

    // People who can steer can hear spoken replies; only the owner runs Setup/Remove.
    web.client("pippen-voice", { access: "steer" });

    web.route("GET", "status", () => status(), { access: "steer" });

    web.route("POST", "setup", () => {
        if (status().state === "unavailable") {
            throw web.error(400, status().detail);
        }

        void setup();

        return status();
    });

    web.route("DELETE", "setup", () => {
        if (installing !== undefined) {
            throw web.error(409, "Setup is under way.");
        }

        engine.quit();
        rmSync(home, { recursive: true, force: true });
        failure = undefined;
        changed();

        return status();
    });

    web.route(
        "POST",
        "prepare",
        async () => {
            if (!installed()) {
                throw web.error(
                    409,
                    "Pippen voice is not set up. The owner sets it up in Menu → Pocket Models.",
                );
            }

            try {
                const { sampleRate } = await engine.start();

                rest();

                return { ready: true, sampleRate };
            } catch (error) {
                throw web.error(
                    503,
                    `The voice engine failed: ${error instanceof Error ? error.message : error}`,
                );
            }
        },
        { access: "steer" },
    );

    web.route(
        "POST",
        "speak",
        async ({ body, user, signal }) => {
            if (!installed()) {
                throw web.error(
                    409,
                    "Pippen voice is not set up. The owner sets it up in Menu → Pocket Models.",
                );
            }

            if (typeof body.text !== "string") {
                throw web.error(400, "text must be a string.");
            }

            const text = normalizeSpeechText(body.text, MAX_TEXT_CHARS);

            if (text === "") {
                return new Response(null, {
                    status: 200,
                    headers: {
                        "content-type": "application/octet-stream",
                        "x-sample-rate": String(DEFAULT_SAMPLE_RATE),
                        "x-channels": "1",
                        "x-sample-format": "pcm-s16le",
                    },
                });
            }

            let sampleRate = DEFAULT_SAMPLE_RATE;

            try {
                sampleRate = (await engine.start()).sampleRate;
            } catch (error) {
                throw web.error(
                    503,
                    `The voice engine failed: ${error instanceof Error ? error.message : error}`,
                );
            }

            if (signal.aborted) {
                return new Response(null, { status: 200 });
            }

            // A new synthesis from the same person aborts their previous one unless queued behind an in-flight part.
            if (body.queue === true) {
                cancelQueuedForUser(user.id);
            } else {
                cancelForUser(user.id);
            }

            if (queue.length >= MAX_QUEUED) {
                throw web.error(503, "Pippen voice is busy. Try again in a moment.");
            }

            const id = ++nextId;
            let job: SynthJob | undefined;

            const onAbort = () => {
                if (job !== undefined) {
                    cancelJob(job);
                }
            };

            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    job = {
                        id,
                        userId: user.id,
                        text,
                        onChunk: (bytes) => {
                            try {
                                controller.enqueue(bytes);
                            } catch {
                                if (job !== undefined) {
                                    cancelJob(job);
                                }
                            }
                        },
                        onDone: () => {
                            signal.removeEventListener("abort", onAbort);

                            try {
                                controller.close();
                            } catch {
                                // Already closed.
                            }
                        },
                        onError: (error) => {
                            signal.removeEventListener("abort", onAbort);

                            try {
                                controller.error(error);
                            } catch {
                                // Already closed or errored.
                            }
                        },
                        cancelled: false,
                        started: false,
                        finished: false,
                    };
                    signal.addEventListener("abort", onAbort, { once: true });

                    if (signal.aborted) {
                        cancelJob(job);

                        return;
                    }

                    queue.push(job);
                    pumpQueue();
                },
                cancel() {
                    signal.removeEventListener("abort", onAbort);

                    if (job !== undefined) {
                        cancelJob(job);
                    }
                },
            });

            return new Response(stream, {
                status: 200,
                headers: {
                    "content-type": "application/octet-stream",
                    "x-sample-rate": String(sampleRate),
                    "x-channels": "1",
                    "x-sample-format": "pcm-s16le",
                },
            });
        },
        { access: "steer" },
    );
}
