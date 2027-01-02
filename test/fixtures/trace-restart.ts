// A new process on a data folder: what each named module's first route answers (`trace.test.ts`).
import { openApp, scriptedModel } from "../helpers.ts";

const app = await openApp(scriptedModel(), process.argv[2]!);
const answers: Record<string, unknown> = {};

for (const module of process.argv.slice(3)) {
    answers[module] = await Promise.resolve()
        .then(() => app.webs.live(`${module}.ts`)?.routes[0]?.handle({} as never))
        .catch((error: Error) => error.message);
}

console.log(JSON.stringify(answers));
await app.close();
process.exit(0);
