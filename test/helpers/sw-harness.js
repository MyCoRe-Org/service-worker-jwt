// Runs src/mcrServiceWorker.js in an isolated vm context that mimics the parts of a
// ServiceWorkerGlobalScope the worker relies on. Each call to startServiceWorker() is a
// fresh worker instance, so calling it again with the same server simulates the browser
// terminating an idle worker and starting it again.
//
// FetchEvent semantics that matter for correctness are enforced:
//  - respondWith() must be called synchronously while the event is dispatched; a later call
//    throws InvalidStateError (exactly like browsers do).
//  - If respondWith() was not called during dispatch, the browser performs the request itself
//    ("not intercepted"), which here means it goes to the fake server unchanged.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SCRIPT_PATH = fileURLToPath(new URL("../../src/mcrServiceWorker.js", import.meta.url));
const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, "utf8");

// Browsers allow only CORS-safelisted request headers on "no-cors" requests (e.g. from <img>) and
// silently drop all others, Authorization included. Node does not, so the worker gets this Request.
const NO_CORS_HEADERS = new Set(["accept", "accept-language", "content-language", "content-type", "range"]);
class BrowserRequest extends Request {
    constructor(input, init) {
        super(input, init);
        if (this.mode === "no-cors") {
            for (const name of [...this.headers.keys()]) {
                if (!NO_CORS_HEADERS.has(name)) {
                    this.headers.delete(name);
                }
            }
        }
    }
}

/**
 * @param {object} options
 * @param {FakeMyCoRe} options.server  network the worker talks to
 * @param {string} [options.scriptUrl] URL the worker was registered with, including query parameters
 * @param {string} [options.scope]     registration scope, by default the directory of the script
 * @param {Function} [options.onClaim] called when the worker calls clients.claim()
 */
export function startServiceWorker({ server, scriptUrl = server.scriptUrl, scope, onClaim = () => {} }) {
    const location = new URL(scriptUrl);
    const listeners = new Map();
    const pending = new Set();
    const logs = [];
    const listenerErrors = [];
    let skipWaitingCalled = false;
    let clientsClaimCalled = false;

    const track = (promise) => {
        const tracked = Promise.resolve(promise).finally(() => pending.delete(tracked));
        tracked.catch(() => {});
        pending.add(tracked);
        return promise;
    };

    const log = (level) => (...args) => logs.push({ level, args });

    const sandbox = {
        console: { log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
        location,
        fetch: (input, init) => {
            const request = typeof input === "string" || input instanceof URL
                ? new Request(new URL(input, location), init)
                : init === undefined ? input : new Request(input, init);
            return track(server.fetch(request));
        },
        Request: BrowserRequest,
        Response,
        Headers,
        URL,
        URLSearchParams,
        DOMException,
        atob,
        btoa,
        structuredClone,
        setTimeout,
        clearTimeout,
        addEventListener(type, listener) {
            if (!listeners.has(type)) {
                listeners.set(type, []);
            }
            listeners.get(type).push(listener);
        },
        removeEventListener(type, listener) {
            const list = listeners.get(type) || [];
            const index = list.indexOf(listener);
            if (index >= 0) {
                list.splice(index, 1);
            }
        },
        skipWaiting() {
            skipWaitingCalled = true;
            return Promise.resolve();
        },
        clients: {
            claim() {
                clientsClaimCalled = true;
                onClaim();
                return Promise.resolve();
            },
            matchAll: () => Promise.resolve([]),
        },
        registration: { scope: new URL(scope ?? ".", location).href },
    };
    sandbox.self = sandbox;
    vm.createContext(sandbox);

    const dispatch = (type, event) => {
        for (const listener of listeners.get(type) || []) {
            try {
                const result = listener.call(sandbox, event);
                if (result && typeof result.then === "function") {
                    track(result.catch((error) => listenerErrors.push(error)));
                }
            } catch (error) {
                listenerErrors.push(error);
            }
        }
    };

    vm.runInContext(SCRIPT_SOURCE, sandbox, { filename: SCRIPT_PATH });

    return {
        logs,
        listenerErrors,
        get skipWaitingCalled() {
            return skipWaitingCalled;
        },
        get clientsClaimCalled() {
            return clientsClaimCalled;
        },

        install() {
            const waits = [];
            dispatch("install", { waitUntil: (p) => waits.push(track(p)) });
            return Promise.all(waits);
        },

        activate() {
            const waits = [];
            dispatch("activate", { waitUntil: (p) => waits.push(track(p)) });
            return Promise.all(waits);
        },

        /** Delivers a message from a page; data is structured-cloned like postMessage does. */
        postMessage(data) {
            dispatch("message", {
                data: structuredClone(data),
                origin: location.origin,
                source: null,
                waitUntil: (p) => track(p),
            });
        },

        /**
         * Simulates the page issuing a request.
         * @returns {{intercepted: boolean, response: Promise<Response>}}
         */
        fetch(input, init) {
            const request = input instanceof Request
                ? input
                : new Request(new URL(input, location), init);
            let responsePromise = null;
            let dispatching = true;
            const event = {
                type: "fetch",
                request,
                clientId: "",
                resultingClientId: "",
                respondWith(response) {
                    if (!dispatching) {
                        // The browser ignores this response; a rejection of it would only show up as
                        // "Uncaught (in promise)" in the worker console. Record it instead of letting it
                        // surface as an unhandled rejection in whichever test happens to be running.
                        Promise.resolve(response).catch((error) => listenerErrors.push(error));
                        throw new DOMException(
                            "Failed to execute 'respondWith' on 'FetchEvent': The event handler is already finished.",
                            "InvalidStateError",
                        );
                    }
                    if (responsePromise) {
                        throw new DOMException("respondWith() was already called.", "InvalidStateError");
                    }
                    responsePromise = Promise.resolve(response).then((r) => {
                        if (!(r instanceof Response)) {
                            throw new TypeError("respondWith() resolved with a non-Response value");
                        }
                        return r;
                    });
                },
                waitUntil(p) {
                    track(p);
                },
            };
            dispatch("fetch", event);
            dispatching = false;

            if (responsePromise) {
                return { intercepted: true, response: track(responsePromise) };
            }
            return { intercepted: false, response: track(server.fetch(request)) };
        },

        /** Waits until no request or listener of this worker is in flight any more. */
        async settle() {
            for (let idle = 0, rounds = 0; idle < 3; rounds++) {
                if (rounds > 1000) {
                    throw new Error("settle(): worker did not become idle");
                }
                await new Promise((resolve) => setImmediate(resolve));
                if (pending.size > 0) {
                    idle = 0;
                    await Promise.allSettled([...pending]);
                } else {
                    idle++;
                }
            }
        },
    };
}

/** Starts a worker, runs install/activate and waits until its start-up work is done. */
export async function startActiveServiceWorker(options) {
    const sw = startServiceWorker(options);
    await sw.install();
    await sw.activate();
    await sw.settle();
    return sw;
}
