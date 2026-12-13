# Smart Todos

A local-first collaborative grocery todo app built with Next.js, React, Automerge, and Tailwind. List content is edited offline in the browser, persisted in IndexedDB, and merged in real time by a small dedicated backend. Authentication uses a configurable OpenID Connect provider.

## Architecture

- The Next.js frontend remains a static export served by the backend process in production.
- Each list is an Automerge document containing categories, todos, and classifier history.
- Category names can be paths like a file system ("EDEKA/Drogerie/Bad", any depth); the list shows them as a tree, a category named like a parent ("EDEKA") holds that parent's own items, and renaming a category or parent moves everything below it. Todos can be flagged as restock ("Nachfüllen": not needed at the next opportunity); they stay in their category, are shown dimmed, and each device can hide them. A category that stood for "not urgent" can be converted into the flag from its edit form.
- Which categories and groups are collapsed, and whether restock items are hidden, is a per-device view setting in localStorage, not part of the shared document.
- Browser documents are stored in IndexedDB and changes remain available offline.
- The backend persists canonical Automerge files. A connection first receives the full document; afterwards the server broadcasts only the changes each merge added (with its heads), and clients upload only the changes since the server's heads. The HTTP upload endpoint still accepts full documents, and the on-disk format is unchanged.
- SQLite stores server-authoritative users, directory groups, sessions, list metadata, permissions, members, and pins.
- OIDC Authorization Code Flow with PKCE is handled by the backend. Login transactions are bound to the initiating browser, and browser sessions use opaque, hashed, HttpOnly cookies.
- An optional SCIM 2.0 service lets an identity provider provision users, friendly names, usernames, groups, activation state, and group membership before users log in.

Read-only clients receive canonical documents but cannot upload changes. Write access is checked during the WebSocket upgrade and again before accepting document data. List permissions and membership are not stored in client-editable CRDT data.

### Offline behavior

After a successful online sign-in, the dashboard eagerly downloads every owned, shared, group-granted, or pinned list, including its complete Automerge document. The application shell, list metadata, sharing directory, and Automerge documents are cached locally and scoped to the signed-in account.

Todo and category edits merge through Automerge. Each updated Automerge document is committed atomically with an acknowledgement-backed upload command in IndexedDB; the WebSocket remains the low-latency collaboration path, while the HTTP outbox proves the server received the edit. Server-authoritative changes—including creating/importing, renaming, configuring, archiving or deleting lists; pins; direct members; group grants; ownership transfers; and classifier resets—use the same durable outbox. Commands replay in order when connectivity returns; queued document uploads for the same list are collapsed because each carries the whole document; each carries an `Idempotency-Key`, and the server replays the recorded response for a retried key (kept seven days, per user or, for anonymous writers, per client address) instead of applying it twice. Dashboard and per-list status badges distinguish confirmed, locally saved, actively synchronizing, and rejected work. Classifier resets carry their original reset timestamp so samples created later are not removed by delayed delivery.

Production builds generate a release-specific service worker that atomically precaches the complete exported application shell, including the Automerge WebAssembly runtime. The immutable precache is isolated from bounded runtime caches, and activation only removes obsolete Smart Todos caches. The share target refuses cross-site posts (`Sec-Fetch-Site: cross-site`). The installed app can privately receive shared text and links through a short-lived IndexedDB handoff. Controlled pages hand uploads to the worker so an in-flight flush can finish after the tab closes; Background Sync retries after reconnection where supported, with reconnect, focus, and foreground visibility as fallbacks elsewhere.

Authentication and final authorization remain online operations. A first-time user cannot sign in offline, newly granted access cannot expose a previously inaccessible list until the server approves it, and revoked access cannot be learned while a device is disconnected. Cached data is cleared when the authenticated account changes or signs out.

## Development

Install dependencies and create a backend environment file:

```bash
npm install
cp backend/.env.example .env
```

Register `http://localhost:3030/api/auth/callback` as an allowed callback at your OIDC provider, then set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and (for confidential clients) `OIDC_CLIENT_SECRET`.

Run the frontend and backend in separate terminals:

```bash
npm run dev
npm run dev:backend
```

The default development origins are `http://localhost:3000` for the frontend and `http://localhost:3030` for the backend. Build the frontend with:

