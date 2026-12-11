// A server that a crash cuts off (scratch): opens the data folder at a given clock, lets due schedules run, and waits
// to be killed with SIGKILL by the model. Args: dataDir clock.
import { home, work } from "../../helpers.ts";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";

const [dataDir, clock] = process.argv.slice(2);
const faux = fauxProvider({
    provider: "faux",
    tokensPerSecond: 1_000_000,
    models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
});

faux.setResponses(Array.from({ length: 5000 }, () => () => fauxAssistantMessage([fauxText("ok")])));
const { PocketApp } = await import("../../../src/server/app.ts");
const app = await PocketApp.open({
    dataDir: dataDir!,
    defaultCwd: work,
    supervised: false,
    log: () => {},
    configureModels: (models) => models.registerNativeProvider(faux.provider),
    home,
    now: () => Number(clock),
});

app.harness.resume();
process.stdout.write("open\n");
setInterval(() => {}, 1000);
