// Whether the features that the owner turns on in Extensions are on, for the controls that need one. The server's
// `hello` names the extensions it runs, and sends it again when one comes or goes: a control that asks as it draws
// comes and goes with its feature. What a feature made before it was turned off stays in reach.
import { featureOn, store } from "./store-state.js";

export { featureOn };

/** Lancet Guard has something to say: it is on, or it is ready to be turned on. */
export const guardShown = () => Boolean(store.state.guard?.enabled || store.state.guard?.available);
