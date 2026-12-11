// In-memory stand-in for a MyCoRe application, modelled on the server code in
// mycore-base (MCRJWTResource, MCRJWTUtil) and mycore-restapi (MCRSessionFilter), extended by
// the authentication levels proposed in "MyCoRe befestigen" (MyCoRe-Entwicklertreffen 2026):
//
//  - GET {contextPath}rsc/jwt/
//      * no MyCoRe session, or a restricted (recovery) session
//                       -> 403 {login_success:false, error:"login_failed", ...}
//      * session        -> 200 {login_success:true, access_token, token_type:"Bearer"[, expires_in]}
//    A token carries the authentication level of the session at the time it was issued.
//  - {contextPath}api/...
//      * invalid Bearer token -> 401, WWW-Authenticate: Bearer realm="REST API", error="invalid_token", ...
//      * guest on a protected resource -> 401, WWW-Authenticate: Basic realm="REST API"
//        (MCRSessionFilter turns the 403 for guests into a 401)
//      * authenticated user without permission ("/admin/" for anyone but admin) -> 403
//      * token with too low a level ("/stepup/" needs level 3, phishing-resistant MFA)
//        -> 401, WWW-Authenticate: Bearer ..., error="insufficient_user_authentication" (RFC 9470)
//  - any other origin is treated as a third-party server that answers 200.

const REALM = 'realm="REST API"';
const PHR = "https://refeds.org/profile/mfa/phr";

export class FakeMyCoRe {
    constructor({
        origin = "https://repo.example.org",
        contextPath = "/",
        apiPaths = ["api/"],
        sessionUser = "editor",
        sessionLevel = 1,
        tokenExpiresIn,
        maxRequests = 200,
    } = {}) {
        this.origin = origin;
        this.contextPath = contextPath;
        this.apiPaths = apiPaths;
        /** User of the browser's MyCoRe session, or null if there is no session. */
        this.sessionUser = sessionUser;
        /** Authentication level reached by the session: 1 single factor, 2 MFA, 3 phishing-resistant MFA. */
        this.sessionLevel = sessionLevel;
        /** A recovery session: it exists, but must not be used for REST (no token is issued). */
        this.sessionRestricted = false;
        /** When set, token responses carry expires_in with this value (seconds). */
        this.tokenExpiresIn = tokenExpiresIn;
        /** Safety net: fail every request once this many have been made (stops retry loops). */
        this.maxRequests = maxRequests;
        /** When true, every Bearer token is rejected as invalid. */
        this.rejectAllTokens = false;

        this.requests = [];
        /** token -> {user, level} */
        this.tokens = new Map();
        this.tokenCounter = 0;
        this.jwtGate = null;
        this.responseHolds = [];
    }

    get scope() {
        return this.origin + this.contextPath;
    }

    get scriptUrl() {
        return this.scope + "mcrServiceWorker.js";
    }

    get jwtUrl() {
        return this.scope + "rsc/jwt/";
    }

    apiUrl(path) {
        return this.scope + this.apiPaths[0] + path;
    }

    get jwtRequests() {
        return this.requests.filter((r) => r.kind === "jwt");
    }

    get apiRequests() {
        return this.requests.filter((r) => r.kind === "api");
    }

    /** Registers a credential that is not obtained via /rsc/jwt, e.g. a personal access token. */
    addToken(token, user, level = 1) {
        this.tokens.set(token, { user, level });
    }

    /** Simulates the session ending (logout, timeout, server restart): all issued tokens become invalid. */
    invalidateAllTokens() {
        this.tokens.clear();
    }

    /** Holds back all JWT responses until the returned function is called. */
    holdJwtResponses() {
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        this.jwtGate = gate;
        return () => {
            if (this.jwtGate === gate) {
                this.jwtGate = null;
            }
            release();
        };
    }

    /**
     * Holds back the response to the next request matching `predicate` until the returned
     * function is called. The response is computed when the request arrives.
     */
    holdNextResponse(predicate) {
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        this.responseHolds.push({ predicate, gate });
        return release;
    }

    /** Network entry point, used like `fetch`. */
    async fetch(input, init) {
        const request = input instanceof Request && init === undefined ? input : new Request(input, init);
        const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
        const url = new URL(request.url);
        const record = {
            url: request.url,
            method: request.method,
            headers: Object.fromEntries(request.headers.entries()),
            body,
            kind: this.#classify(url),
        };
        this.requests.push(record);

        // Simulate network latency so that concurrent requests can interleave.
        await new Promise((resolve) => setImmediate(resolve));

        if (this.requests.length > this.maxRequests) {
            throw new TypeError(`FakeMyCoRe: more than ${this.maxRequests} requests, aborting`);
        }

        let response;
        switch (record.kind) {
            case "jwt":
                response = this.#handleJwt();
                if (this.jwtGate) {
                    await this.jwtGate;
                }
                break;
            case "api":
                response = this.#handleApi(url, record);
                break;
            case "third-party":
                response = new Response("third-party", { status: 200 });
                break;
            default:
                response = new Response("Not Found", { status: 404 });
        }

        const holdIndex = this.responseHolds.findIndex((h) => h.predicate(record));
        if (holdIndex >= 0) {
            const [hold] = this.responseHolds.splice(holdIndex, 1);
            await hold.gate;
        }
        return response;
    }

    #classify(url) {
        if (url.origin !== this.origin) {
            return "third-party";
        }
        const path = url.pathname;
        if (path === this.contextPath + "rsc/jwt/" || path === this.contextPath + "rsc/jwt") {
            return "jwt";
        }
        if (this.apiPaths.some((p) => path.startsWith(this.contextPath + p))) {
            return "api";
        }
        return "other";
    }

    #handleJwt() {
        if (!this.sessionUser || this.sessionRestricted) {
            return Response.json(
                {
                    login_success: false,
                    error: "login_failed",
                    error_description: this.sessionUser ? "Session is restricted." : "No active MyCoRe session found.",
                },
                { status: 403 },
            );
        }
        const token = `token-${++this.tokenCounter}-${this.sessionUser}-L${this.sessionLevel}`;
        this.addToken(token, this.sessionUser, this.sessionLevel);
        const body = { login_success: true, access_token: token, token_type: "Bearer" };
        if (this.tokenExpiresIn !== undefined) {
            body.expires_in = this.tokenExpiresIn;
        }
        return Response.json(body, { status: 200, headers: { Authorization: "Bearer " + token } });
    }

    #handleApi(url, record) {
        const authorization = record.headers.authorization;
        let principal = null;
        if (authorization && authorization.startsWith("Bearer ")) {
            const token = authorization.slice("Bearer ".length).trim();
            if (this.rejectAllTokens || !this.tokens.has(token)) {
                return bearerChallenge('error="invalid_token", error_description="MCRSession is invalid."');
            }
            principal = this.tokens.get(token);
        }

        const isPublic = url.pathname.includes("/public/");
        if (!principal && !isPublic) {
            return new Response(null, { status: 401, headers: { "WWW-Authenticate": `Basic ${REALM}` } });
        }
        if (principal && url.pathname.includes("/stepup/") && principal.level < 3) {
            return bearerChallenge(
                `error="insufficient_user_authentication", error_description="A stronger login is required.", acr_values="${PHR}"`,
            );
        }
        if (url.pathname.includes("/admin/") && principal?.user !== "admin") {
            return new Response(null, { status: 403 });
        }
        return Response.json({ user: principal?.user || "guest", method: record.method, body: record.body });
    }
}

function bearerChallenge(attributes) {
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": `Bearer ${REALM}, ${attributes}` } });
}
