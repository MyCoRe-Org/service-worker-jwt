// MyCoRe service worker: adds a JSON Web Token from the user's MyCoRe session to requests
// to the REST API, so that pages, Vue apps and even <img> elements can use the API
// without handling tokens themselves.
//
// Configuration comes from the registration, so that it survives the browser stopping and
// restarting the worker at any time:
//  - scope                   base URL of the web application
//  - ?jwtResource=<url>      token resource, default: <scope>rsc/jwt/
//  - ?api=<url> (repeatable) base URLs of the REST API, default: <scope>api/
// Nothing in the configuration is secret; the token is obtained with the session cookie.
//
// Messages from pages:
//  - {type: "claim"}            take control of uncontrolled pages (e.g. after a hard reload)
//  - {type: "session-changed"}  login, logout or step-up happened: drop the current token

const RENEW_BEFORE_EXPIRY_MS = 30_000;
const RENEWAL_ERRORS = ["invalid_token", "insufficient_user_authentication"];

const config = readConfiguration();

/** Current token: {type, value, expiresAt} or undefined. */
let token;
/** Pending token request, shared by all requests waiting for it. */
let tokenRequest = null;
/** Incremented whenever the session changes; token requests of an older session are discarded. */
let sessionGeneration = 0;
/** Incremented with every token request. */
let tokenRequestCount = 0;
/** Whether a token was requested for the current session (and none may exist, e.g. for guests). */
let tokenRequested = false;

self.addEventListener("install", () => {
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
    switch (event.data && event.data.type) {
        case "claim":
            event.waitUntil(self.clients.claim());
            break;
        case "session-changed":
            sessionGeneration++;
            token = undefined;
            tokenRequest = null;
            tokenRequested = false;
            break;
    }
});

self.addEventListener("fetch", (event) => {
    const request = event.request;
    // Requests with credentials of their own (e.g. a personal access token) stay as they are.
    if (request.headers.has("Authorization") || !isApiRequest(request.url)) {
        return;
    }
    event.respondWith(fetchWithToken(request));
});

function readConfiguration() {
    const params = new URL(self.location.href).searchParams;
    const scope = self.registration.scope;
    const apiBaseURLs = params.getAll("api").map((url) => withTrailingSlash(new URL(url, scope).href));
    return {
        jwtResource: new URL(params.get("jwtResource") || "rsc/jwt/", scope).href,
        apiBaseURLs: apiBaseURLs.length > 0 ? apiBaseURLs : [new URL("api/", scope).href],
    };
}

function withTrailingSlash(url) {
    return url.endsWith("/") ? url : url + "/";
}

function isApiRequest(url) {
    return config.apiBaseURLs.some((base) => url.startsWith(base));
}

async function fetchWithToken(request) {
    const requestsBefore = tokenRequestCount;
    const usedToken = await currentToken();
    // The body can be read only once; keep a copy for a retry.
    const retryRequest = request.clone();
    const response = await send(request, usedToken);
    if (!needsNewToken(response, usedToken)) {
        return response;
    }
    const newToken = await renewToken(usedToken, requestsBefore);
    if (!newToken || (usedToken && newToken.value === usedToken.value)) {
        return response;
    }
    return send(retryRequest, newToken);
}

function send(request, usedToken) {
    if (!usedToken) {
        return fetch(request);
    }
    const headers = new Headers(request.headers);
    headers.set("Authorization", usedToken.type + " " + usedToken.value);
    headers.set("X-Requested-With", "ServiceWorker");
    // A "no-cors" request (e.g. from <img>) cannot carry an Authorization header, and "navigate"
    // cannot be used for a new request.
    const mode = request.mode === "same-origin" ? "same-origin" : "cors";
    return fetch(new Request(request, { headers, mode }));
}

/**
 * Without a token, a 401 may mean that the user has logged in since. With a token, only an
 * invalid token or a too low authentication level of the token (RFC 9470) is worth a new token:
 * the session may have been renewed or stepped up in the meantime.
 */
function needsNewToken(response, usedToken) {
    if (!usedToken) {
        return response.status === 401;
    }
    if (response.status !== 401 && response.status !== 403) {
        return false;
    }
    const challenge = response.headers.get("WWW-Authenticate") || "";
    return RENEWAL_ERRORS.some((error) => challenge.includes(`error="${error}"`));
}

/** The token to use for a new request; requests one if there is none yet. */
function currentToken() {
    if (token && !expiresSoon(token)) {
        return Promise.resolve(token);
    }
    if (tokenRequest) {
        return tokenRequest;
    }
    if (token || !tokenRequested) {
        return requestToken();
    }
    return Promise.resolve(undefined); // known to get no token, e.g. a guest
}

/**
 * A token to replace `usedToken`. If another request has already replaced it, or a token request
 * was made since the request started, its result is used instead of asking again.
 */
function renewToken(usedToken, requestsBefore) {
    if (token && token !== usedToken) {
        return Promise.resolve(token);
    }
    if (tokenRequest) {
        return tokenRequest;
    }
    if (!usedToken && tokenRequestCount > requestsBefore) {
        return Promise.resolve(token);
    }
    return requestToken();
}

function requestToken() {
    const generation = sessionGeneration;
    tokenRequestCount++;
    tokenRequested = true;
    const request = (async () => {
        const result = await loadToken();
        if (generation !== sessionGeneration) {
            // The session changed meanwhile: requests waiting for this token are sent after the
            // change, so they get a token of the current session instead.
            return currentToken();
        }
        token = result;
        return result;
    })().finally(() => {
        if (tokenRequest === request) {
            tokenRequest = null;
        }
    });
    tokenRequest = request;
    return request;
}

async function loadToken() {
    try {
        const response = await fetch(config.jwtResource, { cache: "no-store" });
        if (!response.ok) {
            return undefined;
        }
        const body = await response.json();
        if (!body.login_success || !body.access_token) {
            return undefined;
        }
        return {
            type: body.token_type || "Bearer",
            value: body.access_token,
            expiresAt: expiryOf(body),
        };
    } catch (error) {
        console.error("MCR Service Worker: cannot get token from", config.jwtResource, error);
        return undefined;
    }
}

/** Expiry time in ms from expires_in, or from the exp claim of a JWT; undefined if it has none. */
function expiryOf(body) {
    if (typeof body.expires_in === "number") {
        return Date.now() + body.expires_in * 1000;
    }
    try {
        const payload = body.access_token.split(".")[1];
        const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
        return typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
    } catch {
        return undefined;
    }
}

function expiresSoon(candidate) {
    return candidate.expiresAt !== undefined && candidate.expiresAt - Date.now() < RENEW_BEFORE_EXPIRY_MS;
}
