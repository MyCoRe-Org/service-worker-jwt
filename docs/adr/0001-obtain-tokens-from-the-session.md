---
status: accepted
date: 2026-12-11
---

# Obtain tokens only from the MyCoRe session

The service worker used to accept `jwtAuth`, Basic credentials sent with the token request, for pages outside of MyCoRe. That kept a password in the browser, and a password proves a single factor at best. MyCoRe is going to restrict Basic authentication to configured IP addresses and networks, meant for scripts and servers with known addresses. A web application runs in browsers at arbitrary addresses, so Basic is no longer an option for it. We will obtain tokens only from the token resource (`rsc/jwt/`) with the session cookie and configure no credentials in the browser. This is the token-mediating backend pattern: the session decides who the user is and which level was reached, the service worker only attaches the resulting token to REST API requests.

## Consequences

- Every way of logging in to MyCoRe works (local account, Shibboleth, CAS, passkeys), and the token carries the level the session reached.
- A token lives no longer than its session, as MyCoRe checks the session behind it on every request.
- Guests and sessions without REST access get no token; their requests go out without one.
- Requests that bring credentials of their own, such as personal access tokens of scripts, are not touched.
- A single-page application on another origin cannot use the session cookie. Supporting it needs a different token source, e.g. a token obtained by the application with Authorization Code and PKCE; this is not decided yet.
