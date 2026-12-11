---
status: accepted
date: 2026-12-11
---

# Let the page wait for control instead of reloading

Early tests showed REST API requests that the browser sent before the service worker controlled the page; they bypassed it and went out without token. The registration reloaded the page while the worker was still installing, which often left the reloaded page uncontrolled as well, and a hard reload bypasses service workers even when one is active. We will have `registerMCRServiceWorker()` resolve only once the page is controlled by the worker with the current configuration, and applications await it before their first REST API request. The worker takes control of open pages with `clients.claim()` on activation, and on request of a page that is not controlled although the worker is active.

## Consequences

- The page is never reloaded by the registration.
- The first REST API request of a page is authenticated, on the first visit and after a hard reload alike.
- Applications must await the registration before starting REST API requests; this is part of the documented usage.
- The promise resolves to `false` if service workers are unavailable, registration fails, the page lies outside the scope or the timeout passes, so that applications can continue without tokens.
- Elements in the initial HTML of the very first visit, such as images, load before the worker exists and stay unauthenticated.
