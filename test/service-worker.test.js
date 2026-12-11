import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FakeMyCoRe } from "./helpers/fake-mycore.js";
import { startActiveServiceWorker, startServiceWorker } from "./helpers/sw-harness.js";

// Tests marked with `knownBug(...)` describe the intended behaviour but fail with the current
// implementation. node:test reports them as TODO without failing the run. Remove the marker
// once the bug is fixed so that the test guards against regressions.
const knownBug = (description) => ({ todo: `known bug: ${description}` });

const basic = (user, password) => "Basic " + btoa(`${user}:${password}`);

async function bodyOf(response) {
    return (await response).json();
}

describe("lifecycle", () => {
    it("activates immediately on install (skipWaiting)", async () => {
        const server = new FakeMyCoRe();
        const sw = startServiceWorker({ server });
        await sw.install();
        assert.equal(sw.skipWaitingCalled, true);
        await sw.settle();
    });
});

describe("request interception", () => {
    it("does not intercept requests outside the REST API", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });

        const { intercepted, response } = sw.fetch(server.origin + "/content/index.html");
        assert.equal(intercepted, false);
        assert.equal((await response).status, 404);
        assert.equal(server.requests.at(-1).headers.authorization, undefined);
    });

    it("adds the JWT and X-Requested-With to REST API requests", async () => {
        const server = new FakeMyCoRe({ sessionUser: "editor" });
        const sw = await startActiveServiceWorker({ server });

        const { intercepted, response } = sw.fetch(server.apiUrl("v2/objects/mir_mods_00000001"));
        assert.equal(intercepted, true);
        assert.deepEqual(await bodyOf(response), { user: "editor", method: "GET", body: null });

        const sent = server.apiRequests.at(-1);
        assert.match(sent.headers.authorization, /^Bearer token-\d+-editor$/);
        assert.equal(sent.headers["x-requested-with"], "ServiceWorker");
        assert.deepEqual(sw.listenerErrors, []);
    });

    it("keeps the headers set by the page", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });

        await sw.fetch(server.apiUrl("v2/objects"), { headers: { Accept: "application/xml" } }).response;
        assert.equal(server.apiRequests.at(-1).headers.accept, "application/xml");
    });

    it("forwards the request body of POST requests", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });

        const { response } = sw.fetch(server.apiUrl("v2/objects"), { method: "POST", body: "<mycoreobject/>" });
        assert.deepEqual(await bodyOf(response), { user: "editor", method: "POST", body: "<mycoreobject/>" });
    });

    it("reuses the token for subsequent requests", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });

        for (let i = 0; i < 3; i++) {
            assert.equal((await sw.fetch(server.apiUrl(`v2/objects/${i}`)).response).status, 200);
        }
        assert.equal(server.jwtRequests.length, 1);
        assert.equal(new Set(server.apiRequests.map((r) => r.headers.authorization)).size, 1);
    });

    it("passes a 403 for an authenticated user through without fetching a new token", async () => {
        const server = new FakeMyCoRe({ sessionUser: "editor" });
        const sw = await startActiveServiceWorker({ server });
        await sw.fetch(server.apiUrl("v2/objects")).response;
        const jwtRequestsBefore = server.jwtRequests.length;

        const response = await sw.fetch(server.apiUrl("v2/admin/settings")).response;
        assert.equal(response.status, 403);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore);
        assert.equal(server.apiRequests.length, 2);
    });

    it("replaces an Authorization header set by the page instead of sending two credentials",
        knownBug("addJwtToRequest() appends a second Authorization header"), async () => {
            const server = new FakeMyCoRe({ maxRequests: 20 });
            const sw = await startActiveServiceWorker({ server });

            const url = server.apiUrl("v2/objects/with-header");
            await sw.fetch(url, { headers: { Authorization: "Bearer stale" } }).response.catch(() => {});
            const authorization = server.apiRequests.find((r) => r.url === url).headers.authorization;
            assert.doesNotMatch(authorization, /,/, `server received combined credentials: ${authorization}`);
        });

    it("never sends the JWT to other origins",
        knownBug("the default apiUrlPattern matches any URL containing /api/, on any host"), async () => {
            const server = new FakeMyCoRe();
            const sw = await startActiveServiceWorker({ server });

            for (const url of [
                "https://maps.googleapis.com/maps/api/js?key=abc",
                "https://cdn.example.com/lib/api/client.js",
                "https://other-repo.example.net/mir/api/v2/objects",
            ]) {
                await sw.fetch(url).response.catch(() => {});
                const sent = server.requests.findLast((r) => r.url === url);
                assert.equal(sent?.headers.authorization, undefined, `JWT leaked to ${url}`);
            }
        });
});

