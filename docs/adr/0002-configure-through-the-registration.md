---
status: accepted
date: 2026-12-11
---

# Configure the worker through its registration

Pages used to send the configuration with `postMessage` after registering. Browsers stop idle service workers after about 30 seconds and start them again for the next request, so the worker lost the configuration and fell back to defaults that ignore the context path of the application; the first token request also ran before any message could arrive. We will derive the defaults from the registration scope (`<scope>rsc/jwt/`, `<scope>api/`) and pass deviations as query parameters of the script URL (`jwtResource`, repeatable `api`). The browser keeps the script URL with the registration, so the configuration is available synchronously whenever the worker starts. `postMessage` remains only for events at runtime: taking control of a page and a changed session.

## Consequences

- A standard MyCoRe application needs no configuration besides its base URL.
- The configuration survives every restart of the worker.
- Changing the configuration changes the script URL, which the browser installs as a new version of the worker.
- The configuration must not contain secrets: the browser requests the script URL on every update check, so it appears in server logs. [ADR-0001](0001-obtain-tokens-from-the-session.md) removes the only secret there was.
- REST API base URLs are prefixes instead of a regular expression, so a token cannot reach other origins or paths by an overly broad pattern.
