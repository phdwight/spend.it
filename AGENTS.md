# Handoff — spend.it

A guide for future LLM agents (and humans) to ramp up on this codebase in one read.

References below name a file and a symbol rather than line numbers, because
line numbers rot on the first edit. Search for the symbol.

## 1. What this app is

`spend.it` is a single-user, local-first **personal spending tracker**. It runs as one
FastAPI service that also serves a vanilla-JS Progressive Web App from the same
origin. Records save to a local SQLite file. The intended deployment is a single
Docker container on a personal machine or a small VPS, optionally behind a
reverse proxy. There is no auth, no multi-tenant model, no external API.

Key non-obvious traits, all derived from code:

- **Local-first / single-user.** No login, no sessions. The README warns against
  exposing it on the public internet without a proxy + auth.
- **Everything is same-origin.** The shell loads no third-party script, style,
  font or image. Chart.js is vendored in
  [app/static/vendor/chart.umd.js](app/static/vendor/chart.umd.js). The HTML
  document is served with a strict Content-Security-Policy (`_SHELL_HEADERS` in
  [app/main.py](app/main.py)), so **inline `<script>`, inline `<style>`,
  `style="…"` attributes and `on…=` handlers do not work** — and tests fail if
  you add them.
- **PWA with a split caching strategy.** The service worker
  ([app/static/sw.js](app/static/sw.js)) is **cache-first** for the app shell
  and **network-only** for `/api/*`; user data never enters Cache Storage.
- **The service-worker cache version is a content hash, not a number.**
  `shell_version()` in [app/main.py](app/main.py) hashes every file under
  `app/static/` plus the shell's response headers; the `/sw.js` route
  substitutes it for `__SHELL_VERSION__`. Any
  shell change therefore ships a byte-different worker and a fresh cache with
  no manual bump.
- **Offline read and write live in `localStorage`, owned by the page.** An
  outbox (`spendit.outbox.v1`) holds unsent expenses; a snapshot
  (`spendit.snapshot.v1`) holds the last data fetched for display when the
  server is unreachable. See "Offline model" below.
- **Creates are idempotent.** The client sends a `client_id` with every save;
  a repeated key returns the original row. This is what makes outbox retries
  safe.
- **Frontend is dependency-free vanilla JS** (one IIFE in
  [app/static/app.js](app/static/app.js)), no bundler, no build step.
- **Single source of truth for the deployment port.** `APP_PORT` in `.env`
  drives the container listener, the host mapping, and the healthcheck — no
  literal port outside defaults ([.env.example](.env.example),
  [docker-compose.yml](docker-compose.yml), [Dockerfile](Dockerfile)).
- **Hand-rolled additive SQLite migrations** via `ALTER TABLE` in
  `_apply_lightweight_migrations` ([app/database.py](app/database.py)). No Alembic.
- **Image attachments are downscaled in the browser** (`resizeImageFile` in
  [app/static/app.js](app/static/app.js)) to a small JPEG data URL before being
  POSTed, so payloads stay well under 100 KB.

## 2. Architecture

### Tech stack

| Layer | Technology | Version | Source |
| ----- | ---------- | ------- | ------ |
| Language | Python | 3.12 (slim) | [Dockerfile](Dockerfile) |
| Web framework | FastAPI | `0.170.9` | [requirements.txt](requirements.txt) |
| ASGI server | uvicorn (`[standard]`) | `0.32.1` | [requirements.txt](requirements.txt) |
| ORM | SQLAlchemy 2 | `2.0.36` | [requirements.txt](requirements.txt) |
| Validation | Pydantic v2 | `2.10.4` | [requirements.txt](requirements.txt) |
| Datastore | SQLite (file `data/spendit.db`) | stdlib | `DB_PATH` in [app/database.py](app/database.py) |
| Frontend | Vanilla JS (no bundler) + Chart.js `4.4.4` (vendored UMD build) | — | [app/static/vendor/chart.umd.js](app/static/vendor/chart.umd.js) |
| Tests | pytest, pytest-cov, httpx (TestClient backend), flake8 | `8.3.3`, `5.0.0`, `0.27.2`, `7.3.0` | [requirements-dev.txt](requirements-dev.txt) |
| Container | python:3.12-slim, non-root user `spendit` | — | [Dockerfile](Dockerfile) |

Python is pinned to **3.12** (uses `str | None` and `Mapped[...]` patterns).
SQLAlchemy 2.0 declarative style (`DeclarativeBase`, `Mapped`, `mapped_column`)
is used throughout — older SQLAlchemy 1.x patterns from training data will not
match this codebase.

### Layout

