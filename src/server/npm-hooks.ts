/**
 * Hooks of npm package review (`npm-package.ts`, `npm-code.ts`, `npm-extensions.ts`) for the depth tracks
 * (`depth-contracts.md`): Track 2's store review, Track 3's agent facet lint, Track 4's build bridge. A track registers its
 * hook here and never edits those files. With no hook registered (every depth flag off), each runner does nothing, and
 * review behaves as in 1.0.0-beta.3.
 *
 * The review functions are pure and shared (the gallery and author packs call them too), so this registry is the
 * process's: the app's depth factories register at start and take their hooks out when it closes. Frozen after Day 0.
 */
import type { Program } from "acorn";
import type { JsonValue } from "@earendil-works/chord/json";
import type { WebPart } from "./extension-web.ts";

/** One parsed code file that `checkNpmCode` reviews (an npm package or a gallery bundle). */
export interface NpmCodeFile {
    readonly module: string;
    /** The path inside the package. */
    readonly path: string;
    readonly text: string;
    readonly program: Program;
    /** The prebuilt server bundle `<module>.mjs`. */
    readonly helper: boolean;
    /** Browser code (`.js`, `.mjs`, but not the server bundle). */
    readonly browser: boolean;
}

/** What a hook says of a whole package: lines for the owner's preview, and facts for `checkPart`. */
export interface NpmReview {
    readonly lines: readonly string[];
    readonly facts?: JsonValue;
}

export interface NpmHook {
    /** `piPocket.<key>` fields this hook reads: accepted, not refused as unknown (`checkNpmArchive`). */
    readonly manifestKeys?: readonly string[];
    /**
     * A library dependency that Pi Pocket does not supply: the preview line when this hook supplies it (a machine
     * build), or undefined to keep the refusal (`libraries` in `npm-package.ts`).
     */
    library?(input: {
        readonly name: string;
        readonly library: string;
        readonly constraint: string;
        readonly field: string;
        readonly manifest: Readonly<Record<string, unknown>>;
    }): string | undefined;
    /** Each parsed code file (`checkNpmCode`). Throw an `HttpError` (400) to refuse the package. */
    reviewCode?(file: NpmCodeFile): void;
    /** The whole package after the core checks (`checkNpmArchive`). Throw an `HttpError` (400) to refuse it. */
    review?(input: {
        readonly module: string;
        readonly manifest: Readonly<Record<string, unknown>>;
        readonly files: ReadonlyMap<string, Buffer>;
    }): NpmReview | undefined;
    /** The release's setup ran (`checkService` in `npm-extensions.ts`): refuse what its review did not cover. */
    checkPart?(input: {
        readonly file: string;
        readonly part: WebPart;
        readonly facts: JsonValue | undefined;
    }): void;
}

/** What the hooks said of one package, by hook name (`checkNpmArchive` returns it as `depth`). */
export type NpmReviews = Readonly<Record<string, NpmReview>>;

class NpmHooks {
    readonly #hooks = new Map<string, NpmHook>();

    /** Add or replace the hook named `name`. Returns how to take it out. */
    register(name: string, hook: NpmHook): () => void {
        this.#hooks.set(name, hook);

        return () => {
            if (this.#hooks.get(name) === hook) {
                this.#hooks.delete(name);
            }
        };
    }

    manifestKeys(): string[] {
        return [...this.#hooks.values()].flatMap((hook) => hook.manifestKeys ?? []);
    }

    library(input: Parameters<NonNullable<NpmHook["library"]>>[0]): string | undefined {
        for (const hook of this.#hooks.values()) {
            const line = hook.library?.(input);

            if (line !== undefined) {
                return line;
            }
        }

        return undefined;
    }

    reviewCode(file: NpmCodeFile): void {
        for (const hook of this.#hooks.values()) {
            hook.reviewCode?.(file);
        }
    }

    review(input: Parameters<NonNullable<NpmHook["review"]>>[0]): NpmReviews | undefined {
        let reviews: Record<string, NpmReview> | undefined;

        for (const [name, hook] of this.#hooks) {
            const review = hook.review?.(input);

            if (review !== undefined) {
                (reviews ??= {})[name] = review;
            }
        }

        return reviews;
    }

    /** The preview lines of every review, in hook order. */
    lines(reviews: NpmReviews | undefined): string[] {
        return Object.values(reviews ?? {}).flatMap((review) => review.lines);
    }

    checkPart(file: string, part: WebPart, reviews: NpmReviews | undefined): void {
        for (const [name, hook] of this.#hooks) {
            hook.checkPart?.({ file, part, facts: reviews?.[name]?.facts });
        }
    }
}

/** The process's npm review hooks. */
export const npmHooks = new NpmHooks();
