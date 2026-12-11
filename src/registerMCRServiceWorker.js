const SCRIPT_NAME = "mcrServiceWorker.js";

/**
 * Registers the MyCoRe service worker and waits until it controls the current page.
 *
 * Await the returned promise before the first request to the REST API: requests made earlier
 * bypass the service worker and are sent without token.
 *
 * @param {object} [options]
 * @param {string} [options.webApplicationBaseURL] base URL of the application, scope of the worker;
 *        default: the origin of the page
 * @param {string} [options.jwtResource] token resource; default: <webApplicationBaseURL>rsc/jwt/
 * @param {string[]} [options.apiBaseURLs] base URLs of the REST API whose requests get the token;
 *        default: [<webApplicationBaseURL>api/]
 * @param {number} [options.timeout] ms to wait for the worker before giving up; default: 10000
 * @returns {Promise<boolean>} true once the page is controlled by the worker, false if service
 *          workers are unavailable, registration failed or the timeout passed
 */
export async function registerMCRServiceWorker(options = {}) {
    if (!("serviceWorker" in navigator)) {
        return false;
    }
    const container = navigator.serviceWorker;
    const baseURL = new URL(withTrailingSlash(options.webApplicationBaseURL || document.location.origin + "/"),
        document.location.href);
    if (!document.location.href.startsWith(baseURL.href)) {
        console.warn("MCR Service Worker: page", document.location.href, "is outside of its scope", baseURL.href);
        return false;
    }
    const scriptURL = new URL(SCRIPT_NAME, baseURL);
    if (options.jwtResource) {
        scriptURL.searchParams.set("jwtResource", new URL(options.jwtResource, baseURL).href);
    }
    for (const apiBaseURL of options.apiBaseURLs || []) {
        scriptURL.searchParams.append("api", new URL(apiBaseURL, baseURL).href);
    }

    const isControlled = () => container.controller?.scriptURL === scriptURL.href;
    let stopWaiting;
    const controlled = new Promise((resolve) => {
        const onControllerChange = () => {
            if (isControlled()) {
                stopWaiting(true);
            }
        };
        stopWaiting = (result) => {
            container.removeEventListener("controllerchange", onControllerChange);
            resolve(result);
        };
        container.addEventListener("controllerchange", onControllerChange);
    });

    // The timeout covers the registration too: fetching the script may stall.
    const timeout = options.timeout ?? 10000;
    const timer = setTimeout(() => {
        console.warn("MCR Service Worker: page not controlled after", timeout, "ms");
        stopWaiting(false);
    }, timeout);
    if (isControlled()) {
        // Registering again only checks for an update, the page need not wait for that.
        stopWaiting(true);
    }
    (async () => {
        let registration;
        try {
            registration = await container.register(scriptURL.href, { scope: baseURL.href });
        } catch (error) {
            console.error("MCR Service Worker: registration failed", error);
            stopWaiting(false);
            return;
        }
        if (isControlled()) {
            stopWaiting(true);
            return;
        }
        // A worker that is still installing takes control on activation. An active worker does
        // not control this page after a hard reload (which bypasses service workers), so ask it to.
        if (registration.active?.scriptURL === scriptURL.href) {
            registration.active.postMessage({ type: "claim" });
        }
    })();

    const result = await controlled;
    clearTimeout(timer);
    return result;
}

/**
 * Tells the service worker that the session changed (login, logout, step-up), so that it
 * fetches a new token for the next request.
 */
export function notifySessionChanged() {
    navigator.serviceWorker?.controller?.postMessage({ type: "session-changed" });
}

function withTrailingSlash(url) {
    return url.endsWith("/") ? url : url + "/";
}
