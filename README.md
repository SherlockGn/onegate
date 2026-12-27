# onegate

One exposed port in front of several web apps. Users log in to onegate, pick an app, and onegate routes every request to that app. Switching apps backs up and restores each user's browser state per app.

Written in Rust (tokio, hyper, rustls, rusqlite), single static binary with the UI and test app embedded.

## Requirements

A Rust toolchain to build from source. Prebuilt Windows binaries are attached to the latest GitHub release.

## Setup

1. Optional: edit `config.json5` (the defaults) or add a `config.local.json5` with your own settings. Both files are optional; without them onegate uses the defaults below.
2. Build:

    ```
    cargo build --release
    ```

3. Add the first user (run from the folder holding `config.json5` and `data/`):

    ```
    onegate add-user alice
    ```

4. Start:

    ```
    onegate
    ```

    The binary is `target/release/onegate.exe` on Windows (or `target/release/onegate`). Set `ONEGATE_ROOT` to run it against another folder.

## Configuration

Two files, both JSON5 (comments, trailing commas, single quotes and unquoted keys are allowed):

| File | In git | Purpose |
|---|---|---|
| `config.json5` | yes | The defaults, with comments. HTTPS is off. |
| `config.local.json5` | no (`.gitignore`) | Your own settings. HTTPS is on. |

They are merged key by key: two objects are merged one level down, any other value is replaced. So the local file only has to name the keys it changes, everything else comes from `config.json5`. `config.local.json5` for a machine with HTTPS on:

```json5
{
    https: {
        enabled: true,
        localIpSh: true,
    },
}
```

| Key | Default | Meaning |
|---|---|---|
| `host` | `0.0.0.0` | Listen address, shared by both instances. |
| `http.enabled` | `true` | Run the HTTP instance. |
| `http.port` | `47823` | Port of the HTTP instance. |
| `https.enabled` | `false` | Run the HTTPS instance. Off by default. |
| `https.port` | `47824` | Port of the HTTPS instance. |
| `https.key`, `https.cert` | none | Where the certificate lives. Relative to the data folder (`data/`). |
| `https.localIpSh` | `false` | Use the local-ip.sh wildcard certificate. |
| `maxSnapshotMB` | `200` | Largest browser-state snapshot per user and app. |

Both instances can run at the same time: same database, same sessions, two ports. At least one of them must be on.

### Certificates

`https.key` and `https.cert` say where the certificate lives. Both paths are relative to the data folder (`data/`); without them onegate uses `data/certs/server.key` and `data/certs/server.pem`.

| Setup | What happens |
|---|---|
| `https.localIpSh: true` | onegate downloads the public `*.local-ip.sh` wildcard certificate from local-ip.sh and keeps it in those files. It asks for it an hour before the certificate expires, and again every 15 minutes while no new one has appeared yet, so the service is not asked pointlessly. A download that fails keeps the cached certificate; without a cache the HTTP instance keeps running until one arrives. |
| `https.localIpSh: false` with `https.key` and `https.cert` | onegate reads your own PEM files and never writes them. A changed file (a renewed certificate) is picked up within a minute and applied without a restart. |
| `https.localIpSh: false` without them | HTTPS cannot start: that is a configuration error. |

A new certificate is applied to new TLS connections only: the server is never restarted and open connections keep working.

The wildcard certificate makes onegate a trusted secure context on the local network, which is what Cache Storage, service workers and `Clear-Site-Data` need.


## Manage apps and users

Any logged-in user can open **Manage** from the picker (`/__gw/manage`). Changes apply immediately.

| Item | Fields and rules |
|---|---|
| App | Name and target (upstream URL such as `http://127.0.0.1:3000`, or `builtin:testapp`). A path in the target, such as `http://127.0.0.1:8080/wiki/`, is the page the app opens at; requests pass through with their paths unchanged. onegate assigns each app a hidden id that keeps users' saved state when the name or target changes. Deleting an app deletes every user's saved state for it. |
| User | Name and password. Deleting a user ends their sessions and deletes their saved state. Users cannot delete their own account. |
| Sessions | Every login with user, device, last-seen time and the app it has open. **Sign out** ends another session; changes made there since its last app switch are not saved. Your own session ends with **Log out**. |
| Activity | The last 5,000 events: logins, failed logins, logouts, app switches, resets, sign-outs, and app and user changes, with user, time and IP address. The log shows 20 entries per page and can be filtered by type. |

