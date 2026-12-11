import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { notifySessionChanged, registerMCRServiceWorker } from "../src/registerMCRServiceWorker.js";
import { FakeMyCoRe } from "./helpers/fake-mycore.js";
import { startServiceWorker } from "./helpers/sw-harness.js";

const ORIGIN = "https://repo.example.org";
const BROWSER_GLOBALS = ["navigator", "document", "console"];

/**
 * Installs fake browser globals for the page that calls registerMCRServiceWorker().
 *
 * @param {object} [options]
 * @param {boolean} [options.serviceWorker] whether the browser supports service workers
 * @param {string} [options.controller] script URL of the worker controlling the page on load
 * @param {Error} [options.registerError] error register() fails with
 * @param {Function} [options.onRegister] (url, options, browser) => registration; by default a
 *        registration with an installing worker
 */
function installBrowser({ serviceWorker = true, controller, registerError, onRegister } = {}) {
    const container = new EventTarget();
    const browser = {
        container,
        registrations: [],
        messages: [],
        logs: [],
        worker(scriptURL, onMessage = (data) => browser.messages.push({ to: scriptURL, data })) {
            return { scriptURL, postMessage: (data) => onMessage(structuredClone(data)) };
        },
        /** The browser makes `worker` the controller of the page, as clients.claim() does. */
        takeControl(worker) {
            container.controller = worker;
            container.dispatchEvent(new Event("controllerchange"));
        },
    };
    container.controller = controller ? browser.worker(controller) : null;
    container.register = async (url, options) => {
        browser.registrations.push({ url: String(url), options });
        if (registerError) {
            throw registerError;
        }
        if (onRegister) {
            return onRegister(String(url), options, browser);
        }
        return { installing: browser.worker(String(url)), waiting: null, active: null };
    };

    const define = (name, value) =>
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    define("navigator", serviceWorker ? { serviceWorker: container } : {});
    define("document", { location: { origin: ORIGIN, href: ORIGIN + "/mir/content/index.html" } });
    const log = (level) => (...args) => browser.logs.push({ level, args });
    define("console", { ...console, log: log("log"), warn: log("warn"), error: log("error") });
    return browser;
}

