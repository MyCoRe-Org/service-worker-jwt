import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FakeMyCoRe } from "./helpers/fake-mycore.js";
import { startActiveServiceWorker, startServiceWorker } from "./helpers/sw-harness.js";

/** Script URL with configuration parameters, as registerMCRServiceWorker() builds it. */
function scriptUrlWith(server, params) {
    const url = new URL(server.scriptUrl);
    for (const [name, value] of params) {
        url.searchParams.append(name, value);
    }
    return url.href;
}

async function workerWithToken(serverOptions) {
    const server = new FakeMyCoRe(serverOptions);
    const sw = await startActiveServiceWorker({ server });
    assert.equal((await sw.fetch(server.apiUrl("v2/objects/warmup")).response).status, 200);
    return { server, sw, jwtRequestsBefore: server.jwtRequests.length };
}

describe("lifecycle", () => {
    it("activates immediately on install", async () => {
        const server = new FakeMyCoRe();
        const sw = startServiceWorker({ server });
        await sw.install();
        assert.equal(sw.skipWaitingCalled, true);
        await sw.settle();
    });

    it("takes control of open pages on activation", async () => {
        const sw = await startActiveServiceWorker({ server: new FakeMyCoRe() });
        assert.equal(sw.clientsClaimCalled, true);
    });

    it("takes control of open pages when a page asks for it", async () => {
        // After a hard reload the page is not controlled, although the worker is active.
        const server = new FakeMyCoRe();
        const sw = startServiceWorker({ server });
        sw.postMessage({ type: "claim" });
        await sw.settle();
        assert.equal(sw.clientsClaimCalled, true);
    });

    it("does not fetch a token before the first REST API request", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });
        sw.fetch(server.scope + "content/index.html");
        await sw.settle();
        assert.equal(server.jwtRequests.length, 0);
    });
});

describe("request interception", () => {
    it("does not intercept requests outside the REST API", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });

        const { intercepted, response } = sw.fetch(server.scope + "content/index.html");
        assert.equal(intercepted, false);
        assert.equal((await response).status, 404);
    });

    it("adds the JWT and X-Requested-With to REST API requests", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });

        const { intercepted, response } = sw.fetch(server.apiUrl("v2/objects/mir_mods_00000001"));
        assert.equal(intercepted, true);
        assert.deepEqual(await (await response).json(), { user: "editor", method: "GET", body: null });

        const sent = server.apiRequests.at(-1);
        assert.match(sent.headers.authorization, /^Bearer token-\d+-editor-L1$/);
        assert.equal(sent.headers["x-requested-with"], "ServiceWorker");
        assert.deepEqual(sw.listenerErrors, []);
    });

    it("adds the JWT to no-cors requests, e.g. from <img> elements", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });

        const response = await sw.fetch(server.apiUrl("v2/objects/mir_derivate_1/thumb"), { mode: "no-cors" }).response;
        assert.equal(response.status, 200);
        assert.match(server.apiRequests.at(-1).headers.authorization ?? "", /^Bearer /);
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
        assert.deepEqual(await (await response).json(), { user: "editor", method: "POST", body: "<mycoreobject/>" });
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

    it("passes a 403 through without fetching a new token", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithToken();
        const apiRequestsBefore = server.apiRequests.length;

        const response = await sw.fetch(server.apiUrl("v2/admin/settings")).response;
        assert.equal(response.status, 403);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore);
        assert.equal(server.apiRequests.length, apiRequestsBefore + 1);
    });

    it("leaves requests that carry their own credentials alone", async () => {
        // e.g. a personal access token used by a script in the page
        const server = new FakeMyCoRe();
        server.addToken("pat_bob", "bob");
        const sw = await startActiveServiceWorker({ server });

        const { intercepted, response } = sw.fetch(server.apiUrl("v2/objects"), {
            headers: { Authorization: "Bearer pat_bob" },
        });
        assert.equal(intercepted, false);
        assert.equal((await (await response).json()).user, "bob");
        assert.equal(server.apiRequests.at(-1).headers.authorization, "Bearer pat_bob");
        assert.equal(server.jwtRequests.length, 0);
    });

    it("never sends the JWT outside the REST API of its application", async () => {
        const server = new FakeMyCoRe({ contextPath: "/mir/" });
        const sw = await startActiveServiceWorker({ server });

        for (const url of [
            "https://maps.googleapis.com/maps/api/js?key=abc",
            "https://cdn.example.com/lib/api/client.js",
            "https://other-repo.example.net/mir/api/v2/objects",
            server.origin + "/api/v2/objects",
            server.scope + "content/api/help.html",
        ]) {
            const { intercepted, response } = sw.fetch(url);
            await response.catch(() => {});
            assert.equal(intercepted, false, `intercepted ${url}`);
            assert.equal(server.requests.findLast((r) => r.url === url)?.headers.authorization, undefined);
        }
    });
});

