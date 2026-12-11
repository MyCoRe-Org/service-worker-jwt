# MCR Service Worker JWT

A service worker for the MyCoRe REST API. It adds a JSON Web Token from the user's MyCoRe session to every request to
the REST API, so that pages, Vue apps and even `<img>` elements can use the API without handling tokens themselves.

The token comes from the token resource (`rsc/jwt/`) with the session cookie. It therefore works with every way of
logging in to MyCoRe (local account, Shibboleth, CAS, …) and carries the authentication level the session reached.
No credentials are configured in the browser.

## Usage

Serve `src/mcrServiceWorker.js` as `mcrServiceWorker.js` directly below the base URL of the application and register
it before the first request to the REST API:

```javascript
import { registerMCRServiceWorker } from "@mycore-org/service-worker-jwt";

const controlled = await registerMCRServiceWorker({ webApplicationBaseURL });
// only now: start the app, send REST API requests
```

The promise resolves once the service worker controls the page. Requests sent earlier bypass it and go out without
token. This also covers the first visit, when the service worker is installed while the page is already open, and
hard reloads, which bypass service workers. It resolves to `false` if service workers are unavailable, registration
failed or the page was not controlled within the timeout; requests then go out without token.

### Options

| Option                  | Default                             | Description                                               |
|-------------------------|-------------------------------------|-----------------------------------------------------------|
| `webApplicationBaseURL` | origin of the page                  | Base URL of the application, scope of the service worker  |
| `jwtResource`           | `<webApplicationBaseURL>rsc/jwt/`   | Token resource                                            |
| `apiBaseURLs`           | `[<webApplicationBaseURL>api/]`     | Base URLs of the REST API; only these requests get tokens |
| `timeout`               | `10000`                             | ms to wait for control of the page                        |

The options become query parameters of the service worker URL. The browser keeps them with the registration, so they
survive the browser stopping and restarting the service worker. None of them is secret.

### Session changes

After a login, logout or step-up within the page (without loading a new page), tell the service worker to use a new
token:

```javascript
import { notifySessionChanged } from "@mycore-org/service-worker-jwt";

notifySessionChanged();
```

## Behaviour

- Only requests below `apiBaseURLs` get a token. Requests that already carry an `Authorization` header, e.g. with a
  personal access token, are left as they are.
- The first REST API request fetches the token; concurrent requests wait for the same token request. A token with
  `expires_in` or an `exp` claim is renewed 30 s before it expires.
- On `401` with `error="invalid_token"` the service worker fetches a new token once and retries the request, request
  body included. Without a token, a `401` leads to one attempt to get a token, as the user may have logged in since.
- On `error="insufficient_user_authentication"` (RFC 9470) it fetches a new token once, as the session may have been
  stepped up meanwhile. If the level is still too low, the response goes to the page unchanged, with its
  `acr_values`, so that the page can start a stronger login.
- If the token resource refuses a token, e.g. for guests or a restricted session, requests go out without token.

## Design decisions

- [ADR-0001: Obtain tokens only from the MyCoRe session](docs/adr/0001-obtain-tokens-from-the-session.md)
- [ADR-0002: Configure the worker through its registration](docs/adr/0002-configure-through-the-registration.md)
- [ADR-0003: Let the page wait for control instead of reloading](docs/adr/0003-wait-for-control-instead-of-reloading.md)

## Development

The project uses Yarn in the version given by `packageManager` in `package.json`, provided by
[Corepack](https://github.com/nodejs/corepack). Enable it once with `corepack enable`; Node.js 25 and newer no longer
ship Corepack, install it first with `npm install --global corepack`.

Run the tests with `yarn test` (Node.js 22 or newer, no dependencies needed). CI runs them on every push to `main` and
on pull requests, using the shared [`node-build.yml`](https://github.com/MyCoRe-Org/github-workflows/blob/main/docs/node-build.md)
workflow.

The tests run `src/mcrServiceWorker.js` in a simulated service worker scope (`test/helpers/sw-harness.js`) against an
in-memory MyCoRe server (`test/helpers/fake-mycore.js`). The server mirrors `MCRJWTResource` and `MCRSessionFilter`,
extended by the authentication levels planned for MyCoRe: restricted sessions without REST access and step-up
challenges for a too low level.