/** Resolves to "pending" if `promise` has not settled after the current tasks ran. */
async function stateOf(promise) {
    const pending = {};
    const result = await Promise.race([promise, new Promise((resolve) => setImmediate(() => resolve(pending)))]);
    return result === pending ? "pending" : result;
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

    describe("registration", () => {
        it("returns false if the browser has no service worker support", async () => {
            installBrowser({ serviceWorker: false });
            assert.equal(await registerMCRServiceWorker(), false);
        });

        it("registers the worker at the origin by default", async () => {
            const browser = installBrowser({ controller: ORIGIN + "/mcrServiceWorker.js" });
            await registerMCRServiceWorker();
            assert.deepEqual(browser.registrations, [
                { url: ORIGIN + "/mcrServiceWorker.js", options: { scope: ORIGIN + "/" } },
            ]);
        });

        for (const base of [ORIGIN + "/mir/", ORIGIN + "/mir"]) {
            it(`registers the worker with webApplicationBaseURL as scope (${base})`, async () => {
                const browser = installBrowser({ controller: ORIGIN + "/mir/mcrServiceWorker.js" });
                await registerMCRServiceWorker({ webApplicationBaseURL: base });
                assert.deepEqual(browser.registrations, [
                    { url: ORIGIN + "/mir/mcrServiceWorker.js", options: { scope: ORIGIN + "/mir/" } },
                ]);
            });
        }

        it("passes jwtResource and apiBaseURLs as absolute URLs in the script URL", async () => {
            const browser = installBrowser();
            registerMCRServiceWorker({
                webApplicationBaseURL: ORIGIN + "/mir/",
                jwtResource: "rsc/jwt/",
                apiBaseURLs: ["api/", "https://api.example.org/v2/"],
            });
            await new Promise((resolve) => setImmediate(resolve));

            const url = new URL(browser.registrations[0].url);
            assert.equal(url.pathname, "/mir/mcrServiceWorker.js");
            assert.equal(url.searchParams.get("jwtResource"), ORIGIN + "/mir/rsc/jwt/");
            assert.deepEqual(url.searchParams.getAll("api"), [ORIGIN + "/mir/api/", "https://api.example.org/v2/"]);
        });

        it("returns false at once for a page outside of webApplicationBaseURL", async () => {
            const browser = installBrowser(); // page is below /mir/
            assert.equal(await registerMCRServiceWorker({ webApplicationBaseURL: ORIGIN + "/other/" }), false);
            assert.deepEqual(browser.registrations, []);
            assert.equal(browser.logs.filter((l) => l.level === "warn").length, 1);
        });

        it("returns false and logs if the registration fails", async () => {
            const browser = installBrowser({ registerError: new TypeError("SecurityError") });
            assert.equal(await registerMCRServiceWorker(), false);
            assert.equal(browser.logs.filter((l) => l.level === "error").length, 1);
        });
    });

    describe("waiting for control", () => {
        const script = ORIGIN + "/mcrServiceWorker.js";

        it("resolves at once if the page is already controlled by the worker", async () => {
            const browser = installBrowser({ controller: script });
            assert.equal(await registerMCRServiceWorker(), true);
            assert.deepEqual(browser.messages, []);
        });

        it("does not wait for the update check if the page is already controlled", async () => {
            const browser = installBrowser({ controller: script, onRegister: () => new Promise(() => {}) });
            assert.equal(await stateOf(registerMCRServiceWorker()), true);
            assert.equal(browser.registrations.length, 1, "registers anyway, so that updates are found");
        });

        it("waits on the first visit until the new worker controls the page", async () => {
            const browser = installBrowser();
            const ready = registerMCRServiceWorker();

            assert.equal(await stateOf(ready), "pending");
            browser.takeControl(browser.worker(script));
            assert.equal(await ready, true);
        });

        it("asks the active worker to take control after a hard reload", async () => {
            const browser = installBrowser({
                onRegister: (url, options, b) => ({ installing: null, waiting: null, active: b.worker(url) }),
            });
            const ready = registerMCRServiceWorker();

            assert.equal(await stateOf(ready), "pending");
            assert.deepEqual(browser.messages, [{ to: script, data: { type: "claim" } }]);
            browser.takeControl(browser.worker(script));
            assert.equal(await ready, true);
        });

        it("waits for the worker with the current configuration, not an older one", async () => {
            const browser = installBrowser({
                controller: script,
                onRegister: (url, options, b) => ({ installing: b.worker(url), waiting: null, active: b.worker(script) }),
            });
            const ready = registerMCRServiceWorker({ jwtResource: "/rsc/jwt/" });

            assert.equal(await stateOf(ready), "pending");
            assert.deepEqual(browser.messages, [], "the old worker is not asked to take control");
            browser.takeControl(browser.worker(ORIGIN + "/unrelated.js"));
            assert.equal(await stateOf(ready), "pending");
            browser.takeControl(browser.worker(browser.registrations[0].url));
            assert.equal(await ready, true);
        });

        it("returns false and warns after the timeout", async () => {
            const browser = installBrowser();
            assert.equal(await registerMCRServiceWorker({ timeout: 10 }), false);
            assert.equal(browser.logs.filter((l) => l.level === "warn").length, 1);
        });

        it("includes a stalled registration in the timeout", async () => {
            // e.g. the request for the service worker script does not finish
            const browser = installBrowser({ onRegister: () => new Promise(() => {}) });
            const ready = registerMCRServiceWorker({ timeout: 10 });

            const timedOut = new Promise((resolve) => setTimeout(() => resolve("still pending"), 200));
            assert.equal(await Promise.race([ready, timedOut]), false);
            assert.equal(browser.logs.filter((l) => l.level === "warn").length, 1);
        });
    });

    describe("notifySessionChanged", () => {
        it("tells the controlling worker", () => {
            const browser = installBrowser({ controller: ORIGIN + "/mcrServiceWorker.js" });
            notifySessionChanged();
            assert.deepEqual(browser.messages, [
                { to: ORIGIN + "/mcrServiceWorker.js", data: { type: "session-changed" } },
            ]);
        });

        it("does nothing without a controlling worker", () => {
            installBrowser();
            assert.doesNotThrow(() => notifySessionChanged());
        });
    });

    describe("together with the worker", () => {
        // The page talks to a worker running in the harness: registering starts it from the
        // registered URL and scope, and its clients.claim() makes it the controller of the page.
        function browserWithWorker(server, { alreadyActive = false } = {}) {
            const workers = [];
            const browser = installBrowser({
                onRegister: async (url, options, b) => {
                    let sw;
                    const pageWorker = b.worker(url, (data) => sw.postMessage(data));
                    sw = startServiceWorker({
                        server,
                        scriptUrl: url,
                        scope: options.scope,
                        onClaim: () => b.takeControl(pageWorker),
                    });
                    workers.push(sw);
                    if (alreadyActive) {
                        // e.g. a hard reload: the worker is active, but does not control the page
                        return { installing: null, waiting: null, active: pageWorker };
                    }
                    // first visit: the worker installs and activates in the background
                    setImmediate(async () => {
                        await sw.install();
                        await sw.activate();
                    });
                    return { installing: pageWorker, waiting: null, active: null };
                },
            });
            return { browser, workers };
        }

        it("authenticates the first REST API request of a page on its first visit", async () => {
            const server = new FakeMyCoRe({ contextPath: "/mir/" });
            const { workers } = browserWithWorker(server);

            assert.equal(await registerMCRServiceWorker({ webApplicationBaseURL: server.scope }), true);
            const response = await workers[0].fetch(server.apiUrl("v2/objects")).response;
            assert.equal((await response.json()).user, "editor");
        });

        it("controls the page again after a hard reload", async () => {
            const server = new FakeMyCoRe({ contextPath: "/mir/" });
            browserWithWorker(server, { alreadyActive: true });
            assert.equal(await registerMCRServiceWorker({ webApplicationBaseURL: server.scope }), true);
        });

        it("keeps the configuration when the browser restarts the worker", async () => {
            const server = new FakeMyCoRe({ apiPaths: ["rest/"] });
            const { browser } = browserWithWorker(server);
            await registerMCRServiceWorker({ apiBaseURLs: [server.scope + "rest/"] });

            const restarted = startServiceWorker({ server, scriptUrl: browser.registrations[0].url });
            const response = await restarted.fetch(server.apiUrl("objects")).response;
            assert.equal((await response.json()).user, "editor");
        });

        it("uses a new token after notifySessionChanged()", async () => {
            const server = new FakeMyCoRe();
            const { workers } = browserWithWorker(server);
            await registerMCRServiceWorker();
            await workers[0].fetch(server.apiUrl("v2/objects")).response;

            server.sessionUser = "admin";
            notifySessionChanged();
            const response = await workers[0].fetch(server.apiUrl("v2/admin/settings")).response;
            assert.equal((await response.json()).user, "admin");
        });
    });
});
