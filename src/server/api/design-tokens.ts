import { defang } from "./fence.ts";
import type { SystemProblem, TokenType } from "./design.ts";

export const EXT = "com.pi-pocket";

export const TOKEN_TYPES: readonly TokenType[] = Object.freeze([
    "color",
    "dimension",
    "fontFamily",
    "fontWeight",
    "duration",
    "cubicBezier",
    "number",
    "shadow",
    "typography",
    "border",
    "transition",
    "gradient",
    "strokeStyle",
]);

export const MODE_NAME = Object.freeze(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export type Obj = Record<string, unknown>;

export const isObject = (value: unknown): value is Obj =>
    typeof value === "object" && value !== null && !Array.isArray(value);
export const clip = (text: string, max = 60) =>
    text.length > max ? `${text.slice(0, max - 1)}…` : text;

export const plain = (text: string) =>
    text
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
        .replace(/\s+/g, " ")
        .trim();

export const extensionOf = (node: Obj): Obj => {
    const extensions = node.$extensions;

    return isObject(extensions) && isObject(extensions[EXT]) ? extensions[EXT] : {};
};

export const SYSTEM_EXISTS =
    "A design system already exists in .pi/design/. Change it with set, component, or guidelines, or with resync when the code changed; or pass replace: true to start over (the old tokens are overwritten).";

export function problemLine(problem: SystemProblem): string {
    const where = [problem.file, problem.token].filter((part) => part !== undefined).join(" › ");

    // The message can quote project text: no closing tag survives in it.
    return defang(
        `${problem.level}: ${where === "" ? "" : `${where}: `}${problem.message}${problem.fix === undefined ? "" : ` Fix: ${problem.fix}`}`,
    );
}

export function defaultModeName(tokens: unknown): string {
    const mode = isObject(tokens) ? extensionOf(tokens).mode : undefined;

    return typeof mode === "string" && MODE_NAME.test(mode) ? mode : "light";
}

export const SLUG = MODE_NAME;
