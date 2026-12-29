/** The widget operations available to a tool. No choice of actor, grants, frame tickets or sharing tokens. */
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";

export interface WidgetSummary {
    id: string;
    name: string;
    description?: string;
    newestVersion: number;
    updatedAt: number;
    effectiveRole: "none" | "viewer" | "participant" | "editor" | "admin";
}

export interface WidgetReport {
    kind: "console" | "uncaught" | "blocked";
    text: string;
    at: number;
    by: string;
    name: string;
    writes: boolean;
}

export interface WidgetAccess {
    list(query?: string): Promise<WidgetSummary[]>;
    describe(id: string): Promise<{ name: string; newestVersion: number; errors: WidgetReport[] }>;
    read(id: string, version?: number): Promise<{ version: number; html: string }>;
    state(id: string): Promise<{ revision: number; value: JsonValue }>;
    /** Use only one mutation per tool call. A replay returns its original result. */
    create(input: {
        name: string;
        description?: string;
        html: string;
        scope?: "private" | "shared" | "session";
        conversationId?: number;
    }): Promise<{ id: string; name: string; version: number }>;
    publish(
        id: string,
        change: { html: string } | { edits: { old: string; new: string }[] },
    ): Promise<number>;
    changeState(id: string, ops: unknown[], expectedRevision?: number): Promise<number>;
}

type Call = Parameters<ToolRegistration["execute"]>;
export type Widgets = (api: Call[1], context: Call[2]) => Promise<WidgetAccess>;
