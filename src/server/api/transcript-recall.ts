/** The limits of transcript recall. The host holds every call to them; a tool's description can name them. */

export const RECALL_MAX_QUERY_CHARS = 200;

export const RECALL_DEFAULT_SEARCH_LIMIT = 8;
export const RECALL_MAX_SEARCH_LIMIT = 12;

export const RECALL_DEFAULT_READ_CHARS = 4_000;
export const RECALL_MAX_READ_CHARS = 8_000;
/** The most entries shown before, or after, the one that is read. */
export const RECALL_MAX_WINDOW = 5;
