import type { Added, ContributionSpec, PageProps, PageSpec, Pocket, PointProps } from "pi-pocket";
import type { ComponentChildren, ComponentType, FunctionComponent } from "preact";

export declare const APP_PARTS: "1.2.0";

/** Publish one type with literal module and view names. The consumer needs no code from the app. */
export interface AppContract {
    module: string;
    views: string;
    model: object;
    actions: object;
}

type Parts<C extends AppContract> = Readonly<Record<C["views"], FunctionComponent>>;
type Actions<C extends AppContract, Gone> = {
    readonly [K in keyof C["actions"]]: C["actions"][K] extends (...args: infer A) => infer R
        ? (...args: A) => R | Gone
        : never;
};

/** The app supplies functions. A retained action returns undefined after its target goes away. */
export interface AppInput<C extends AppContract> {
    target?: string | number | null;
    model: C["model"];
    actions: Actions<C, never>;
    children?: ComponentChildren;
}

/** What the app supplies to the point, before Pocket adds pocket, slot and BuiltIn. */
export interface AppData<C extends AppContract> {
    readonly model: Readonly<C["model"]>;
    readonly actions: Actions<C, undefined>;
    readonly parts: Parts<C>;
}

export type AppView<C extends AppContract> = PointProps<AppData<C>>;

export interface AppSpec<C extends AppContract> {
    title: string;
    views: Record<
        C["views"],
        { title: string; component: ComponentType<AppView<C>>; each?: boolean }
    >;
}

export declare function defineApp<C extends AppContract>(
    pocket: Pocket,
    spec: AppSpec<C>,
): { readonly App: FunctionComponent<AppInput<C>>; readonly views: Parts<C> };

/** Give pocket.contribute this narrower type. It checks both the full point name and the component. */
export type ContributeTo<C extends AppContract> = (
    point: `${C["module"]}.${C["views"]}`,
    spec: ContributionSpec<AppData<C>> & { component: ComponentType<AppView<C>> },
) => Added<ContributionSpec<AppData<C>>>;

/** Empty piece: the start. Invalid piece: undefined. Format only public, non-sensitive UI state. */
export interface PageCodec<State> {
    readonly parse: (piece: string) => State | undefined;
    readonly format: (value: State) => string;
}

export declare function sections<const Name extends string>(
    first: Name,
    ...rest: Name[]
): PageCodec<Name>;

export interface PageLinks<State> {
    readonly href: (value: State) => string;
    readonly go: (value: State) => void;
    readonly replace: (value: State) => void;
}

export type PageRoute<State> = PageLinks<State> & { readonly value: State };

/** Pocket gives `useDraft` only to a page with a `draftVersion`, and only on a client that has it. */
export type AppPageProps<State> = Pick<PageProps, "close" | "useDraft"> & {
    readonly route: PageRoute<State>;
};

export declare function definePage<State>(
    pocket: Pocket,
    spec: Omit<PageSpec, "component" | "address"> & {
        codec: PageCodec<State>;
        component: ComponentType<AppPageProps<NoInfer<State>>>;
    },
): PageLinks<State>;
