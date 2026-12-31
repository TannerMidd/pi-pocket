import type { WebRequest } from "pi-pocket";

export interface Table {
    counts(request: WebRequest): Promise<Record<string, number>>;
}
