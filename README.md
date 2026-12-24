# @clavem-io/sdk

The JavaScript SDK for apps sold with [Clavem](https://clavem.io). It checks license keys, starts trials, keeps floating seats, and tells your app whether to unlock, with no dependencies. It works offline: every answer from Clavem carries a signed token that the SDK verifies on the device with your product's public key.

Works in Node 18+, Electron 28+ (main process), Deno, Bun, browsers and webviews such as Tauri. ESM and CommonJS, with type definitions.

## Install

```sh
npm install @clavem-io/sdk
```

You need two values from the Developers page of your product: the product id and the public key.

## Node, Bun and Electron

Use the Node entry in anything that runs on Node, and in Bun. It recognizes the device by the operating system's machine id and keeps its record in a file inside the folder you give it.

```js
import { Clavem } from '@clavem-io/sdk/node';
import { app, net } from 'electron';

const clavem = new Clavem({
  productId: 75,
  publicKey: 'YOUR_PUBLIC_KEY',
  dir: app.getPath('userData'),
  appVersion: app.getVersion(),
  fetch: net.fetch,
});

const state = await clavem.check();
if (!state.licensed) {
  // show your license screen; state.reason says why
}

// after the customer typed a key:
const result = await clavem.activate(key);
```

`check()` is safe to call on every launch and every window focus. A stored token that is valid and was issued today answers without a network request; otherwise the SDK asks Clavem, and when there is no answer it decides from the stored token until the token's refresh date.

In Electron, call `check()` after `app.whenReady()`: `net.fetch` works only from then on, and before that every check falls back to the stored token. Keep the SDK in the main process. The state holds the license key and the buyer's email (`state.license.key`, `state.license.email`), so never hand it to a window as it is: send only what the window shows, such as `licensed`, `reason`, `message` and the plan.

`require('@clavem-io/sdk/node')` works too. `dir` must be a folder path as text (a `TypeError` otherwise), unless you pass a `storage` of your own.

Bun: use `@clavem-io/sdk/node` too. Bun has no `localStorage`, so the neutral entry would keep the record in memory only and every launch would take another device slot; outside a browser it warns once in the console when that happens.

### Keeping the record encrypted with safeStorage

The default file is plain JSON with mode 0600. To encrypt it with the operating system's keychain in Electron, pass your own `storage`:

```js
import { safeStorage } from 'electron';
import { fileStorage } from '@clavem-io/sdk/node';

const files = fileStorage(app.getPath('userData'));
const storage = {
  async get(name) {
    const text = await files.get(name);
    if (text === null) return null;
    try {
      return safeStorage.decryptString(Buffer.from(text, 'base64'));
    } catch {
      return null; // unreadable: treated as nothing stored
    }
  },
  set: (name, value) => files.set(name, safeStorage.encryptString(value).toString('base64')),
  delete: (name) => files.delete(name),
};

const clavem = new Clavem({ productId: 75, publicKey: 'YOUR_PUBLIC_KEY', dir: app.getPath('userData'), storage, fetch: net.fetch });
```

Call this after the `ready` event, when `safeStorage` is available.

## Browser and Tauri

```js
import { Clavem } from '@clavem-io/sdk';

const clavem = new Clavem({ productId: 75, publicKey: 'YOUR_PUBLIC_KEY' });
const state = await clavem.check();
```

The record is kept in `localStorage` (memory where there is none). There is no machine id in a browser, so the device is recognized by a random install id kept in that record: clearing the storage makes the device a new one. The runtime needs Ed25519 in Web Crypto (current Chrome, Safari, Firefox and Deno). In Tauri, pass `fetch` from `@tauri-apps/plugin-http` if your webview blocks cross-origin requests, and to keep the device when the webview's storage is cleared, return a hashed machine id from a Rust command: `fingerprint: () => invoke('license_fingerprint')`.

## Extensions and plugins

A Chrome extension's Manifest V3 service worker has no `localStorage`, so pass a storage over `chrome.storage.local` (and add `"storage"` to the permissions in `manifest.json`):

```js
const storage = {
  get: async (name) => (await chrome.storage.local.get(name))[name] ?? null,
  set: (name, value) => chrome.storage.local.set({ [name]: value }),
  delete: (name) => chrome.storage.local.remove(name),
};
const clavem = new Clavem({ productId: 75, publicKey: 'YOUR_PUBLIC_KEY', storage });
```

Raycast extensions, VS Code extensions and Obsidian plugins on desktop run on Node: use `@clavem-io/sdk/node` with a `dir` (`environment.supportPath` in Raycast, `context.globalStorageUri.fsPath` in VS Code, a folder outside the vault in Obsidian). The SDK does not run in the main thread of a Figma plugin, which has no Web Crypto.

## The state

`check()`, `activate()` and `onChange()` give a `LicenseState`:

```ts
{
  licensed: boolean;
  reason: Reason;
  message: string | null;
  source: 'server' | 'token' | 'none';
  offline: boolean;       // answered from the stored token because Clavem could not be reached
  license: LicenseInfo | null; // plan, entitlements, dates, seats, trial and buy link
}
```

| `reason` | Meaning | `licensed` |
|---|---|---|
| `licensed` | A valid license on this device. | yes |
| `none` | Nothing stored: show your license screen. | no |
| `expired` | The license or trial has ended. For a trial, `license.trial.buyUrl` has the buy link. | no |
| `disabled` | The seller turned the license off. | no |
| `not_found` | Clavem does not know the key, or it belongs to another product. | no |
| `device_removed` | The license exists, but this device's activation was removed. Call `activate()` again. | no |
| `limit_reached` | The key has no free device left. | no |
| `revoked` | The seat assignment was taken away. | no |
| `suspended` | The seat is suspended. | no |
| `seats_full` | A floating license has no free seat right now. | no |
| `lease_ended` | A floating seat's lease ran out and could not be renewed. | no |
| `stale` | The device could not reach Clavem for too long, or the clock was moved back. Connect once. | no |
| `test_license` | A test license in a build that does not allow them (`allowTestLicenses`). | no |
| `sandbox_full` | The sandbox has no room for another license. | no |

`clavem.has('feature')` and `clavem.entitlement('seats')` read the plan's entitlements of a working license. `clavem.onChange(fn)` calls `fn` with every new state and returns the function that stops it. `clavem.state` is the last state without a request (`none` until the first `check()`), and after `device_removed` `clavem.keptKey` holds the key to fill in the field again (otherwise `null`).

## Outcomes

`activate(key)` answers with one of:

```ts
{ outcome: 'activated'; state }
{ outcome: 'limit_reached'; used; limit; message }
{ outcome: 'seats_full'; seats; inUse; message }
{ outcome: 'refused'; reason; message }   // expired, disabled, not_found, revoked, suspended, sandbox_full, test_license
{ outcome: 'no_answer'; retryAfter }      // no network, a 429 or a 5xx; says nothing about the license
```

`startTrial({ email })` answers `started`, `resumed` or `ended` (each with `state`), `email_required`, `email_invalid`, `email_used` or `unavailable` (each with `message`), or `no_answer`. `borrow(hours)` answers `borrowed` (with `until`), `refused` (with the server's `code` and `message`) or `no_answer`. `deactivate()` and `release()` answer `true` or, with no answer from Clavem, `false` and change nothing. `addonCheckoutUrl(addon)` answers the checkout address or `null`.

`check()`, `activate()`, `startTrial()` and `borrow()` reject when the storage or your `fingerprint` function fails, so catch that like any other error.

## Trials

```js
const result = await clavem.startTrial({ email });
```

A trial is stored like a license. A running trial is resumed, an ended one comes back as `ended` with its buy link in `state.license.trial.buyUrl`. `startTrial()` never replaces a working paid license: when one is active on this device it answers `unavailable` without sending anything.

## Floating seats

A floating license shares a pool of seats. Once the SDK holds a seat it sends a heartbeat on launch and then every `heartbeat_seconds` the server names (5 minutes by default), from one timer that does not keep your process alive. `check()` answers from the stored token while the lease runs; `check({ force: true })` asks the server. Without an answer the stored token decides until the lease ends (`lease_ended`).

Give the seat back when the app quits. Electron does not wait for a promise in `before-quit`, so hold the quit until `release()` answers, with a deadline: `release()` waits behind a heartbeat that is still on its way, and without an answer it waits for the request timeout of 10 seconds.

```js
let quitting = false;
app.on('before-quit', async (event) => {
  if (quitting) return; // the second time, after the release: quit
  quitting = true;
  event.preventDefault();
  await Promise.race([clavem.release(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  app.quit();
});

await clavem.borrow(24); // keep the seat 24 hours offline
```

`release()` gives the seat back and keeps the key. A seat that was not given back frees itself when its lease ends.

## What is sent to Clavem

Only to `https://clavem.io` (or your `apiBase`), over HTTPS. Plain HTTP is accepted only for `localhost`, `127.0.0.1` and `[::1]`.

- Every request: `product_id` and, except for a trial start, the `license_key` (add-on checkout and borrow too).
- Activate and trial start: `fingerprint` (a SHA-256 hash, never the machine id itself), `instance_name` (the device name, at most 120 characters, the computer's host name in Node) and, for a trial, `email` when you give one.
- Validate, deactivate, heartbeat and borrow: `instance_id`, which Clavem gave this device at activation. Borrow also sends `hours`; add-on checkout sends `addon`.
- Unless you set `sendDeviceInfo: false`: `os` (`macos`, `windows`, `linux`), `os_version` (on a Mac the macOS version, such as 15.2, not the Darwin kernel's), and `app_version` when you pass `appVersion`.
- A `User-Agent` of `clavem-js/1.0.0` where the runtime allows setting one.

Nothing else: no analytics, no other servers. The fingerprint is `SHA-256("<salt>:<machine id>")` in 64 lowercase hex characters, with the salt `clavem:<productId>`. Requests time out after 10 seconds. A 503 is retried once when its `Retry-After` is at most 10 seconds; a 429 is never retried. Neither says anything about the license. No redirect is followed, so a license key only ever goes to Clavem (a `fetch` of your own has to honor `redirect: 'manual'` for that).

## Moving from the guide code

If your app already used code from Clavem's guides, keep the fingerprint it sent, so your customers' activations are recognized. Otherwise every customer takes a second device slot on the first launch of the new version. Which case applies depends on how your old code made the fingerprint.

**Salted code** (the Electron device activation guide, `SHA256(salt + ":" + machine id)` with `node-machine-id`): the built-in formula is the same, so pass the same salt.

```js
new Clavem({ productId: 75, publicKey: 'YOUR_PUBLIC_KEY', dir, fingerprintSalt: 'the-salt-you-used' });
```

The machine id is the one the `node-machine-id` package returns with `original: true`, so the fingerprint comes out the same.

**Unsalted code** (the Electron guide on the docs' guides page, which sends `machineIdSync()` as it is): no salt reproduces it, because the built-in formula always hashes `<salt>:<machine id>`. Pass a `fingerprint` function that returns the same value (with `node-machine-id` installed, as before):

```js
import { machineIdSync } from 'node-machine-id';

new Clavem({ productId: 75, publicKey: 'YOUR_PUBLIC_KEY', dir, fingerprint: () => machineIdSync() });
```

**Any other code:** pass your old fingerprint function as `fingerprint`, unchanged. No salt reproduces these guides: the Node.js device activation guide hashes a Mac's IOPlatformUUID as `ioreg` prints it, in upper case, while the SDK lower-cases the machine id; the Deno guide hashes the machine id it may read, or else an install id from a file of its own; the Tauri guides hash the machine id of the Rust `machine-uid` crate with your app identifier; the VS Code guide hashes `vscode.env.machineId` with a salt of yours. In Tauri the function stays in Rust, behind a command:

```js
import { invoke } from '@tauri-apps/api/core';

new Clavem({ productId: 75, publicKey: 'YOUR_PUBLIC_KEY', fingerprint: () => invoke('your_fingerprint_command') });
```

A `fingerprint` option of your own replaces the built-in one entirely; if it returns nothing usable, the call fails with an error and nothing is stored (it never falls back to the install id). In every case, read the key your old code stored and call `activate()` once: the same fingerprint gets the same seat back.

## Notes

- **A token that does not verify.** If Clavem's answer carries a token that cannot be checked, the SDK treats the answer as no verdict, changes nothing, and writes one warning to the console naming `publicKey` and `productId` as the likely cause (a sandbox product has its own public key), or a runtime without Ed25519. The warning never contains a key or token.
- **After `close()` the client is inert.** It stops the daily check and heartbeats, drops its listeners and sends no new request. An answer already in flight is still written when it takes the license away (a refusal or a confirmed deactivation), so a license Clavem refused does not stay unlocked on disk, unless the storage refuses the write (the SDK warns once about that); a late grant is discarded.
- **A device clock that is far off** changes how the offline window behaves. A clock moved back below the newest token the SDK ever verified, or more than an hour below the highest clock reading it has judged a token at, makes the token `stale` and the SDK asks Clavem, so setting the clock back once does not restart the 14 days. A buyer who controls the computer can still stretch them. A fresh answer of Clavem resets the reading. A clock moved forward past the token's refresh date asks Clavem too, and a good answer unlocks the app again; with no network the license shows `stale` until the device is online.
- **A second answer in the same second** as the previous one is no verdict: the state then comes from the stored token and `offline` is true, so a forced check right after an activation can answer that way.
- **Test licenses** (sandbox and test mode) are refused as `test_license` unless you set `allowTestLicenses: true`. Leave it off in the builds you ship.
- Keys are normalized like the server does, so a key typed with spaces, lower case or look-alike letters still matches.
- The SDK never logs a key or token.

## Limits

The checks stop copied keys, copied files, forged or altered answers, and a license that was refunded or disabled once the app has asked Clavem again. They cannot stop somebody who controls the computer your app runs on: such a person can change the app itself, or play an old answer of Clavem back to it. That is true of every license check that runs on a customer's computer.

## Options

| Option | Meaning |
|---|---|
| `productId`, `publicKey` | From the Developers page. |
| `dir` | Node entry: the folder for the record, as text. Required unless you pass a `storage`. |
| `storage` | Your own `{ get, set, delete }`, each may return a promise. |
| `allowTestLicenses` | Accept test licenses. Off by default. |
| `appVersion` | Sent as `app_version`. |
| `fingerprint`, `fingerprintSalt` | Your own fingerprint, or the salt of the built-in one. |
| `deviceName` | Text or a function; the device page shows it. |
| `fetch` | Use instead of the global fetch, such as Electron's `net.fetch`. The SDK asks it not to follow redirects (`redirect: 'manual'`). |
| `apiBase` | `https://clavem.io` by default. |
| `autoCheck` | Check again once a day while the app runs. On by default. |
| `sendDeviceInfo` | Send `os`, `os_version` and `app_version`. On by default. |

## License

MIT. Copyright (c) 2026 Clavem.
