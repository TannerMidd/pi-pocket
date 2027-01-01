/** Ledger's store table. The host reads this literal declaration before the module's code runs. */
import { int, num, str, table } from "pi-pocket/store";

export const Calls = table("calls", {
    version: 1,
    columns: { id: str(), model: str(), cost: num(), at: int() },
    key: ["id"],
    indexes: { recent: ["at"] },
});