```bash
NEXT_PUBLIC_BACKEND_URL=http://localhost:3030 npm run build
```

After a same-origin production build, `npm start` serves both `out/` and the backend on the configured port.

## Authentik directory provisioning

OIDC remains the interactive login protocol. SCIM is an optional backchannel that provisions directory identities and groups into Smart Todos. Set a high-entropy `SCIM_TOKEN` of at least 32 bytes, then configure an Authentik SCIM provider with:

- Base URL: `https://todo.example/scim/v2`
- Authentication mode: static token
- Token: the exact value of `SCIM_TOKEN`
- Backchannel application: the same Authentik application used by the OIDC provider

Keep the OIDC provider subject mode at Authentik's default **Based on the User's hashed ID**. That OIDC `sub` matches Authentik's default SCIM `externalId`, allowing a provisioned account to become the same account when it first logs in. If a different subject mode is required, customize the SCIM `externalId` mapping to emit the same immutable value.

The backend implements Users, Groups, exact-match filtering, PUT updates, group-membership PATCH updates, deletion/deactivation, ServiceProviderConfig, ResourceTypes, and Schemas. Bulk operations and SCIM OAuth authentication are not advertised. Treat `SCIM_TOKEN` as an administrative provisioning credential and restrict `/scim/v2` to Authentik at the reverse proxy when possible.

In the sharing dialog, owners can use typo-tolerant search for provisioned users by friendly name, username (with or without `@`), or email and provisioned groups by name. Exact and prefix matches are ranked first. Users are added directly and groups receive a group grant. Group grants behave like membership; the list's permission setting continues to decide whether members can write. List ownership always remains assigned to an individual account.

SCIM deactivation revokes active sessions and group-derived access without deleting list ownership, direct memberships, or historical data. Group deletion revokes effective group access while retaining list-grant history for safe re-provisioning. An administrator should transfer lists owned by a deprovisioned account before permanently retiring that identity.

## Container deployment

The production `Containerfile` builds the static frontend and packages it with the backend. One Node process serves the frontend, `/api/*`, and the `/sync` WebSocket endpoint on port 3030. The image is therefore a single deployment unit and does not need an in-container nginx, Caddy, or process supervisor.

GitHub Actions builds pull requests and publishes main-branch, commit-SHA, and release-tag images to `ghcr.io/tionis/todo.tionis.dev`. The `latest` tag follows `main`. Images are standard OCI images and can be pulled directly by Podman.

GitHub Container Registry packages are private when first published. Either make the package public or authenticate the production host before starting the Quadlet:

```bash
podman login ghcr.io
```

Run the image behind a TLS-terminating reverse proxy that forwards the complete origin, including WebSocket upgrades, to port 3030. Set `APP_ORIGIN` and `PUBLIC_URL` to the same external HTTPS origin and register its `/api/auth/callback` URL with the OIDC provider:

```bash
podman run --rm \
  --name smart-todos \
  --publish 127.0.0.1:3030:3030 \
  --volume smart-todos-data:/data:U \
  --env-file /etc/smart-todos.env \
  ghcr.io/tionis/todo.tionis.dev:latest
```

An equivalent Quadlet container unit is:

```ini
[Unit]
Description=Smart Todos
After=network-online.target
Wants=network-online.target

[Container]
ContainerName=smart-todos
Image=ghcr.io/tionis/todo.tionis.dev:latest
AutoUpdate=registry
EnvironmentFile=/etc/smart-todos.env
PublishPort=127.0.0.1:3030:3030
# :U gives the unprivileged node user ownership of a newly created volume.
Volume=smart-todos-data:/data:U
HealthCmd=node /app/backend/healthcheck.mjs
HealthInterval=30s
HealthTimeout=5s
HealthRetries=3
HealthStartPeriod=10s
HealthOnFailure=kill

[Service]
Restart=always

[Install]
WantedBy=default.target
```

The corresponding production environment includes:

```dotenv
PUBLIC_URL=https://todo.tionis.dev
APP_ORIGIN=https://todo.tionis.dev
OIDC_ISSUER=https://your-provider.example/application/o/todo/
OIDC_CLIENT_ID=smart-todos
OIDC_CLIENT_SECRET=replace-me
SCIM_TOKEN=replace-with-a-long-random-secret
SECURE_COOKIES=true
TRUST_PROXY=true
```

