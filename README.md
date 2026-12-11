# MCR Server Worker JWT

A simple Service Worker to communicate with the MyCoRe REST-API. The Service Worker appends a JWT to every request to
the MyCoRe REST-API and renews it if necessary.
## Usage

### registerMCRServiceWorker

**Code:**
``` javascript
import {registerMCRServiceWorker} from "registerMCRServiceWorker.js";

registerMCRServiceWorker({
    jwtResource: webApplicationBaseURL + "rsc/jwt/",
    webApplicationBaseURL: webApplicationBaseURL,
});

```

## Optional Custom Parameters



| Parameter | Format                                        | Description                                                                                                                              | Default Value                                  |
| --------- |-----------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------|
| `jwtResource` | String | URL of the JWT Resource                                                                                                                  | `/rsc/jwt/`|
| `webApplicationBaseURL` | String | Base URL of the Application                                                                                                              | `document.location.origin`|
| `apiUrlPattern` | RegEx | RegEx Pattern of the REST-API, the Service Worker will only intercept requests that match                                                | `/(http[s]?:\/\/)?([^\/\s]+\/)(.*)\/api\/(.*)/`|
| `jwtAuth` | String | Basic Authentification, to recive the JWT. Leave empty if Service Worker runs inside of MyCoRe. <br/>`Basic {base64(username:password)}` | none |

## Development

The project uses Yarn in the version given by `packageManager` in `package.json`, provided by
[Corepack](https://github.com/nodejs/corepack). Enable it once with `corepack enable`; Node.js 25 and newer no longer
ship Corepack, install it first with `npm install --global corepack`.

Run the tests with `yarn test` (Node.js 22 or newer, no dependencies needed). CI runs them on every push to `main` and on pull requests, using the shared [`node-build.yml`](https://github.com/MyCoRe-Org/github-workflows/blob/main/docs/node-build.md) workflow.

The tests run `src/mcrServiceWorker.js` in a simulated service worker scope (`test/helpers/sw-harness.js`)
against an in-memory MyCoRe server (`test/helpers/fake-mycore.js`) that mirrors `MCRJWTResource` and
`MCRSessionFilter`. Tests marked with `knownBug(...)` describe intended behaviour that the current
implementation does not meet yet; they are reported as TODO and do not fail the run. Remove the marker
when fixing the bug.
