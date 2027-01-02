import type { Pocket } from "pi-pocket";

/** A public service contract. Use literal module and api values. Put data behind a read method. */
export interface PeerContract {
    module: string;
    api: number;
    methods: object;
}

/** The fresh object to freeze and offer with pocket.provide. */
export type PeerService<C extends PeerContract> = Readonly<{ api: C["api"] } & C["methods"]>;

/** Thrown synchronously before dispatch, even for a void or async method. */
export declare class PeerUnavailableError extends Error {
    constructor(module: string);
    readonly code: "PEER_UNAVAILABLE";
}

type RequiredMethods<C extends PeerContract> = {
    [K in keyof C["methods"]]-?: C["methods"][K] extends (...args: never[]) => unknown
        ? true
        : never;
};

/** Undefined when unavailable. Check every method the consumer uses, including reads. */
export declare function peer<C extends PeerContract>(
    pocket: Pick<Pocket, "use">,
    module: C["module"],
    api: C["api"],
    methods: RequiredMethods<C>,
): Readonly<C["methods"]> | undefined;