Only enable `TRUST_PROXY` when direct access to the backend is blocked and the trusted reverse proxy appends the client address to `X-Forwarded-For`. Login initiation is limited per client and globally; `AUTH_LOGIN_LIMIT` controls the per-client ten-minute limit.

For production rollouts, replace `latest` in the Quadlet with the tested `sha-<commit>` tag or an OCI digest. Keep the previous image reference available for rollback.

The backend data directory contains `metadata.sqlite` (including its WAL files) and one `.automerge` file per list. Put `DATA_DIR` on persistent storage and back it up as a unit while the container is stopped, or use an atomic filesystem/volume snapshot. Test restoration before cutover.

Automerge inputs and persisted documents are capped at 2 MB, documents at 10,000 total records, and imports at 4 MB. All backend Automerge parsing, schema validation, merging, and classifier resets run in one worker with a ten-second operation timeout. The HTTP process handles serialized bytes only, with an LRU cache limited to 16 documents and 4 MB. Document-store admission allows at most 100 outstanding operations and 8 MB of submitted document bytes, including updates waiting behind another operation on the same list.

The worker explicitly frees temporary Automerge handles on both success and failure. After 30 seconds without work it exits, releasing retained WebAssembly memory; the next uncached read or mutation starts a new worker. This adds worker startup latency after idle periods. V8 worker heap limits do **not** bound WebAssembly memory or total service RSS, so the systemd/container memory limits remain necessary. The on-disk Automerge format, CRDT history, offline merge semantics, and HTTP/WebSocket document encoding are unchanged; no data migration is required.

To compare document-processing memory on the same Node version and machine, run:

```bash
node --expose-gc scripts/benchmark-memory.mjs --idle
```

The benchmark uses invented data (100 lists with 200 items each, followed by 300 merges), reports RSS and elapsed time, and optionally waits for idle-worker retirement. It excludes the rest of the service, health-check subprocesses, and cgroup page-cache accounting. Use live cgroup `memory.current`, `memory.events.local`, and `memory.pressure` after deploying to decide whether service limits still need adjustment; synthetic RSS alone is not a safe sizing limit.

Required backend configuration:

| Variable | Purpose |
| --- | --- |
| `OIDC_ISSUER` | OIDC issuer URL used for discovery |
| `OIDC_CLIENT_ID` | Registered relying-party client ID |
| `OIDC_CLIENT_SECRET` | Client secret, when required by the provider |
| `SCIM_TOKEN` | Optional bearer token enabling the `/scim/v2` provisioning API |
| `APP_ORIGIN` | Allowed browser origin |
| `PUBLIC_URL` | Public backend URL used for the callback |
| `DATA_DIR` | Persistent SQLite and Automerge storage |
| `STATIC_DIR` | Static frontend directory; defaults to `./out` |
| `TRUST_PROXY` | Trust the last (proxy-appended) `X-Forwarded-For` value for login rate limits; use only behind a trusted proxy |
| `AUTH_LOGIN_LIMIT` | Login initiations allowed per client in ten minutes; defaults to `30` |

See [backend/.env.example](backend/.env.example) for optional settings.

## Sorting with a language model

Optionally, new items can be sorted by a model instead of the local classifier. It is
off unless the server has `CLASSIFIER_MODEL_API_KEY` (or `OPENROUTER_API_KEY`) or a
`CLASSIFIER_MODEL_BASE_URL`, **and** the list owner turns on **List Settings → Classifier →
Sort with a language model**. The owner can add a few lines on how the list is sorted
("EDEKA is for organic produce; ham goes to Kühlwaren"), which go into the model's
instructions.

The browser describes the categories (name, parent path, keyword hints, recently sorted items)
and sends them with the new item to `POST /api/lists/:id/classify`; the server adds the steering
text and asks the model (`shared/model-classifier.mjs`, the same request the evaluation scores).
By default that is a decision model, TypeSafe's Jev through OpenRouter's Decisions API: one
`choice` question whose criteria are the categories, answered with a probability per category.
With `CLASSIFIER_MODEL_KIND=chat` it is a chat model asked for one letter with log
probabilities instead. Either way the server answers with a probability per category: 80 % or
more sorts, 50 % or more is a suggestion. **Item texts, category names and recent items are
sent to the configured model provider.** Answers are cached in SQLite by request and kept, since
the request covers everything an answer depends on (a cleanup of unused entries is in
`TODO.md`); requests that reach the model are limited to 60 per person per minute, and offline,
after an error or after five seconds the local classifier sorts as before.

