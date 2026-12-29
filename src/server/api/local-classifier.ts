/**
 * What a module needs to know of the classifier that runs on this server (Pulse Nano) to size what it sends. The model
 * itself, its download, and its calls stay behind `host.classify`.
 */

/** The local classifier's `provider/modelId`, as `host.classifierModel()` gives it when the owner chose it. */
export const LOCAL_CLASSIFIER_SPEC = "local/pulse-nano";

/**
 * How many characters of a chat message or a reply it reads, in windows. A cloud classifier gets `MAX_CLASSIFY_TEXT`
 * (`pi-pocket/api/classify`), as that text leaves the machine.
 */
export const MAX_RELAY_TEXT = 24_000;
