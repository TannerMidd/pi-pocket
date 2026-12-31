import type { JsonValue } from "@earendil-works/chord/json";

/** A full, validated snapshot, not a merge patch. The browser and server use one schema. */
export type LayoutValues = Record<string, JsonValue>;
export function validLayout(value: unknown): value is LayoutValues;
export function validLayoutName(value: unknown): value is string;
export function readPreset(value: unknown): Partial<Record<"phone" | "wide", LayoutValues>>;
export function portableView(slot: string): boolean;
export const layoutFields: readonly string[];