| Variable | Purpose |
| --- | --- |
| `CLASSIFIER_MODEL_API_KEY` | API key for the model server; falls back to `OPENROUTER_API_KEY` |
| `CLASSIFIER_MODEL_KIND` | `decision` (default) or `chat` |
| `CLASSIFIER_MODEL_BASE_URL` | `decision`: the Decisions endpoint, default `https://openrouter.ai/api/alpha/decisions`; `chat`: the OpenAI-compatible API base, default `https://openrouter.ai/api/v1` (e.g. `http://localhost:8080/v1` for llama.cpp) |
| `CLASSIFIER_MODEL` | Model name; defaults to `typesafe/jev-1.14` (`decision`) or `openai/gpt-4o-mini` (`chat`, whose OpenRouter provider returns log probabilities) |
| `CLASSIFIER_MODEL_TIMEOUT_MS` | How long the server waits for the model; defaults to `8000` |

On the household's list (November/December 2026), with steering text, `gpt-4o-mini` was right
93.6 % of the time and Jev 92.7 %, against 89.0 % for the local classifier; on items never seen
before both got 15 of 16, the local classifier 7. At 80 % Jev auto-sorted fewer items (171
against 201) but made fewer mistakes doing so (6 against 13), at about a third of the cost.
With the household's own two-line steering text (December 2026), Cloudflare's Clef 2
(`cloudflare/clef-2`) was right 90.4 % of the time and Jev 89.5 %; at 80 % Clef 2 auto-sorted
fewer items (160 against 185) with fewer mistakes (4 against 10), but gave no answer for 14
and cost about five times as much (still about $0.0002 per item). Without steering Jev got
88.6 %, Clef 2 86.3 % and the older `cloudflare/clef-flash` 71.2 %.
Small local models were much worse (see "Classifier evaluation"). A chat model without log
probabilities only ever suggests.

## Moving from the previous service

Before the old service is retired, list owners can open **List Settings → Download Export**. In the Automerge version, use **Import Export** on the dashboard. Version 1 exports restore list settings, categories with groups and keyword hints, todos with completion, restock flag, order and timestamps, and the complete classifier history. Imports are private to the importing user by default; sharing must be configured again.

## Checks

```bash
npm test
npm run lint
npm run build
npx playwright install chromium firefox webkit
npm run test:pwa:e2e
```

`npm test` runs the backend integration suite plus TypeScript-level transaction-builder tests. The Playwright matrix exercises Chromium, Firefox, and WebKit; verifies the precache (including WASM), Chromium installability, a real worker upgrade, private POST sharing, offline startup, and queued-change persistence across a reload. The container workflow requires these checks to pass before publishing an image. PWA-sensitive releases should also complete the [physical-device checklist](docs/pwa-release-checklist.md).

PWA assets can be regenerated with `npm run generate-assets`. Icon generation requires ImageMagick; promotional screenshots are reproducible captures of a mocked, authenticated production build and require Playwright Chromium.

## Content Security Policy

The static export contains a few inline bootstrap scripts. `npm run build` hashes them into `out/csp-script-hashes.json`, and the backend lists those hashes in `script-src` instead of `'unsafe-inline'`. If the file is missing (for example when serving an unbuilt directory) the backend logs a warning and falls back to `'unsafe-inline'`. `style-src` is `'self'` only: the export ships its CSS as files and React sets element styles through the CSSOM, which the policy permits. A browser test (`tests/e2e/sync.spec.ts`) fails on any policy violation.

## Sessions and rate limits

Signing in replaces the session the browser already had. `POST /api/auth/logout` ends the current session; with `{"all": true}` it ends every session of that user (the sign-out dialog offers this). Login limits are stored in SQLite and survive restarts; document-write limits (600/min per user, 60/min per anonymous address) are in memory.

## Tests