describe("configuration", () => {
    it("derives token resource and REST API from the scope", async () => {
        const server = new FakeMyCoRe({ contextPath: "/mir/" });
        const sw = await startActiveServiceWorker({ server });

        const response = await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.equal((await response.json()).user, "editor");
        assert.deepEqual(server.jwtRequests.map((r) => r.url), [server.jwtUrl]);
    });

    it("uses the token from the first request on, also for public resources", async () => {
        const server = new FakeMyCoRe({ contextPath: "/mir/" });
        const sw = await startActiveServiceWorker({ server });

        const response = await sw.fetch(server.apiUrl("v2/public/objects")).response;
        assert.equal((await response.json()).user, "editor");
    });

    it("reads jwtResource from the script URL", async () => {
        const server = new FakeMyCoRe({ contextPath: "/mir/" });
        // registered at the origin, so the defaults would point to /rsc/jwt/ and /api/
        const scriptUrl = scriptUrlWith(server, [["jwtResource", server.jwtUrl], ["api", server.scope + "api/"]]);
        const sw = await startActiveServiceWorker({ server, scriptUrl, scope: server.origin + "/" });

        await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.deepEqual(server.jwtRequests.map((r) => r.url), [server.jwtUrl]);
    });

    it("reads the REST API base URLs from the script URL", async () => {
        const server = new FakeMyCoRe({ apiPaths: ["rest/", "api/"] });
        const scriptUrl = scriptUrlWith(server, [["api", server.scope + "rest/"]]);
        const sw = await startActiveServiceWorker({ server, scriptUrl });

        assert.equal(sw.fetch(server.scope + "rest/objects").intercepted, true);
        assert.equal(sw.fetch(server.scope + "api/v2/objects").intercepted, false);
        await sw.settle();
    });

    it("keeps its configuration when the browser restarts it", async () => {
        const server = new FakeMyCoRe({ contextPath: "/mir/" });
        const scriptUrl = scriptUrlWith(server, [["jwtResource", server.jwtUrl]]);
        await startActiveServiceWorker({ server, scriptUrl });

        const restarted = startServiceWorker({ server, scriptUrl });
        const response = await restarted.fetch(server.apiUrl("v2/public/objects")).response;
        assert.equal((await response.json()).user, "editor");
        assert.ok(server.jwtRequests.every((r) => r.url === server.jwtUrl));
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

    it("returns the server's 401 when the guest cannot get a token", async () => {
        const server = new FakeMyCoRe({ sessionUser: null });
        const sw = await startActiveServiceWorker({ server });

        const response = await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.equal(response.status, 401);
        assert.equal(response.headers.get("www-authenticate"), 'Basic realm="REST API"');
    });

    it("fetches a token after the user logged in and retries the request", async () => {
        const server = new FakeMyCoRe({ sessionUser: null });
        const sw = await startActiveServiceWorker({ server });
        await sw.fetch(server.apiUrl("v2/public/objects")).response;

        server.sessionUser = "editor"; // user logs in via the web interface
        const response = await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.equal((await response.json()).user, "editor");
    });

    it("works without token in a restricted session and does not keep asking for one", async () => {
        const server = new FakeMyCoRe();
        server.sessionRestricted = true; // recovery session: no REST access
        const sw = await startActiveServiceWorker({ server });

        for (let i = 0; i < 3; i++) {
            assert.equal((await sw.fetch(server.apiUrl(`v2/objects/${i}`)).response).status, 401);
        }
        assert.ok(server.jwtRequests.length <= 3, `${server.jwtRequests.length} token requests`);
        assert.equal(server.apiRequests.length, 3);
    });

    it("drops its token when the page reports a changed session", async () => {
        const { server, sw } = await workerWithToken();

        server.sessionUser = "admin"; // another user logged in, the old token is still valid
        sw.postMessage({ type: "session-changed" });
        const response = await sw.fetch(server.apiUrl("v2/admin/settings")).response;
        assert.equal((await response.json()).user, "admin");
    });

    it("does not use a token requested before the session changed", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });
        // The token response for the old session (editor) is held back while the session changes.
        const releaseJwt = server.holdJwtResponses();
        const waiting = sw.fetch(server.apiUrl("v2/objects"), { method: "POST", body: "payload" }).response;
        await new Promise((resolve) => setImmediate(resolve));

        server.sessionUser = "admin";
        sw.postMessage({ type: "session-changed" });
        releaseJwt();

        // A request still waiting for the token is sent after the change, so it must not go out as editor.
        assert.deepEqual(await (await waiting).json(), { user: "admin", method: "POST", body: "payload" });
        const response = await sw.fetch(server.apiUrl("v2/admin/settings")).response;
        assert.equal((await response.json()).user, "admin");
    });
});

