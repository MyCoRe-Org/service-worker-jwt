import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { registerMCRServiceWorker } from "../src/registerMCRServiceWorker.js";
import { FakeMyCoRe } from "./helpers/fake-mycore.js";
import { startActiveServiceWorker, startServiceWorker } from "./helpers/sw-harness.js";

const knownBug = (description) => ({ todo: `known bug: ${description}` });

const ORIGIN = "https://repo.example.org";
const BROWSER_GLOBALS = ["navigator", "document", "location", "console"];

/**
 * Installs fake browser globals for the page that calls registerMCRServiceWorker().
 * `state` is the state register() reports: "installing", "waiting" or "active".
 */
function installBrowser({ state = "active", serviceWorker = true, registerError, onRegister } = {}) {
    const browser = {
        registrations: [],
        messages: [],
        reloads: 0,
        logs: [],
    };
    const worker = { postMessage: (data) => browser.messages.push(structuredClone(data)) };
    const container = {
        async register(url, options) {
            browser.registrations.push({ url: String(url), options });
            if (registerError) {
                throw registerError;
            }
            const registration = { installing: null, waiting: null, active: null };
            registration[state] = onRegister ? await onRegister(String(url)) : worker;
            return registration;
        },
    };

    const define = (name, value) =>
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    define("navigator", serviceWorker ? { serviceWorker: container } : {});
    define("document", { location: { origin: ORIGIN } });
    define("location", { origin: ORIGIN, reload: () => browser.reloads++ });
    const log = (level) => (...args) => browser.logs.push({ level, args });
    define("console", { ...console, log: log("log"), error: log("error") });
    return browser;
}

describe("registerMCRServiceWorker", () => {
    let saved;
    beforeEach(() => {
        saved = BROWSER_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    });
    afterEach(() => {
        for (const [name, descriptor] of saved) {
            if (descriptor) {
                Object.defineProperty(globalThis, name, descriptor);
            } else {
                delete globalThis[name];
            }
        }
    });

    it("does nothing if the browser has no service worker support", async () => {
        const browser = installBrowser({ serviceWorker: false });
        await registerMCRServiceWorker({ jwtResource: "/rsc/jwt/" });
        assert.deepEqual(browser.registrations, []);
    });

    it("registers the worker at the origin by default", async () => {
        const browser = installBrowser();
        await registerMCRServiceWorker();
        assert.equal(browser.registrations.length, 1);
        assert.equal(new URL(browser.registrations[0].url, ORIGIN).pathname, "/mcrServiceWorker.js");
    });

    it("registers the worker below webApplicationBaseURL", async () => {
        const browser = installBrowser();
        await registerMCRServiceWorker({ webApplicationBaseURL: ORIGIN + "/mir/" });
        assert.equal(new URL(browser.registrations[0].url).pathname, "/mir/mcrServiceWorker.js");
    });

    it("accepts webApplicationBaseURL without trailing slash",
        knownBug("the script URL is built by plain string concatenation"), async () => {
            const browser = installBrowser();
            await registerMCRServiceWorker({ webApplicationBaseURL: ORIGIN + "/mir" });
            assert.equal(new URL(browser.registrations[0].url).pathname, "/mir/mcrServiceWorker.js");
        });

    it("reloads the page once after the first installation", async () => {
        const browser = installBrowser({ state: "installing" });
        await registerMCRServiceWorker({ jwtResource: "/rsc/jwt/" });
        assert.equal(browser.reloads, 1);
    });

    it("sends the options to an active worker", async () => {
        const browser = installBrowser({ state: "active" });
        const options = {
            webApplicationBaseURL: ORIGIN + "/mir/",
            jwtResource: ORIGIN + "/mir/rsc/jwt/",
            apiUrlPattern: /^https:\/\/repo\.example\.org\/mir\/api\//,
            jwtAuth: "Basic YWRtaW46c2VjcmV0",
        };
        await registerMCRServiceWorker(options);

        assert.equal(browser.reloads, 0);
        const received = Object.assign({}, ...browser.messages);
        assert.equal(received.jwtResource, options.jwtResource);
        assert.equal(received.jwtAuth, options.jwtAuth);
        assert.equal(String(received.apiUrlPattern), String(options.apiUrlPattern));
    });

    it("sends no messages without options", async () => {
        const browser = installBrowser({ state: "active" });
        await registerMCRServiceWorker();
        assert.deepEqual(browser.messages, []);
    });

    it("logs registration errors instead of throwing", async () => {
        const browser = installBrowser({ registerError: new TypeError("SecurityError") });
        await registerMCRServiceWorker();
        assert.equal(browser.logs.filter((l) => l.level === "error").length, 1);
    });

    describe("together with the worker", () => {
        // The worker is started from the URL the page registered, and the page's messages
        // are delivered to it.
        function browserWithWorker(server) {
            const workers = [];
            const browser = installBrowser({
                state: "active",
                onRegister: async (url) => {
                    const sw = await startActiveServiceWorker({ server, scriptUrl: new URL(url, ORIGIN).href });
                    workers.push(sw);
                    return { postMessage: (data) => sw.postMessage(data) };
                },
            });
            return { browser, workers };
        }

        const options = (server) => ({
            webApplicationBaseURL: server.origin + server.contextPath,
            jwtResource: server.jwtUrl,
        });

        it("authenticates REST API requests in an application with context path", async () => {
            const server = new FakeMyCoRe({ contextPath: "/mir/" });
            const { workers } = browserWithWorker(server);
            await registerMCRServiceWorker(options(server));

            const response = await workers[0].fetch(server.apiUrl("v2/objects")).response;
            assert.equal((await response.json()).user, "editor");
        });

        it("keeps the configuration when the browser restarts the worker",
            knownBug("the configuration exists only in the worker's memory"), async () => {
                // Covers fixes that pass the configuration via the script URL. A fix that stores it
                // in IndexedDB needs a storage fake in the harness to be tested here.
                const server = new FakeMyCoRe({ contextPath: "/mir/" });
                const { browser, workers } = browserWithWorker(server);
                await registerMCRServiceWorker(options(server));
                await workers[0].settle();

                const restarted = startServiceWorker({
                    server,
                    scriptUrl: new URL(browser.registrations[0].url, ORIGIN).href,
                });
                const response = await restarted.fetch(server.apiUrl("v2/public/objects")).response;
                assert.equal((await response.json()).user, "editor");
                assert.ok(server.jwtRequests.every((r) => r.url === server.jwtUrl), "token fetched from wrong URL");
            });
    });
});
