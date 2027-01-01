/** Kiln's store tables. The host reads these literal declarations before the module's code runs. */
import { eq, int, query, str, table } from "pi-pocket/store";

export const Firings = table("firings", {
    version: 1,
    columns: { id: str(), piece: str(), state: str(), at: int() },
    key: ["id"],
    indexes: { by_piece: ["piece", "at"] },
});

export const queries = {
    firingsOfPiece: {
        table: Firings,
        args: { piece: str() },
        build: ({ piece }: { piece: string }) =>
            query(Firings)
                .where((f) => eq(f.piece, piece))
                .orderBy((f) => f.at, "asc"),
    },
};