describe("token renewal", () => {
    it("fetches a new token on 401 invalid_token and retries the request once", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithToken();
        server.invalidateAllTokens();
        const apiRequestsBefore = server.apiRequests.length;

        const response = await sw.fetch(server.apiUrl("v2/objects/1")).response;
        assert.equal(response.status, 200);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);

        const [rejected, retried] = server.apiRequests.slice(apiRequestsBefore);
        assert.equal(server.apiRequests.length, apiRequestsBefore + 2);
        assert.notEqual(retried.headers.authorization, rejected.headers.authorization);
    });

    it("uses the renewed token for later requests", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithToken();
        server.invalidateAllTokens();
        await sw.fetch(server.apiUrl("v2/objects/1")).response;

        assert.equal((await sw.fetch(server.apiUrl("v2/objects/2")).response).status, 200);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
    });

    it("fetches only one new token for concurrent rejected requests", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithToken();
        server.invalidateAllTokens();

        const responses = await Promise.all(
            [1, 2, 3, 4, 5].map((i) => sw.fetch(server.apiUrl(`v2/objects/${i}`)).response),
        );
        assert.deepEqual(responses.map((r) => r.status), [200, 200, 200, 200, 200]);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
    });

    it("does not fetch another token when a late 401 refers to an already replaced token", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithToken();
        server.invalidateAllTokens();

        const releaseLate = server.holdNextResponse((r) => r.url.endsWith("/late"));
        const late = sw.fetch(server.apiUrl("v2/objects/late")).response;
        assert.equal((await sw.fetch(server.apiUrl("v2/objects/early")).response).status, 200);
        releaseLate();

        assert.equal((await late).status, 200);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
    });

    it("gives up and returns 401 when the server keeps rejecting new tokens", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithToken({ maxRequests: 50 });
        server.rejectAllTokens = true;

        const response = await sw.fetch(server.apiUrl("v2/objects")).response;
        assert.equal(response.status, 401);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
    });

    it("retries POST requests with their body after renewing the token", async () => {
        const { server, sw } = await workerWithToken();
        server.invalidateAllTokens();

        const response = await sw.fetch(server.apiUrl("v2/objects"), { method: "POST", body: "payload" }).response;
        assert.deepEqual(await response.json(), { user: "editor", method: "POST", body: "payload" });
    });

    it("adds the token to requests made while a token is being fetched", async () => {
        const server = new FakeMyCoRe();
        const sw = await startActiveServiceWorker({ server });
        const releaseJwt = server.holdJwtResponses();
        const jwtRequestsBefore = server.jwtRequests.length;

        const first = sw.fetch(server.apiUrl("v2/objects/1"));
        const second = sw.fetch(server.apiUrl("v2/objects/2"));
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1, "a token request is in flight");
        releaseJwt();

        assert.deepEqual([first.intercepted, second.intercepted], [true, true]);
        assert.deepEqual([(await first.response).status, (await second.response).status], [200, 200]);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
        assert.deepEqual(sw.listenerErrors, []);
    });

    it("authenticates the request that woke up a restarted worker", async () => {
        const server = new FakeMyCoRe();
        await startActiveServiceWorker({ server });

        // The browser terminated the idle worker; the next API request starts a fresh instance
        // and is dispatched to it right away.
        const restarted = startServiceWorker({ server });
        const response = await restarted.fetch(server.apiUrl("v2/objects")).response;
        assert.equal(response.status, 200);
        assert.deepEqual(restarted.listenerErrors, []);
    });

    it("renews a token shortly before it expires instead of waiting for a 401", async () => {
        // expires_in below the renewal margin: every request needs a fresh token
        const server = new FakeMyCoRe({ tokenExpiresIn: 5 });
        const sw = await startActiveServiceWorker({ server });

        for (let i = 0; i < 2; i++) {
            assert.equal((await sw.fetch(server.apiUrl(`v2/objects/${i}`)).response).status, 200);
        }
        assert.equal(server.jwtRequests.length, 2);
        assert.equal(server.apiRequests.length, 2, "no request was rejected first");
    });

    it("keeps a token that is far from expiring", async () => {
        const server = new FakeMyCoRe({ tokenExpiresIn: 3600 });
        const sw = await startActiveServiceWorker({ server });

        for (let i = 0; i < 2; i++) {
            await sw.fetch(server.apiUrl(`v2/objects/${i}`)).response;
        }
        assert.equal(server.jwtRequests.length, 1);
    });
});

describe("step-up authentication", () => {
    it("retries with a new token once the session reached the required level", async () => {
        const { server, sw } = await workerWithToken({ sessionLevel: 1 });

        server.sessionLevel = 3; // the user logged in with a passkey in the meantime
        const response = await sw.fetch(server.apiUrl("v2/stepup/settings")).response;
        assert.equal(response.status, 200);
        assert.match(server.apiRequests.at(-1).headers.authorization, /-L3$/);
    });

    it("passes the step-up challenge to the page when the session level is too low", async () => {
        const { server, sw, jwtRequestsBefore } = await workerWithToken({ sessionLevel: 1 });

        const response = await sw.fetch(server.apiUrl("v2/stepup/settings")).response;
        assert.equal(response.status, 401);
        assert.match(response.headers.get("www-authenticate"), /error="insufficient_user_authentication"/);
        assert.match(response.headers.get("www-authenticate"), /acr_values="https:\/\/refeds.org\/profile\/mfa\/phr"/);
        assert.equal(server.jwtRequests.length, jwtRequestsBefore + 1);
    });
});
