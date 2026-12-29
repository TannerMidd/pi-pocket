// Lancet Guard's own fact. Every other control belongs to the module of its feature, which says when it shows. What a
// view says of a feature (`available`) comes from `featureOn` in `store-state.js`.
import { store } from "./store-state.js";

/** Lancet Guard has something to say: it is on, or it is ready to be turned on. */
export const guardShown = () => Boolean(store.state.guard?.enabled || store.state.guard?.available);