describe("guests and login", () => {
    it("sends public requests without a token when there is no session", async () => {
        const server = new FakeMyCoRe({ sessionUser: null });
        const sw = await startActiveServiceWorker({ server });

        const response = await sw.fetch(server.apiUrl("v2/public/objects")).response;
        assert.deepEqual(await response.json(), { user: "guest", method: "GET", body: null });
        assert.equal(server.apiRequests.at(-1).headers.authorization, undefined);
    });

    it("fetches a token after the user logged in and retries the request", async () => {
        const server = new FakeMyCoRe({ sessionUser: null });
        const sw = await startActiveServiceWorker({ server });

        server.sessionUser = "editor"; // user logs in via the web interface
        const response = await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.equal(response.status, 200);
        assert.equal((await response.json()).user, "editor");
    });

    it("returns the server's 401 to the page when the guest cannot get a token",
        knownBug("fetchAPIRequestWithJWT() dereferences an undefined token and the request fails"), async () => {
            const server = new FakeMyCoRe({ sessionUser: null });
            const sw = await startActiveServiceWorker({ server });

            const response = await sw.fetch(server.apiUrl("v2/objects")).response;
            assert.equal(response.status, 401);
        });
});

describe("token renewal", () => {
    async function workerWithInvalidatedToken(serverOptions) {
        const server = new FakeMyCoRe(serverOptions);
        const sw = await startActiveServiceWorker({ server });
        assert.equal((await sw.fetch(server.apiUrl("v2/objects")).response).status, 200);
        server.invalidateAllTokens();
        return { server, sw, jwtRequestsBefore: server.jwtRequests.length };
    }

    it("fetches a new token on 401 invalid_token and retries the request once", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithInvalidatedToken();
        const apiRequestsBefore = server.apiRequests.length;

        const response = await sw.fetch(server.apiUrl("v2/objects/1")).response;
        assert.equal(response.status, 200);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);

        const [rejected, retried] = server.apiRequests.slice(apiRequestsBefore);
        assert.equal(server.apiRequests.length, apiRequestsBefore + 2);
        assert.notEqual(retried.headers.authorization, rejected.headers.authorization);
    });

    it("uses the renewed token for later requests", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithInvalidatedToken();
        await sw.fetch(server.apiUrl("v2/objects/1")).response;

        const response = await sw.fetch(server.apiUrl("v2/objects/2")).response;
        assert.equal(response.status, 200);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
    });

    it("fetches only one new token for concurrent rejected requests", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithInvalidatedToken();

        const responses = await Promise.all(
            [1, 2, 3, 4, 5].map((i) => sw.fetch(server.apiUrl(`v2/objects/${i}`)).response),
        );
        assert.deepEqual(responses.map((r) => r.status), [200, 200, 200, 200, 200]);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
    });

    it("does not fetch another token when a late 401 refers to an already replaced token",
        knownBug("every invalid_token response triggers a renewal, even for outdated tokens"), async () => {
            const { server, sw, jwtRequestsBefore } = await workerWithInvalidatedToken();

            const releaseLate = server.holdNextResponse((r) => r.url.endsWith("/late"));
            const late = sw.fetch(server.apiUrl("v2/objects/late")).response;
            assert.equal((await sw.fetch(server.apiUrl("v2/objects/early")).response).status, 200);
            releaseLate();

            assert.equal((await late).status, 200);
            assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
        });

    it("gives up and returns 401 when the server keeps rejecting new tokens",
        knownBug("fetchAPIRequestWithJWT() retries without limit"), async () => {
            const server = new FakeMyCoRe({ maxRequests: 50 });
            const sw = await startActiveServiceWorker({ server });
            server.rejectAllTokens = true;

            const response = await sw.fetch(server.apiUrl("v2/objects")).response;
            assert.equal(response.status, 401);
            assert.ok(server.jwtRequests.length <= 3, `${server.jwtRequests.length} JWT requests`);
        });

    it("retries POST requests with their body after renewing the token",
        knownBug("the request body is consumed by the first attempt"), async () => {
            const { server, sw } = await workerWithInvalidatedToken();

            const response = await sw.fetch(server.apiUrl("v2/objects"), { method: "POST", body: "payload" }).response;
            assert.deepEqual(await response.json(), { user: "editor", method: "POST", body: "payload" });
        });

    it("adds the token to requests made while a token is being fetched",
        knownBug("respondWith() is called after an await, so the browser sends the request without token"),
        async () => {
            const server = new FakeMyCoRe();
            const releaseJwt = server.holdJwtResponses();
            const sw = startServiceWorker({ server });
            await sw.install();
            // Make sure a token request is in flight (the current implementation starts one on load).
            if (server.jwtRequests.length === 0) {
                sw.fetch(server.apiUrl("v2/objects/warmup"));
            }

            const { intercepted, response } = sw.fetch(server.apiUrl("v2/objects"));
            releaseJwt();
            await sw.settle();

            assert.deepEqual(sw.listenerErrors.map((e) => e.name), []);
            assert.equal(intercepted, true);
            assert.equal((await response).status, 200);
        });
});