```
spend.it/
├── Dockerfile                 # python:3.12-slim image; APP_PORT-aware uvicorn launch
├── docker-compose.yml         # Single-service deployment; APP_PORT/HOST_BIND/IMAGE interpolation
├── .env.example               # Template for APP_PORT / HOST_BIND / IMAGE (tracked; `.env` is not)
├── pytest.ini                 # testpaths = tests; --strict-markers
├── requirements.txt           # Runtime deps (4 packages, all pinned)
├── requirements-dev.txt       # Test + lint deps only
├── README.md                  # Human-facing docs + API table
├── .github/workflows/         # ci.yml (flake8, pytest, node --check) and docker.yml (GHCR image)
├── app/
│   ├── __init__.py            # Package marker
│   ├── main.py                # FastAPI app, routes, lifespan, shell headers, SW versioning, static mount
│   ├── database.py            # Engine, SessionLocal, Base, init_db, additive migrations
│   ├── models.py              # Expense ORM model (single table)
│   ├── schemas.py             # Pydantic v2 request/response models + validators
│   ├── repository.py          # All SQL queries / aggregations live here
│   └── static/                # PWA assets, served as-is (sw.js gets its version injected)
│       ├── index.html         # SPA shell
│       ├── app.js             # IIFE: form, outbox, snapshot, list, charts, SW registration
│       ├── styles.css         # All CSS
│       ├── manifest.webmanifest
│       ├── sw.js              # Service worker; cache name `spendit-shell-<content hash>`
│       ├── vendor/chart.umd.js
│       ├── icons/             # SVG, favicon, apple-touch-icon, 192/512 any + maskable PNGs
│       └── screenshots/       # Manifest screenshots (install dialog only; not precached)
└── tests/
    ├── __init__.py
    ├── conftest.py            # Sets SPENDIT_DB_PATH to a tmp file BEFORE app import
    ├── test_api.py            # HTTP-level integration via TestClient
    ├── test_repository.py     # Direct repository / DB / migration tests
    └── test_static.py         # Shell, manifest, icons, service worker, headers
```

There is no generated code, no build step, and no node_modules. The Docker
build copies `app/` and `requirements.txt` only.

### State / data flow

The single source of truth is one SQLite table, `expenses`, defined by
`Expense` in [app/models.py](app/models.py):

| Column       | Type                  | Notes |
| ------------ | --------------------- | ----- |
| `id`         | INTEGER PK autoinc    | |
| `amount`     | FLOAT not null        | Validated `> 0`, finite, `<= 1e12` at the schema layer |
| `category`   | VARCHAR(64) not null  | Indexed; normalized on create |
| `note`       | VARCHAR(255) nullable | Trimmed; `""` becomes `NULL` |
| `photo`      | TEXT nullable         | base64 raster `data:image/…` URL; ~1 MB cap in schema |
| `spent_at`   | DATE not null         | Indexed; defaults to the server's `date.today()` |
| `created_at` | DATETIME not null     | Naive UTC (`_utcnow` in models.py) |
| `client_id`  | VARCHAR(64) nullable  | Idempotency key; unique index `ux_expenses_client_id` (NULLs allowed) |

Request lifecycle (typical create):

1. Browser POSTs JSON to `/api/expenses` (the form's submit handler in
   `initForm`, or `runFlushPass` for queued entries, both in
   [app/static/app.js](app/static/app.js)). The `client_id` is generated once
   per entry and travels with it: a queued entry is re-sent with the **same**
   key on every attempt, and so is an entry still sitting unchanged in the
   form (`heldAttempt`). Never regenerate it on retry.
2. FastAPI dispatches to `create_expense` in [app/main.py](app/main.py).
3. `ExpenseCreate` in [app/schemas.py](app/schemas.py) validates and coerces —
   amount bounds, category normalization, the photo data-URL check, the
   `client_id` format.
4. The route hands the DTO to `repository.create_expense`
   ([app/repository.py](app/repository.py)), the **only** place that writes the
   table. It returns `(expense, created)`; an already-stored `client_id` yields
   the original row and `created=False`, and the route answers `200` instead of
   `201`.
5. `ExpenseRead.model_validate(...)` shapes the response from the ORM row.

Aggregations are computed in SQL via `func.strftime(...)` keyed by
`_PERIOD_FORMATS` in [app/repository.py](app/repository.py). With no explicit
range, `repository.report_windows()` decides what a report covers, as two
date windows:

- **Trend** (`by_period`, `by_period_category`): the whole dataset, unless
  the caller limits it with `month` (daily: the days of one month) or `year`
  (monthly: the months of one year). The limit is opt-in on purpose: an
  installed copy of an older shell keeps running after a deploy until its
  user accepts the update, and it must keep getting what it expects.
