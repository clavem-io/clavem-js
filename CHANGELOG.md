# Changelog

## 1.0.0

First release.

- `Clavem` for browsers, webviews, Deno and Bun (`@clavem-io/sdk`) and for Node and Electron's main process (`@clavem-io/sdk/node`), as ESM and CommonJS with type definitions and no dependencies.
- `check()`, `activate()`, `deactivate()`, `has()`, `entitlement()` and `onChange()` for device and named licenses, with offline checks of the signed license token.
- Trials with `startTrial()`, floating seats with a heartbeat, `borrow()` and `release()`, and `addonCheckoutUrl()`.
- File storage for Node, localStorage and memory storage for the rest, or your own storage.
