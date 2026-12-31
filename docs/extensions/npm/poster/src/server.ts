import { eastAsianWidth } from "get-east-asian-width";

// A display estimate, not a measurement of the browser's font.
export function columns(title: string) {
    return Array.from(title).reduce((n, letter) => n + eastAsianWidth(letter.codePointAt(0)!), 0);
}