- **Headline** (`by_category`, `grand_total`): the current period — today,
  this month, this year — when it falls inside the trend. A month or year
  that does not contain it has no current period, so there the headline is
  that whole month or year.
- **`previous_period`**: for a limited trend, the last bucket with spending
  before it (`last_period_before`), so its first bucket can still be compared
  with something.

An explicit `start`/`end` overrides all of it. This split is documented inline in
`summary()` in [app/main.py](app/main.py) and asserted in
[tests/test_api.py](tests/test_api.py). "Current" is defined by the caller's
`today` query parameter when present, because the container's clock is UTC
and the user's is not.

In the app, Daily always shows one month and Monthly one year: its
*window* (`windowKind`, `state.picked`, `syncWindowNav`, `setReportWindow` in
[app/static/app.js](app/static/app.js)). `state.picked` holds null for the
current month or year, so an untouched report follows the calendar, and
`windowParam()` always names the window in the request. The picker's options
are the months and years that have spending (`state.known`, read off the
unlimited monthly summary that `warmSummarySnapshots` fetches). "All time"
and the date ranges send no window. The committed scope remembers which
month or year "current" was (`lastCommittedScope.windowKey`, `.day`), so
labels describe the data on screen even if the calendar has moved on since.

The expense list is paged on the server: `GET /api/expenses?limit=&offset=`
plus an `X-Total-Count` header. The client holds one page at a time
(`state.listItems` at `state.listOffset`). `refreshList` works in locals
(`computeListWindow` is pure) and writes the new total, page and rows to
`state` only once the rows have arrived, so a fetch that fails part-way never
leaves them half-applied — keep it that way. (Its `catch` then decides what to
show: the rows in memory, the snapshot's first page, or the page loaded before.)

Derived UI values (active scope label, drill-in totals, deltas) are computed in
`resolveActiveScope()` / `renderFromState()` in
[app/static/app.js](app/static/app.js). They describe the data on screen, so
they read `lastCommittedScope` (the scope that data was fetched for) and never
the range controls in `state`, which may hold a selection still in flight.
The module-scoped `state` object is the single client-side store.

### Offline model

All of this is in [app/static/app.js](app/static/app.js); the service worker
plays no part in data.

- **Outbox** (`OUTBOX_KEY`, `enqueueExpense`, `runFlushPass`, `flushOutbox`).
  A save made offline — or one that got no usable answer — is stored with its
  `client_id` and rendered as a *Pending sync* card. `isRetryable()` is the one
  rule for "no usable answer", shared by the form and the flush: no response
  (including the `REQUEST_TIMEOUT_MS` timeout), 5xx, 401, 403, 408, 429.
  `runFlushPass` sends entries oldest-first: a retryable failure stops the pass
  for later; `422` drops the entry (it can never succeed); any other 4xx leaves
  that entry for the user to discard and moves on. A 401/403 is probed with a
  read of a data route (`probeServer`): only a clean answer proves that just
  this entry was refused and lets the pass continue; otherwise the pass stops.
  One backoff timer (`updateRetryTimer`, 30 s doubling to 5 min) retries
  whatever is still pending while the app stays open — a pass that stopped,
  entries queued while a pass was running, or data that failed to load
  (`needsData`) — by running `syncAndRefresh`. It is not armed behind an
  auth wall, where only the user can help. Background refreshes must not
  disturb the screen: `commitSummary` skips re-rendering when nothing changed
  and keeps a Reports drill-in while its bucket still exists. A Web Lock
  keeps two tabs from flushing at once. Other tabs are kept in step by a
  `storage` listener: it reacts to outbox changes and to `CHANGED_KEY`, which
  `notifyOtherTabs()` writes after a direct save or delete.
- **Snapshot** (`SNAPSHOT_KEY`, `saveSnapshot`, `summaryFromSnapshot`,
  `useSavedList`). After each successful refresh the first list page (without
  photos) and the categories are saved, and `warmSummarySnapshots` fetches
  the *unlimited* trend of every period and saves it (the most recent
  `SNAPSHOT_MAX_BUCKETS` buckets). When a fetch fails, `refreshList` /
  `refreshReport` fall back to the copy and set `state.stale`, which drives
  the "showing data saved …" banner. `summaryFromSnapshot(period, windowKey)`
  cuts the report of any month or year out of that copy: the current one
  with its headline recomputed for *today's* bucket (so yesterday's copy is
  never shown as today's total), or a picked one with the whole month or
  year as headline. A picked window is only served when the copy is known to
  cover it (`trimmed`; an empty month or year it covers is a valid empty
  report); otherwise picking it offline fails and the picker goes back.
  `patchSummarySnapshot` puts the rows of the month or year just shown into
  the copy straight away, so it is not older than the screen — but only for
  a month or year the copy already covers, or the coverage test above would
  be fooled. A warm step that failed (`state.warmFailed`) is retried by the
  retry timer. Opening a report whose picker was left on a month or year
  that cannot be served (from another period or from a date range) falls
  back to the current one instead, since that picker cannot be reached
  without opening the report. Date ranges are never served from the copy.
  The picker's list of months and years is read off the monthly copy.
- **Priority.** Both share the origin's `localStorage` quota. `writeOutbox`
  deletes the snapshot and retries if it hits the quota: unsent entries matter
  more than a read-only copy.
- **`navigator.onLine` is only a hint.** It is false on a machine with no
  network even when the server is on localhost and answering, so it never
  gates a request: saves, deletes, refreshes and flushes are always attempted
  and a real failure decides what happens. It is used only for wording ("You
  are offline" vs "Can't reach the server").
- **Triggers.** Sync and refresh (`syncAndRefresh`: flush first, then one
  refresh) run on the `online` event, from the banner button, after every
  successful save, and from `handleResume()` when the app returns to the
  foreground (which also handles
  the date rolling over and checks for a new service worker). Startup refreshes
  first so something is on screen, then flushes. There is no Background Sync:
  entries are sent while the app is open.
- **Auth proxies.** All API calls go through `request()`, which does not follow
  redirects. A redirect, 401 or 403 sets `state.authRequired`; any other
  answer, or no answer at all, clears it. The banner then offers **Sign in**.
  Its click first asks `probeServer()` whether the wall is still there: only
  then does it navigate to `/?reauth=…`; otherwise it syncs and refreshes in
  place. The service worker does
  not handle that one navigation, so the browser deals with the proxy natively
  (redirects, credential prompts, login pages). When the app loads with
  `?reauth` it immediately replaces the URL with `/`, returning to the cached
  shell so the document never gets ahead of the cached scripts.

### Key patterns in use

- **Repository pattern.** All persistence lives in
  [app/repository.py](app/repository.py). Routes never import models or run
  queries directly. To add a query, add a function here.
- **Schema/DTO separation.** [app/schemas.py](app/schemas.py) decouples wire
  format from ORM models; routes return `ExpenseRead.model_validate(orm_row)`
  rather than the ORM object.
- **Dependency injection via FastAPI `Depends`.** The session is yielded by
  `get_session` ([app/database.py](app/database.py)) and injected into every
  route. Tests substitute the engine by setting `SPENDIT_DB_PATH` *before*
  import ([tests/conftest.py](tests/conftest.py)).
- **Lifespan-based init.** `init_db()` runs once at startup via the FastAPI
  lifespan context in [app/main.py](app/main.py).

### Cross-cutting concerns

- **Persistence / migrations.** SQLite file lives at `$SPENDIT_DB_PATH`
  (default `data/spendit.db`). New columns and indexes are added by the
  idempotent `_apply_lightweight_migrations`
  ([app/database.py](app/database.py)). There is **no Alembic**. For any schema
  change beyond an additive nullable column, follow the same pattern: bump the
  model, add an idempotent ALTER, and add a test.
- **Config.** Application environment variables:
  - `SPENDIT_DB_PATH` — DB file location (`DB_PATH` in [app/database.py](app/database.py)).
  - `APP_PORT` — uvicorn listener; also drives the compose mapping and healthchecks.

  Compose additionally reads `HOST_BIND` and `IMAGE` ([.env.example](.env.example)).
- **No auth.** The README and this document both warn about it.
- **Response headers.** The shell document gets `_SHELL_HEADERS` (CSP, nosniff,
  no-referrer, `Cache-Control: no-cache`). Static files are served through
  `RevalidatedStaticFiles` (`Cache-Control: no-cache`, ETag revalidation).
  `/sw.js` is `no-store`. The CSP is applied to `/` only so `/docs` keeps working.
- **Validation errors.** `validation_error` in [app/main.py](app/main.py)
  replaces FastAPI's default 422 body with `type` / `loc` / `msg` only. Do not
  add `input` back: echoing it turned a non-finite amount into a 500 and sent
  rejected photos straight back to the client.
- **Logging.** Uvicorn defaults; compose pins JSON-file rotation at 10 MB × 3.
- **Offline / PWA.** The service worker is registered by `registerSW` in
  [app/static/app.js](app/static/app.js) with a controlled `SKIP_WAITING`
  update banner (never `skipWaiting()` on install). It precaches the `SHELL`
  array and otherwise only handles same-origin `/static/` requests and
  navigations. Service workers need a secure context — HTTPS or `localhost`.
- **Healthcheck.** `/api/health` returns `{"status":"ok"}` and is wired into
  both the Docker `HEALTHCHECK` and the compose-level healthcheck.

### Concurrency / runtime model

- ASGI / asyncio event loop, but every route is `def` (sync) and uses
  SQLAlchemy synchronously. FastAPI offloads sync handlers to a threadpool;
  `check_same_thread=False` is set on the SQLite connection so this is safe.
- `autoflush=False, autocommit=False` in `SessionLocal`; commits are explicit
  in `repository.py`.
- Two concurrent creates with the same `client_id` are settled by the unique
  index: the loser's `IntegrityError` is caught in `repository.create_expense`
  and the winner's row is returned.

### Reusable conventions

- **Currency / number formatting.** Always call `fmt(n)`
  ([app/static/app.js](app/static/app.js)); the label next to amounts is
  `CURRENCY_CODE`. Do not hand-format money or hard-code the label elsewhere
  (in HTML, mark the element with `data-currency`).
- **Period labels.** Computed once via `periodLabels()` so chart titles always
  reflect the actual current month/year. Don't add a second copy.
- **User feedback.** `toast()` for results of an action (visible whichever view
  or sheet is open); `setStatus()` for messages about the form inside the add
  sheet — validation, and a save the server rejected (`reportSaveProblem` adds
  a toast if the sheet was closed meanwhile); `setReportStatus()` for report
  load problems.
- **API response shape.** Always validated through Pydantic models in
  [app/schemas.py](app/schemas.py); never return raw dicts from data routes.

## 3. Functional decisions and unique attributes

| Theme | Decision | Where |
| ----- | -------- | ----- |
| Privacy | No third-party network calls from the server, and none from the app shell in the browser (only FastAPI's `/docs` page loads Swagger UI from a CDN). User data is never put in Cache Storage. | [app/static/index.html](app/static/index.html), [app/static/sw.js](app/static/sw.js) |
| Domain model | One flat table `expenses`. No categories table; category is a free-text string normalized on save via `normalize_category` and grouped case-insensitively in SQL. `GET /api/categories` returns existing normalized suggestions ordered by frequency. | [app/models.py](app/models.py), [app/schemas.py](app/schemas.py) |
| Reporting scope | The app reads the daily trend one month at a time and the monthly trend one year at a time (current by default, selectable); the API limits the trend only when `month` / `year` is sent. "Headline total" and "By category" are the current period (per the caller's `today`), or the whole picked month or year when it does not contain it. Tests assert all of it. | `summary()` in [app/main.py](app/main.py), [tests/test_api.py](tests/test_api.py) |
| Idempotency | `client_id` on create; replay returns `200` + original row. Rows without one are never deduplicated. | `create_expense` in [app/repository.py](app/repository.py) |
| Photos | Resized client-side to ≤480 px JPEG quality `0.72`. The server accepts only base64 JPEG/PNG/WebP/GIF data URLs (`_PHOTO_RE`), capped by `_MAX_PHOTO_LEN`. SVG is rejected. Photos open in an in-app lightbox because browsers block navigating to `data:` URLs. | [app/static/app.js](app/static/app.js), [app/schemas.py](app/schemas.py) |
| Offline | Shell from the service worker; data from a `localStorage` snapshot; writes through an idempotent outbox. Deletes are online-only. | "Offline model" above |
| Updates | Cache name derives from a content hash; the update banner applies it on the user's click. | `shell_version()` in [app/main.py](app/main.py), `registerSW` in [app/static/app.js](app/static/app.js) |
| Migrations | Additive ALTERs only; `_apply_lightweight_migrations` runs from `init_db`. | [app/database.py](app/database.py) |
| Deployment port | One knob (`APP_PORT`). Don't introduce per-side host/container vars. | [.env.example](.env.example), [docker-compose.yml](docker-compose.yml) |
| Error shape | 422 for validation errors (custom body without `input`), 404 for missing rows. Routes raise `HTTPException` directly. | [app/main.py](app/main.py) |

### Known limitations (deliberate, not bugs to "fix" in passing)

- **Money is stored as `FLOAT`.** Moving to integer minor units is a
  destructive migration (table rebuild) that needs its own plan.
- **No Background Sync.** The outbox is in `localStorage`, which a service
  worker cannot read; queued entries are sent while the app is open.
- **Deletes and edits are not queued offline**, and there is no edit endpoint.
- **Outbox writes are read-modify-write on `localStorage`.** The Web Lock only
  serialises flush passes, so two tabs changing the queue in the same few
  milliseconds could overwrite each other. Making that airtight means moving
  the outbox to IndexedDB.
- **A save the server stored but never answered** (lost response, timeout) is
  shown both as a *Pending sync* card and as a server row until the queue next
  syncs (normally the immediate retry). Deleting the server-row copy in that
  window is undone by that sync. `ExpenseRead` does not expose `client_id`, so
  the client cannot match the two.
- **No iOS launch images** and no dark theme.
- **Greeting name and the `Move money` / `More` / mail controls are
  placeholders** in the owner's chosen design; the latter are disabled.

### Pitfalls to watch

- **A new shell file must be added to `SHELL`** in
  [app/static/sw.js](app/static/sw.js) or it will not be available offline.
  (The cache *version* needs no attention — it is a content hash.)
- **No inline code or third-party origins in `index.html`.** The CSP blocks
  them and `test_shell_loads_no_third_party_or_inline_code` fails. Set styles
  through CSS classes or the CSSOM (`el.style.x = …`), attach handlers in JS.
- **Service workers, install prompts and `crypto.randomUUID` need a secure
  context.** Over plain HTTP on a LAN address the app runs as an ordinary web
  page: no offline shell, no install. `newClientId` has a fallback for that
  case; do not remove it.
- **`SPENDIT_DB_PATH` must be set before `app.*` import.** This is what
  [tests/conftest.py](tests/conftest.py) is doing; a new test module that
  imports `app.*` at module top is fine because `tests/__init__.py` makes
  `conftest` run first.
- **`fastapi.testclient` requires `httpx`.** Already in
  [requirements-dev.txt](requirements-dev.txt); don't drop it. Current
  Starlette prints a `StarletteDeprecationWarning` on every test run saying
  `httpx` is deprecated there in favour of `httpx2`; it is only a warning, and
  switching is a dev-dependency change for whenever it becomes an error.
- **Starlette is an unpinned transitive dependency.** FastAPI's own version
  range decides which Starlette gets installed, so an old FastAPI pin can hold
  Starlette on a release with known advisories. When bumping dependencies, run
  `pip-audit -r requirements.txt` and raise the FastAPI pin if Starlette is
  flagged.
- **SQLite `func.strftime` is dialect-specific.** Swapping to Postgres means
  revisiting `_PERIOD_FORMATS` in [app/repository.py](app/repository.py).
- **Python's JSON parser accepts `Infinity` and `NaN`.** Any new float field
  needs `allow_inf_nan=False`, or one bad row makes every aggregate fail to
  serialize.
- **Python ints are unbounded; SQLite's are 64-bit.** An integer taken from
  the URL needs an upper bound (`_SQLITE_MAX_INT` in
  [app/main.py](app/main.py)) or a huge value becomes an `OverflowError` and
  a 500.
- **`localStorage` is small (~5 MB) and synchronous.** Keep photos out of the
  snapshot and keep the snapshot bounded (`SNAPSHOT_MAX_BUCKETS`).
- **Photo data URLs inflate row size.** Always resize on the client; never
  accept full-resolution images. The list endpoint returns photos inline, so
  keep list pages small.
- **No Alembic.** Renaming or dropping a column requires a manual SQLite
  table-rebuild dance — don't pretend the lightweight helper covers that.
- **Compose port literals.** Don't reintroduce a hard-coded `61700:61700` line;
  use `${APP_PORT:-61700}` on both sides.
- **`.env.*` is git-ignored except `.env.example`.** Keep the `!.env.example`
  exception; without it the template silently stops shipping.

## 4. How to add functionality (engineering playbook)

### The change loop

1. **Read** the relevant route in [app/main.py](app/main.py), follow it into
   [app/repository.py](app/repository.py), and check the schema in
   [app/schemas.py](app/schemas.py).
2. **Run the existing tests** (`python -m pytest -q`) to confirm a green
   baseline.
3. **Write the failing test first** in the matching `tests/test_*.py` file.
4. **Implement** the smallest change that turns the test green, preserving
   layering rules below.
5. **Re-run all tests**, flake8, and `node --check` on any JS you touched.
6. **For frontend changes, exercise the app in a real browser** — there are no
   automated browser tests. Check the flow online, offline (DevTools → Network
   → Offline, then reload), and after reconnecting.
7. **Update docs** only when behavior or contracts change (this file +
   [README.md](README.md), in the same commit).
8. **If the schema changed**, add the additive migration in
   [app/database.py](app/database.py).

### Layering rules

```
app.main  -->  app.repository  -->  app.models  -->  app.database
            \                    /
             ->  app.schemas  <-
```

- Routes (`app/main.py`) may depend on `repository`, `schemas`, `database`
  (only for `get_session`). They must **not** import `models` directly or
  build queries inline.
- `repository.py` may depend on `models`, `schemas`, and SQLAlchemy. It is
  the only module that calls `session.execute / commit / scalar`.
- `schemas.py` depends on `pydantic` only; it never imports SQLAlchemy.
- `models.py` depends on `database.Base` only; no business logic.
- The frontend (`app/static/*.js`) talks to the API via `fetch` (the `API`
  object in app.js) and to `localStorage` through the outbox/snapshot helpers;
  nothing else.
- The service worker never reads, writes or caches `/api/*`.

### DRY rules — canonical single-source-of-truth locations

| Concern | Canonical location |
| ------- | ------------------ |
| Domain types / column definitions | [app/models.py](app/models.py) |
| API request/response shapes | [app/schemas.py](app/schemas.py) |
| Category normalization | `normalize_category()` in [app/schemas.py](app/schemas.py) (mirrored by `normalizeCategory` in app.js; both must stay idempotent) |
| All SQL | [app/repository.py](app/repository.py) |
| Date-window filter (`start` / `end`) | `_in_range()` in [app/repository.py](app/repository.py) |
| Period bucket formats (`%Y`, `%Y-%m`, `%Y-%m-%d`) | `_PERIOD_FORMATS` in [app/repository.py](app/repository.py) |
| Client-side state | `state` in [app/static/app.js](app/static/app.js) |
| Currency formatting and label | `fmt()` and `CURRENCY_CODE` in [app/static/app.js](app/static/app.js) |
| Period labels (UI strings) | `periodLabels()` in [app/static/app.js](app/static/app.js) |
| What a report covers with no range | `report_windows()` in [app/repository.py](app/repository.py) |
| Month / year a report is pointed at | `state.picked` and `requestedScope()` in [app/static/app.js](app/static/app.js) |
| `localStorage` keys | `OUTBOX_KEY`, `SNAPSHOT_KEY`, `CHANGED_KEY` in [app/static/app.js](app/static/app.js) |
| Deployment port | `APP_PORT` in [.env.example](.env.example) |
| DB path | `$SPENDIT_DB_PATH` (`DB_PATH` in [app/database.py](app/database.py)) |
| Service-worker shell list | `SHELL` array in [app/static/sw.js](app/static/sw.js) |
| Service-worker cache version | `shell_version()` in [app/main.py](app/main.py) |
| "Keep and retry" rule for failed writes | `isRetryable()` in [app/static/app.js](app/static/app.js) |
| Shell security headers | `_SHELL_HEADERS` in [app/main.py](app/main.py) |

Do not duplicate any of the above. Reuse the existing module/function instead
of inlining a literal.

### Extension points

- **New report period** (e.g. weekly): add a key to `_PERIOD_FORMATS`, extend
  `current_period_range` and `report_windows` (all in
  [app/repository.py](app/repository.py)), add the literal to `Literal[...]`
  in `summary()` ([app/main.py](app/main.py)), add a `data-period` chip in
  [app/static/index.html](app/static/index.html), and extend `periodLabels()`,
  `currentBucketKey()`, the bucket-label helpers, `windowKind()` (if the new
  period is read through a window) and the period list in
  `warmSummarySnapshots()` in app.js.
- **New API endpoint**: add a route in [app/main.py](app/main.py); push all DB
  work into a new function in [app/repository.py](app/repository.py); add
  request/response schemas to [app/schemas.py](app/schemas.py). If the app
  should show its data offline, add it to the snapshot.
- **New nullable column**: add a `mapped_column(...)` in
  [app/models.py](app/models.py), an additive `ALTER TABLE` branch in
  `_apply_lightweight_migrations`, and (if user-facing) fields on
  `ExpenseCreate` / `ExpenseRead`. Extend
  `test_lightweight_migration_upgrades_legacy_schema`.
- **New static asset**: add it under [app/static/](app/static) and, if the app
  needs it offline, to the `SHELL` array. Nothing else — the cache version
  follows the content.
- **Upgrading Chart.js**: replace `app/static/vendor/chart.umd.js` with
  `dist/chart.umd.js` from the npm release and delete its trailing
  `//# sourceMappingURL=` line (the map is not shipped).

### Avoiding over-engineering

- No new runtime dependencies without a concrete justification tied to a
  feature in flight. The runtime stack is intentionally four packages.
- No DI framework, no service layer, no Alembic, no node bundler.
- No drive-by refactors on files you didn't otherwise need to touch.
- No comments or docstrings on unchanged code.
- Validate at boundaries (Pydantic schemas at the HTTP layer); don't sprinkle
  defensive checks in repository or model code.

### Tests — what to add, where

| Kind of change | File | Style | Framework / fixtures |
| -------------- | ---- | ----- | -------------------- |
| New repository function, aggregation or migration | [tests/test_repository.py](tests/test_repository.py) | Unit, direct call | `db_session` fixture |
| New route, status code, header or response shape | [tests/test_api.py](tests/test_api.py) | Integration via `TestClient` | `client` fixture |
| New static file, manifest or service-worker change | [tests/test_static.py](tests/test_static.py) | Asserts `GET` + headers/body | `client` fixture |

Conventions:

- Use the `_make(db_session, ...)` helper in
  [tests/test_repository.py](tests/test_repository.py).
- Use `_seed(client, [...])` for HTTP integration setup in
  [tests/test_api.py](tests/test_api.py).
- Schema is dropped/recreated **before each test** by the autouse
  `_fresh_schema` fixture ([tests/conftest.py](tests/conftest.py)) —
  do not write tests that assume cross-test state.
- Use `pytest.mark.parametrize` for table-driven cases (already common).
- Frontend behavior is not covered by automated tests; `test_static.py` only
  guards what is served. Verify UI and offline flows by hand in a browser.

### Documentation

In the same commit as a behavior or contract change, update:

- This file (`AGENTS.md`) — only if architecture, conventions, or pitfalls
  change.
- [README.md](README.md) — if user-facing behavior, deploy steps, or the API
  table changes.

Do **not** create new markdown files. There is no `CHANGELOG.md`,
`ARCHITECTURE.md`, or `ADRs/` directory and adding one is over-engineering for
a project this size.

### Applicable checklists

- **Security:** never log or echo photo payloads, request bodies, or DB rows.
  Don't add unauthenticated write endpoints beyond the existing ones. Don't
  loosen the photo validator or the shell CSP. Render user-supplied text with
  `textContent`, never `innerHTML`.
- **Database migrations:** additive only via the lightweight helper. For
  destructive changes, plan a one-shot rebuild script and document it.
- **PWA:** new offline-critical files go in `SHELL`; nothing user-specific goes
  in Cache Storage; the worker must not call `skipWaiting()` on its own.

### Pre-merge checklist

- [ ] `python -m pytest -q` is green (189+ tests).
- [ ] `python -m flake8 app tests` is clean (config in [.flake8](.flake8),
      `max-line-length = 100`).
- [ ] `node --check app/static/app.js` and `node --check app/static/sw.js` pass.
- [ ] New routes have at least one happy-path and one validation-error test.
- [ ] New repository functions have a unit test with the `db_session` fixture.
- [ ] If models changed: model + migration branch + test all in the same commit.
- [ ] If a shell file was added: it is listed in `SHELL` in
      [app/static/sw.js](app/static/sw.js).
- [ ] If the frontend changed: checked in a browser online, offline, and after
      reconnecting, with no Content-Security-Policy errors in the console.
- [ ] If port handling changed: `APP_PORT` flow still works
      (`APP_PORT=9000 docker compose config` shows `target: 9000` *and*
      `published: "9000"`; default is `61700`).
- [ ] No new runtime dependency without justification.
- [ ] [README.md](README.md) and this file updated if behavior or contracts
      changed.
- [ ] No new markdown files.

## Quick orientation checklist for a new agent

Read in this order, then run the baseline:

1. [README.md](README.md) — product framing and run instructions.
2. [app/main.py](app/main.py) — routes, lifespan, shell headers; the whole HTTP surface.
3. [app/repository.py](app/repository.py) — every query and aggregation.
4. [app/schemas.py](app/schemas.py) and [app/models.py](app/models.py) — wire format vs. storage.
5. [app/database.py](app/database.py) — engine, session, additive migrations.
6. [app/static/sw.js](app/static/sw.js) — short; the whole caching policy.
7. [app/static/app.js](app/static/app.js) — client state, outbox and snapshot, list, charts.
8. [tests/conftest.py](tests/conftest.py) plus one of [tests/test_api.py](tests/test_api.py) / [tests/test_repository.py](tests/test_repository.py).

Confirm the baseline:

```bash
python -m pip install -r requirements.txt -r requirements-dev.txt
python -m pytest -q
python -m flake8 app tests
node --check app/static/app.js && node --check app/static/sw.js
docker compose config           # validates compose without starting anything
```
