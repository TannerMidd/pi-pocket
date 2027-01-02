/**
 * `pi-pocket/testing`, the test kit of beta 5 (design §2.10): `testWeb()` with in-memory data of both tiers, knots with
 * roles and places, and a fake agent `ctx` with declared reads; `startTestServer()` with a scripted model; and
 * `mapSource(url, folder)` for builds. Track F owns it. A module's tests import only this, with no loader hook.
 */
export {
    type TestAgentOptions,
    type TestPerson,
    type TestReply,
    type TestRole,
    type TestWeb,
    type TestWebOptions,
    testWeb,
} from "../testing/web.ts";
export {
    mapSource,
    startTestServer,
    type TestModel,
    type TestServer,
    type TestServerOptions,
} from "../testing/server.ts";