describe("configuration via postMessage", () => {
    it("fetches the token from the configured jwtResource", async () => {
        const server = new FakeMyCoRe({ contextPath: "/mir/" });
        const sw = await startActiveServiceWorker({ server });
        sw.postMessage({ jwtResource: server.jwtUrl });

        const response = await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.equal(response.status, 200);
        assert.equal((await response.json()).user, "editor");
        assert.equal(server.jwtRequests.at(-1).url, server.jwtUrl);
    });

    it("authenticates the token request with jwtAuth", async () => {
        const server = new FakeMyCoRe({ sessionUser: null, basicUsers: { admin: "secret" } });
        const sw = await startActiveServiceWorker({ server });
        sw.postMessage({ jwtAuth: basic("admin", "secret") });

        const response = await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.equal((await response.json()).user, "admin");
        assert.equal(server.jwtRequests.at(-1).headers.authorization, basic("admin", "secret"));
    });

    it("intercepts only requests matching the configured apiUrlPattern", async () => {
        const server = new FakeMyCoRe({ apiPaths: ["rest/"] });
        const sw = await startActiveServiceWorker({ server });
        sw.postMessage({ apiUrlPattern: /^https:\/\/repo\.example\.org\/rest\// });

        assert.equal(sw.fetch(server.origin + "/rest/objects").intercepted, true);
        assert.equal(sw.fetch(server.origin + "/api/v2/objects").intercepted, false);
        await sw.settle();
    });

    it("handles an apiUrlPattern with the global flag consistently",
        knownBug("RegExp.test() with /g is stateful and skips every second request"), async () => {
            const server = new FakeMyCoRe();
            const sw = await startActiveServiceWorker({ server });
            sw.postMessage({ apiUrlPattern: /\/api\//g });

            const results = [1, 2, 3].map((i) => sw.fetch(server.apiUrl(`v2/objects/${i}`)).intercepted);
            await sw.settle();
            assert.deepEqual(results, [true, true, true]);
        });

    it("uses the token for public resources once jwtResource is configured",
        knownBug("the initial token request goes to the default resource before the configuration arrives"),
        async () => {
            const server = new FakeMyCoRe({ contextPath: "/mir/" });
            const sw = await startActiveServiceWorker({ server });
            sw.postMessage({ jwtResource: server.jwtUrl });
            await sw.settle();

            const response = await sw.fetch(server.apiUrl("v2/public/objects")).response;
            assert.equal((await response.json()).user, "editor");
        });
});

describe("worker restart", () => {
    it("authenticates the request that woke up a restarted worker",
        knownBug("the token request started on load is still running, so respondWith() comes too late"),
        async () => {
        const server = new FakeMyCoRe();
        await startActiveServiceWorker({ server });

        // The browser terminated the idle worker; the next API request starts a fresh instance
        // and is dispatched to it right away.
        const restarted = startServiceWorker({ server });
        const response = await restarted.fetch(server.apiUrl("v2/objects")).response;
        assert.equal(response.status, 200);
        await restarted.settle();
    });
});