A new database starts with two built-in test apps, Test App A and Test App B.

## Picker

The picker is onegate's own page and lives at the root path `/`. While an app is open the root belongs to that app, so reaching the picker leaves the app first and continues on `/`.

The root is also the PWA entry point: onegate's web manifest points its start URL and id at `/`, so the installed app opens on the picker, or straight into the app that was open. App pages carry the same manifest link, so onegate can be installed from any of them.

| Item | Behavior |
|---|---|
| Status | Each card shows **Online** or **Unreachable**, checked when the picker opens. Any HTTP response counts as online; no response within 2.5 s counts as unreachable. |
| View data | Read-only view of your saved state for that app: cookies with path, expiry and flags (including HttpOnly), localStorage, sessionStorage, IndexedDB schema and records, and Cache Storage entries. |
| Start fresh | Deletes your saved browser data and cookies for that app, so it opens as if used for the first time. |
| Network | The panel below the app list: the address the browser is on right now, whether that address is a secure context (the browser's own answer), the links the HTTP and HTTPS instances answer on in the local network (with a copy button), and the certificate of the HTTPS instance with its common name, issuer, expiry and the days left. |

## Test app

An app with target `builtin:testapp` is served by onegate itself on an internal loopback port and goes through the same proxy as any other app. Each such entry is a separate app with its own saved state.

The page shows everything the browser holds for the site: cookies (with the server's view at a chosen path, including HttpOnly cookies, and whether each is visible to JavaScript), localStorage, sessionStorage, IndexedDB (schema and records), and Cache Storage. It can add each kind of data, or a sample of every kind at once.

## User commands

| Command | Effect |
|---|---|
| `onegate add-user <name>` | Add a user. Prompts for the password. |
| `onegate passwd <name>` | Change a password. |
| `onegate del-user <name>` | Delete a user with all sessions and saved app state. |
| `onegate list-users` | List users. |

## How a switch works

The floating button on every app page opens the picker at `/__gw/`. Drag it anywhere; on release it slides to the nearest screen edge, and its position is remembered for that login. The button leaves the app and carries on at the root page `/`:

1. Backs up the current app's browser state for this user: localStorage, sessionStorage, IndexedDB, Cache Storage. The server merges cookie values from the request into its cookie ledger.
2. Clears the browser: storage, service workers and, through `Clear-Site-Data: "cookies"`, all cookies including HttpOnly ones.
3. The picker opens at `/`. Choosing an app restores that app's snapshot, and the server sends the app's cookies with their original attributes.

Opening `/` on its own changes nothing: it only lists the apps, and the browser keeps whatever it held.

The server records every `Set-Cookie` from the apps in a ledger per user and app, strips `Domain`, and rewrites `Location` headers that point at the upstream origin.

## Behavior

| Item | Behavior |
|---|---|
| Root path | `/` serves onegate's picker while no app is open. With an app open, `/` belongs to that app, and every request under it is proxied unchanged. |
| Gateway login | Never expires. Log out from the picker. |
| Same user on several devices | Last write wins. |
| Service workers | Script requests (`Service-Worker: script`) are refused with 403. |
| Host header | Passed to the apps unchanged. |
| HTTPS apps | Certificates are not verified, so self-signed ones work. The TLS server name is the target's host name (none for an IP address), not the browser's Host header. |
| WebSocket | Proxied for the active app. |
| HTTPS | Needed for Cache Storage and `Clear-Site-Data`, except on `localhost`. Over plain HTTP, cookies are cleared only by expiring the ones onegate knows. |
| Two instances | The HTTP and HTTPS instances share the database and the sessions, so one login works on both. Cookies do not separate ports: the session cookie only carries `Secure` when HTTPS is the only instance, and an app's own `Secure` cookie keeps that flag on HTTPS requests only. |
| `Clear-Site-Data: "cookies"` | Clears cookies for the whole registrable domain of the gateway host. |
| Not saved | Opaque Cache Storage responses and IndexedDB values that cannot be serialized (for example `CryptoKey`). The picker lists them after the backup. |
| Data | `data/onegate.db` (SQLite). |