- `npm test` - backend tests (including `api-routes.test.mjs`, which runs the real server through `backend/test-support.mjs`) and unit tests.
- `npm run test:pwa:e2e` - builds without a backend URL, then runs Playwright: the PWA suite against a mock backend (`tests/pwa-e2e-server.mjs`) and the `sync` project against the real backend with two signed-in members (`tests/sync-e2e-server.mjs`).
- `npm run benchmark:memory` - synthetic backend memory benchmark.

## Classifier evaluation

`npm run eval:classifier -- <export.json>` replays a list export (**List Settings → Download
Export**) in time order and scores classifiers against what people actually did: every
`checked` or `manual-move` sample, and every done todo with a category, is an event, and each
method only sees what existed before it (`lib/classifier-eval.ts`). It reports, per method,
how many items would have been sorted automatically (right or wrong), suggested, or left
alone, plus top-1 accuracy for items placed before ("seen") and new ones ("cold"), and the
most common wrong auto-sorts.

Methods (`--methods`, comma-separated): `current` (the app's classifier), `lookup-first`
(where a person last placed the same item, else `current`), `naive-bayes` (words and character
trigrams), `jev` and `jev-fallback` (lookup, then `current` if it would auto-sort, else Jev).
Naive Bayes and Jev use thresholds fixed up front; the printed sweep shows other thresholds
on the same predictions and, since it is tuned on the data being scored, is an upper bound.
`--max-events N` replays only the last N events; `--json` prints the results as JSON;
`--instructions file` gives the `llm` method a list's steering text.

A list's history also holds wrong placements nobody corrected, so the labels are not ground
truth. A label is *trusted* when a person chose that category: a manual move, or a check-off
of an item they had added to or moved into that category in the 60 days before; otherwise it
may be the classifier's own guess, which flatters `current`. `--trusted` scores only trusted
labels, `--since YYYY-MM-DD` only events from that day on (the methods still learn from
everything before each event). `--review sheet.csv` writes the events where a method
disagrees with the label, or the label is untrusted; fill in its `verdict` column (empty:
label stands, `ok`, a category name or unique prefix, `A | B` for either, `skip`) and score
against it with `--verdicts sheet.csv` (`lib/classifier-eval-review.ts`). Name such sheets
`smart-todos-review*.csv`; git ignores them, as they contain the list's items.

`jev` asks a decision model through OpenRouter's Decisions API (`/api/alpha/decisions`) and
therefore **sends item texts and category names to OpenRouter and the model's provider**. It
needs `OPENROUTER_API_KEY`; `JEV_MODEL` picks the model (default `typesafe/jev-1.14`; also e.g.
`liquid/d1.2`, `cloudflare/clef-2`), and `JEV_BASE_URL` with `JEV_API_KEY` another endpoint
taking the same requests (AIMLAPI, a local Laya server's `/v1/systemone`). `--instructions`
adds the steering text to the question. Requests run one at a time, are capped by `--max-requests` (default 300) and cached
in `.cache/jev/`. This is evaluation only; the app itself only calls a model as described in
"Sorting with a language model".

`llm` and `embed` (plus `llm-fallback` and `embed-fallback`) use OpenAI-compatible APIs
(`lib/classifier-eval-models.ts`), so they **send item texts and category names to that
server**:

- `llm` is the same kind of decision with a chat model: the categories become lettered options
  and the first answer token's log probabilities give a probability per option. Answers that
  come back without log probabilities only count as suggestions.
- `embed` embeds every distinct item text and category name once and sorts a new item where its
  most similar earlier items went (a weighted vote of the ten nearest).

They default to OpenRouter (`OPENROUTER_API_KEY`, models `openai/gpt-4o-mini`, whose OpenRouter provider returns log probabilities, and
`openai/text-embedding-3-small`); `LLM_BASE_URL` / `EMBED_BASE_URL`, `LLM_MODEL` / `EMBED_MODEL`
and `LLM_API_KEY` / `EMBED_API_KEY` point them elsewhere, e.g. a local Ollama
(`http://localhost:11434/v1`) or an OpenAI-compatible embedding proxy. Responses are cached in
`.cache/llm/` and `.cache/embed/`. The script also reads these variables from `.env.eval`.

`tests/fixtures/classifier-eval-list.json` is a synthetic list for trying it out. Real exports
(`smart-todos-*.json`) are gitignored.
