// In-memory stand-in for a MyCoRe application, modelled on the server code in
// mycore-base (MCRJWTResource, MCRJWTUtil) and mycore-restapi (MCRSessionFilter):
//
//  - GET {contextPath}rsc/jwt/
//      * no MyCoRe session -> 403 {login_success:false, error:"login_failed", ...}
//      * session           -> 200 {login_success:true, access_token, token_type:"Bearer"}
//    Tokens carry no expiry; they are valid as long as the session they belong to.
//  - {contextPath}api/...
//      * invalid Bearer token -> 401, WWW-Authenticate: Bearer realm="REST API", error="invalid_token", ...
//      * guest on a protected resource -> 401, WWW-Authenticate: Basic realm="REST API"
//        (MCRSessionFilter turns the 403 for guests into a 401)
//      * authenticated user without permission -> 403
//  - any other origin is treated as a third-party server that answers 200.

const REALM = 'realm="REST API"';

export class FakeMyCoRe {
    constructor({
        origin = "https://repo.example.org",
        contextPath = "/",
        apiPaths = ["api/"],
        sessionUser = "editor",
        basicUsers = {},
        maxRequests = 200,
    } = {}) {
        this.origin = origin;
        this.contextPath = contextPath;
        this.apiPaths = apiPaths;
        /** User of the browser's MyCoRe session, or null if there is no session. */
        this.sessionUser = sessionUser;
        /** username -> password, accepted as Basic credentials. */
        this.basicUsers = basicUsers;
        /** Safety net: fail every request once this many have been made (stops retry loops). */
        this.maxRequests = maxRequests;
        /** When true, every Bearer token is rejected as invalid. */
        this.rejectAllTokens = false;

        this.requests = [];
        this.tokens = new Map();
        this.tokenCounter = 0;
        this.jwtGate = null;
        this.responseHolds = [];
    }

    get jwtUrl() {
        return this.origin + this.contextPath + "rsc/jwt/";
    }

    apiUrl(path) {
        return this.origin + this.contextPath + this.apiPaths[0] + path;
    }

    get jwtRequests() {
        return this.requests.filter((r) => r.kind === "jwt");
    }

    get apiRequests() {
        return this.requests.filter((r) => r.kind === "api");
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
                response = this.#handleJwt(record);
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

    #basicUser(authorization) {
        if (!authorization || !authorization.startsWith("Basic ")) {
            return undefined;
        }
        let decoded;
        try {
            decoded = atob(authorization.slice("Basic ".length).trim());
        } catch {
            return null;
        }
        const [user, password] = decoded.split(":");
        return this.basicUsers[user] !== undefined && this.basicUsers[user] === password ? user : null;
    }

    #handleJwt(record) {
        const user = this.#basicUser(record.headers.authorization) || this.sessionUser;
        if (!user) {
            return Response.json(
                {
                    login_success: false,
                    error: "login_failed",
                    error_description: "No active MyCoRe session found.",
                },
                { status: 403 },
            );
        }
        const token = `token-${++this.tokenCounter}-${user}`;
        this.tokens.set(token, user);
        return Response.json(
            { login_success: true, access_token: token, token_type: "Bearer" },
            { status: 200, headers: { Authorization: "Bearer " + token } },
        );
    }

    #handleApi(url, record) {
        const authorization = record.headers.authorization;
        let user = null;
        if (authorization && authorization.startsWith("Bearer ")) {
            const token = authorization.slice("Bearer ".length).trim();
            if (this.rejectAllTokens || !this.tokens.has(token)) {
                return new Response(null, {
                    status: 401,
                    headers: {
                        "WWW-Authenticate":
                            `Bearer ${REALM}, error="invalid_token", error_description="MCRSession is invalid."`,
                    },
                });
            }
            user = this.tokens.get(token);
        } else if (authorization && authorization.startsWith("Basic ")) {
            user = this.#basicUser(authorization);
            if (!user) {
                return new Response(null, {
                    status: 401,
                    headers: {
                        "WWW-Authenticate":
                            `Basic ${REALM}, error="invalid_login", error_description="Wrong login or password."`,
                    },
                });
            }
        }

        const isPublic = url.pathname.includes("/public/");
        const isAdminOnly = url.pathname.includes("/admin/");
        if (!user && !isPublic) {
            return new Response(null, { status: 401, headers: { "WWW-Authenticate": `Basic ${REALM}` } });
        }
        if (isAdminOnly && user !== "admin") {
            return new Response(null, { status: 403 });
        }
        return Response.json({ user: user || "guest", method: record.method, body: record.body });
    }
}
