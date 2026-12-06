# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow SemVer.

## Unreleased

## 0.5.0

### Added

- Prompt VIN completion and described arguments (`src/prompts.ts`, `src/server.ts`):
  every prompt argument carries a description and `vin` completes from the
  credential's vehicles via the SDK `completable` helper, masked when
  `POLESTAR_REDACT_VIN=1`. New always-registered `road-trip` prompt wiring
  distance, round-trip, and an optional 20 percent winter derate to
  `plan_trip_range` (29 default tools, 42 with history).
- Least-privilege scope advice: `get_scope_advice` (`src/system-tools.ts`) maps
  `POLESTAR_TOOLSETS` groups to the Domain scopes those tools read, printing a
  `POLESTAR_SCOPES` line that stops minting the full 15-scope token.
- Local tariff file: `POLESTAR_TARIFF_FILE` (`src/config.ts`, `src/advisor-tools.ts`)
  names a JSON price curve (`[{startsAt, price}, ...]` or `{"default": [...]}`)
  used as the default `plan_cheapest_charge` curve when the caller passes no
  prices. Read per plan call; the planner still never fetches prices over the
  network.
- Three history analytics tools (`src/history-tools.ts`, 13 history tools total):
  `get_efficiency_trend` (consumption slope with a 95 percent interval past 90
  days), `get_vampire_drain` (parked loss from odometer bookends), and
  `get_charge_curve` (mean charging power per 10 percent SoC band, thin bands
  marked). CSV export (`format: "csv"`) on `get_history`,
  `get_charging_sessions`, and `get_trips` returns the same rows as
  comma-separated values.
- Battery-health MCP Apps widget: `ui://polestar/battery-health`
  (`src/ui-apps.ts`) bound to `get_degradation_report`, same zero-CDN pattern
  as the car-status and charge-plan widgets.
- `polestar_status` attention line (`src/system-tools.ts`): with history enabled
  it names health warnings recorded in the last day from the local store, no
  live call spent.
- Availability-gated sampling (`src/server.ts`, `src/sampler.ts`): the sampler
  reads availability first and skips an unreachable car for the round, logging
  the skip; unreadable availability fails open. `POLESTAR_LOG=json` emits one
  JSON object per stderr line for log tailing.
- `mcpb/icon.svg` and manifest `icon` field; the desktop-bundle checklist no
  longer waits on artwork.

### Fixed

- The planner prices an hourly slot from the latest interval at or before the
  slot start instead of the file's first covering interval, so a 15-minute
  tariff curve prices the slot from its most recent quarter
  (`src/planner.ts`).
- `HistoryStore.append` records the dedupe id only after the durable write, so
  a failed append no longer marks its `metaEventId` as seen
  (`src/history.ts`, regression test in `test/history.test.ts`).
- History tools list pagination, resource fleet bound, and the stateless
  subscribe refusal now name the alternative (`get_timeline`, history polling,
  `get_fleet_status`) instead of stopping at the refusal.

## 0.4.0

### Added

- MCP Apps inline UI resources (`src/ui-apps.ts`, `src/resources.ts`, `src/tools.ts`):
  self-contained, zero-CDN HTML widgets (`ui://polestar/car-status` and
  `ui://polestar/charge-plan`, `text/html;profile=mcp-app`) bound to `get_car_status` and
  `plan_cheapest_charge` via `_meta.ui.resourceUri`.
- Two read-only EV intelligence tools (28 default tools, 38 with history):
  `get_fleet_status` (`src/aggregate-tools.ts`) for a one-call cached summary across up to
  10 visible vehicles, and `plan_trip_range` (`src/advisor-tools.ts`) for range and arrival
  SoC feasibility checks with optional round-trip, reserve, and weather derate.
- Three starter MCP prompts (`src/prompts.ts`): `departure-check` (always registered), plus
  `weekly-digest` and `charging-cost` when history is enabled.
- `POLESTAR_TOOLSETS` (`core`, `domains`, `history`) to trim exposed tool groups on
  token-constrained clients, and `POLESTAR_SAMPLE_DOMAINS` to configure which Domains the
  background sampler polls (`src/config.ts`, `src/server.ts`).
- `createFetchHandler()` (`src/http.ts`, `src/server.ts`): Web Fetch API handler export for
  Cloudflare Workers, Deno, Bun, and serverless runtimes with the same Host, Origin, Bearer
  token, and 413 size guards as the Node HTTP listener.
- Extended `mcpb/manifest.json` `user_config` with optional `units`, `redact_vin`,
  `vehicle_labels`, and `history_dir` settings.

### Fixed

- `planCheapestCharge()` now minimizes actual energy-weighted grid cost instead of an
  unweighted sum of hourly prices on fractional charging hours, and places the partial hour
  on the highest-priced chosen slot in non-contiguous fallback mode (`src/planner.ts`).
- Stale-while-revalidate refreshes in `CachingTransport` now report HTTP 4xx/5xx failures
  through `onRefreshError`, stop counting failed refreshes as successes, apply exponential
  backoff to prevent quota storms, evict oldest entries above `maxEntries`, and invoke
  `onUnauthorized` on HTTP 401 so `TokenProvider` invalidates revoked tokens
  (`src/caching-transport.ts`, `src/server.ts`).
- `TokenProvider.invalidate(failedToken)` now uses compare-and-swap so staggered concurrent
  401 responses on an old token cannot wipe out a freshly minted replacement (`src/auth.ts`,
  `src/client.ts`).
- `estimateCapacity()` in `src/cost-ledger.ts` no longer returns rejected out-of-range caller
  capacities when history estimates exist, and now emits the >20% discrepancy assumption on
  valid caller inputs; `priceAt()` now ignores non-finite prices.
- `HistoryStore` now uses unique per-process `wx` temporary files during retention rewrites,
  normalizes VINs to uppercase across client/store/subscriptions, reads bounded 64 KiB tails
  in `tailEventId()` while surviving torn trailing lines, caches missing `metaEventId` checks,
  exposes O(1) `hasAnyRecords()` for `readTimelineSources`, and sorts `degradationSeries` by
  value clock (`src/history.ts`, `src/client.ts`, `src/extra-history-tools.ts`).
- Passive `onDomainRead` history append errors are caught and logged to stderr instead of
  failing already-succeeded live API reads (`src/server.ts`).
- `get_history` now renders all 14 `telemetry/exterior` fields (instead of `{}`), retains
  plural `lightWarnings` on `telemetry/health`, and strips `vin` in `charging/is-at-charge-location`
  and fallback renderers (`src/history-tools.ts`).
- `domainView('health')` now includes `warnings: activeWarnings(payload)` and
  `domainView('availability')` strips undefined fields (`src/domain-view.ts`).
- `get_timeline` now includes `telemetry/exterior` and emits the unsampled-domains note when
  health or charging settings have never been recorded (`src/timeline.ts`).
- `weeklyDigest()` no longer contradicts itself when warnings appeared and cleared in the
  same window (`src/digest.ts`), and `nestedUpdatedAtMs()` selects the newest nested
  `updatedAtTimestamp` instead of the first (`src/domain-data.ts`).
- `humanizeEnum()` now maps `*_UNSPECIFIED` to `Unknown` (keeping `HEATING_INTENSITY_UNSPECIFIED`
  as `Off`), `get_exterior` prose reflects `tailgateLock`, `parking-climate-timer` prose
  tolerates non-array payloads and shows normalized padded hours, `repeat` and UTC offset,
  and location/timeline speed honors `POLESTAR_UNITS=mi` (`src/format.ts`, `src/timeline.ts`).
- `RetryingTransport` now propagates remaining `totalDeadlineMs` to `HttpTransport` and waits
  out short per-minute windows on the final attempt (`src/retrying-transport.ts`,
  `src/transport.ts`); `MinuteWindowMeter` now enforces a true rolling 60-second window and
  `BudgetMeter.consume()` reads the ledger once per call (`src/budget.ts`).
- `SubscriptionPoller` now guards against `stop()`/`unsubscribe()` races during in-flight
  reads and refuses `LOCATION_DISALLOWED` subscriptions (`src/subscriptions.ts`).
- `parseResourceUri()` now requires the `polestar:` scheme, `readVehicleResource()` matches
  domains case-insensitively and unmasks unique redacted VIN completions, `serveHttp` awaits
  `guarded.close()` on shutdown, `clientCapturingDomain` unsafe cast is removed, `DomainKind`
  type cycle is removed, `config.ts` reuses `FALSEY_ENV`/`TRUTHY_ENV`, and `stdio-filter.ts`
  caps buffered lines at 4 MiB.
- Hardened Windows compatibility (`process.platform !== 'win32'` guard on POSIX `chmod 600`
  warning and `test/history-mode.test.ts`, cross-platform `scripts/capture.ts` and
  `scripts/server-for-inspector.ts`, plus `macos-latest` and `windows-latest` CI legs),
  fixed 30s crash hangs in `scripts/demo.mjs` and `scripts/stdio-client.ts`, fixed
  `scripts/check-tool-refs.mjs` error handling, added `mcpb/manifest.json` to
  `scripts/check-version.mjs`, made `Dockerfile` `HEALTHCHECK` HTTP-aware, added `smoke-http`
  to `release.yml` and `node-floor`, added `npm audit` to CI and `docker` to Dependabot,
  extracted `src/resources.ts`, `src/prompts.ts` and `src/http.ts` from `src/server.ts`,
  skipped unused `SubscriptionPoller` allocation in stateless HTTP mode, added
  `structuredContent.data` and masked `vin` to Wave-1/Wave-2 history tools and `list_domains`,
  honored `POLESTAR_UNITS=mi` in `get_degradation_report` and `get_service_forecast`,
  deduplicated the charging state line in `get_car_status`, title-cased domain tool titles,
  and corrected release, development and getting-started documentation drift.

### Security

- Pinned `actions/checkout` and `actions/setup-node` in `.github/workflows/ci.yml` and
  `.github/workflows/release.yml` to immutable commit SHAs, pinned `Dockerfile`
  `node:22-alpine` stages to a `@sha256` digest, aligned `@types/node` to `^20.11.0` to
  match `engines.node`, and added `analysis/` to `.gitignore`.
- Split `.github/workflows/release.yml` into an unprivileged `verify` job and a `publish` job
  so `NPM_TOKEN` is scoped strictly to `npm publish`, and pinned `mcp-publisher` to a fixed
  release tag with `curl -fsSL` and SHA-256 checksum verification against `checksums.txt`.
- History tools now verify explicit VINs against the active account's cached `vehicles()` list
  before querying local `HistoryStore`, refusing unauthorized cross-account or post-revocation
  reads with `AUTHZ_VIN_UNAUTHORIZED` (`src/vehicle-read.ts`, `src/history-tools.ts`,
  `src/extra-history-tools.ts`).
- HTTP Origin validation now enforces exact normalized `scheme://host[:port]` matching when
  `POLESTAR_HTTP_ALLOWED_ORIGINS` is configured instead of stripping scheme/port or implicitly
  admitting localhost, and wildcard IPv6 `Host` validation preserves brackets (`src/bind.ts`).
- `maskVinsInText()` now masks lowercase VINs (with digit lookahead), `resolveVinOrAsk()`
  rejects colliding masked VINs in `inputResponses`, `POLESTAR_ALLOW_LOCATION=false` hides
  `telemetry/location` from resource listing and completions, and `scripts/capture.ts` writes
  raw captures with `0700`/`0600` permissions.

### Added

- The handbook's live probe findings, consumer API design note, and write endpoint
  safety design as markdown docs: `docs/live-contract-findings.md`,
  `docs/consumer-adapter-note.md`, `docs/write-endpoints.md`.
- `test/posture.test.ts`, which holds the two rules this server is defined by: that
  `POLESTAR_ENABLE_WRITES` still registers nothing, and that the consumer app API the
  captured dump proves works stays a design note. Both carry positive controls.
- `UNKNOWN_DOMAIN`, a minted code for a Domain named to `get_history` that the registry
  does not have. `list_domains` is named in its hint, as for every minted code.

- An offline demo that works from a checkout and from the packed package:
  `npm run demo` (plain Node, no tsx, spawning `build/server.js` against the shipped
  synthetic dump) and `npm run demo-dump` (the contributor variant, which now defaults to
  `test/fixtures/dump` instead of the parent directory). The published `files` list now
  carries the demo script and the synthetic dump, so the packaged README command is real.
- A tag-driven release workflow with `npm publish --provenance` and an MCP Registry publish
  step, plus `mcpName` in `package.json` and `server.json` in the current 2025-12-11
  registry shape. Publishing is prepared but blocked on owner npm credentials and on npm
  name availability; the workflow reports the skipped publish instead of failing the tag.
- `scripts/check-version.mjs` and `scripts/validate-server-json.mjs`, wired into CI and
  covered by `test/docs-gates.test.ts`.
- CI jobs for a Node floor matrix at 20.11, 22 and 24, a pack-and-install smoke of the real
  tarball, and a Docker build that checks the image runs as a non-root user with a
  healthcheck. The `Dockerfile` gained `USER node`, a `HEALTHCHECK`, OCI labels and a
  `.dockerignore`.
- Coverage floors in `npm run coverage`: lines 90, branches 80, functions 85.

- `docs/privacy.md` and `docs/reviewer-pack.md`, linked from the README: the privacy policy
  describes local-only processing, the credential model and the owner's controls, and the
  reviewer pack carries the sample-data statement, the three example prompts, the
  directory-policy checklist and the distribution status.
- Claude Desktop bundle metadata in `mcpb/manifest.json` and the owner build checklist in
  `docs/bundle.md`. The manifest declares the three credentials as `user_config` fields (the
  secret sensitive), maps them to `POLESTAR_*`, and points `privacy_policies` at the privacy
  policy. Building the `.mcpb` is blocked on the `mcpb` CLI and a desktop host.
- `scripts/smoke-bin.ts` now closes stdin, asserts every exit code against the real child
  status, checks the executable mode instead of setting it, and proves with a positive
  control that it can see a nonzero exit. The check drops from about 20 seconds to about 0.5.
- `.env.example` lists every `POLESTAR_*` variable the server reads, and the envvars gate now
  checks it as a third document. CONTRIBUTING and the development notes give the Node 20.11
  floor, the new scripts and the new CI jobs; `package.json` ships `docs/` and `mcpb/` so the
  packaged README links resolve.

- `get_charging_setup`, one cached call over the seven charging settings, each with its data
  age and with unreported settings named rather than omitted.
- `get_departure_readiness`, which answers whether the car can be charged to its target and
  preconditioned by a departure time, names the latest charge deadline, and refuses to guess
  when only a one-shot timer without a date is configured.
- `list_vehicle_domains`, which reports which of the 15 domains this vehicle reports, as
  reported, absent, refused by `POLESTAR_ALLOW_LOCATION` or failed, with data ages. It costs
  up to one cached read per domain on a cold cache, and its structured data names the counts.
- Five history tools: `get_charging_cost` (session energy and cost against caller-supplied
  prices, with the capacity source, efficiency and every missing price stated),
  `get_warning_changes` (warnings appearing or clearing, with unobserved periods named),
  `get_service_forecast` (which of the car's two service limits arrives first, plus an
  odometer rate), `get_settings_history` (charging setting changes dated by the value clock),
  and the derived views below.
- `get_trips` (odometer-derived trips with gaps and resets named), `get_timeline` (a
  cross-domain timeline of what changed over a window, location only when allowed) and
  `get_weekly_digest` (seven-day digest that says the week was not observed rather than quiet
  when the store is empty). All three read only the local store.
- `POLESTAR_BUDGET_LEDGER`, an absolute path to a JSON file that keeps the daily live-call
  count across restarts and processes; unset keeps the meter in memory.

- `tools/list` fell from 44,837 to about 29,950 bytes at the 23-tool surface after one compact
  output schema replaced the 26 repeated copies and the endpoint/scope suffix left the domain
  descriptions (the mapping is still printed by `list_domains`).
- `POLESTAR_HTTP_ALLOWED_ORIGINS` admits browser origins in HTTP mode; unset keeps the
  same-host-origin rule, and a forged `Host` is refused either way.

### Changed

- Which vehicle a call is about, and how its domains are read, now come from one module
  (`src/vehicle-read.ts`). Every tool that takes a `vin` asks the client which vehicle to read
  when the credential sees several, instead of answering `AMBIGUOUS_VIN` the way the
  aggregates, the advisor and the history tools used to.
- `delegated_account_id` is accepted by every tool that reads a car, not by the fifteen
  domain tools alone, where the SDK dropped the argument rather than refusing it.
- A `polestar://` resource read is now the same read as the `get_*` tool for that domain, so
  it carries the data age, the owner label and the VIN redaction rule it lacked, and a
  domain the car does not report reads the same through both surfaces.

- HTTP mode serves both protocol eras from one listener through the SDK's handler entry:
  2025-era clients keep the stateless per-request path, and 2026-07-28 clients get the
  per-request envelope, `server/discover` and the modern tool listing from the same registry.
  stdio keeps the 2025 handshake. A modern request without its envelope is refused with the
  missing keys named rather than silently downgraded.
- The Node floor is now `>=20.11.0` because `scripts/capture.ts`,
  `scripts/verify-fixtures.mjs` and `scripts/server-for-inspector.ts` use
  `import.meta.dirname`; the README badge, getting started, development notes and the
  v0.3.0 release note now match.
- `docs/check-docs.mjs` links gate scans CONTRIBUTING, SECURITY, CHANGELOG,
  `docs/releases/**` and README instead of only `docs/*.md`; the envvars gate reads every
  `src` file with a digit-safe name pattern and checks README as well as getting started.
- `SECURITY.md` states which surfaces `POLESTAR_REDACT_VIN` masks and names the three
  exceptions: the resource URI identity, `raw: true`, and on-disk history paths.

- **Breaking for clients that read `structuredContent.message`:** a successful result sends
  its rendered text once in `content`, plus structured data in `structuredContent.data` where
  a tool populates one. `structuredContent.message` is emitted only for failures, where it
  differs from the text. Clients should read the content text or the structured data.
  `list_vehicles` returns `{count, vehicles}` and the stdio smoke asserts the count matches.
- Tool arguments are validated strictly: an unknown argument is now refused by name instead
  of being dropped, so a misspelled `vin` no longer reads the default car in silence.
- The 15 domain tool descriptions are short routing text again; `list_domains` remains the
  endpoint and OAuth scope map. `docs/tools-reference.md` says so instead of claiming every
  description embeds the route.
- History answers state their clock and their span: `get_history` dates a line by the value
  clock when recorded and shows a paging marker, the degradation report requires at least
  5 samples over at least 7 days before calling the result an estimate, and charging sessions
  label the with-gaps interval a span rather than a duration.

### Fixed

- `POLESTAR_ALLOW_LOCATION=0` now also refuses recorded position history: `get_history`
  for `telemetry/location` returned stored coordinates while every live read, the
  location resource, the timeline and the digest honoured the switch.
- The history store is created owner-only (files `0600`, per-vehicle directories `0700`),
  an existing loose file is tightened on the next append, and a retention rewrite keeps
  the same mode. It previously inherited the umask, and a rewrite could undo a manual
  `chmod 600`.
- `POLESTAR_REDACT_VIN=1` now covers a VIN echoed by an upstream error message, a
  caller-supplied VIN in prompt text, the identifier echoed by `INVALID_VIN`, and the
  request path in a failed background-refresh log. The mask also applies to a mistyped
  VIN carrying a forbidden letter, which the VIN-shaped pattern alone missed.
- stdio answers a malformed JSON line with `-32700` and a JSON-RPC batch with `-32600`
  instead of dropping both silently. Batching is refused rather than reimplemented,
  because MCP removed it in 2025-06-18.
- `resources/read` with malformed percent-encoding returns `-32602` rather than
  `-32603`.
- `npm audit --omit=dev` reports no advisories. `hono` and `@hono/node-server` were
  updated past the `serveStatic` path double-decode advisory, which this server never
  imported.
- `resources/subscribe` was accepted over stateless HTTP and could never be delivered: the
  surface that would poll is closed as its response ends, so its first tick a minute later
  fired into a closed transport. HTTP mode now advertises `subscribe: false` and does not
  register the two handlers. The smoke run asserts the refusal, and the stdio run now
  subscribes and unsubscribes for real.
- `polestar_status` reported `Cache: off (fixture mode serves local files)` from a branch that
  could not be reached: the engine always had a cache, so the test for `undefined` never
  succeeded, and the sentence was wrong anyway (fixture mode with history on caches). The
  cache now says whether it is on, and the arithmetic in that line, the budget line and the
  token clock are asserted rather than only the tool's name.
- `get_history` answered "No history records matched." for a Domain the registry does not
  have, because it re-spelled the Domain route with its own regex instead of asking the
  registry. It is now an `UNKNOWN_DOMAIN` error, distinct from a car that reported nothing.
- Two clocks bypassed the injected one: the token expiry in `polestar_status` and the three
  look-back windows in the history tools read `Date.now()` directly, so no test could place
  them. Both read `ToolDeps.nowMs` now.
- HTTP mode appended a subscription poller per request to a module-level list that only
  `SIGTERM` could drain. An MCP surface now owns the pollers it starts and stops them when it
  closes, which is what the response teardown already did for the transport.
- A stopped subscription poller left its targets in the map, so a restarted poller for the
  same URI was treated as still subscribed.

- The README, getting started, development notes and release note no longer promise an
  npm install or an offline demo that fails on a clean checkout. The release note uses the
  repository build path until the package is published.
- The 0.3.0 changelog no longer claims a logging notification the code never sends,
  undefined G2 to G7 gate names, or that the smoke run exercises all 26 tools.

### Verification

- Twelve claims that had nothing that could fail now do. Each new check was confirmed by
  breaking the protection it describes and watching it fail, one at a time.
- The fixtures containment refusal is kept and now testable: `isInside` is exported and
  asserted directly, with an honest note that no route reaches it today, because every path
  segment is a literal or a registry name.

### Removed

- `polestar-mcp-handbook.pdf`. Its other chapters already exist as the markdown
  docs set (getting started, tool reference, architecture, upstream API,
  development), which the CI gates keep in sync with the code; the PDF was a
  rendered snapshot of those plus the three new files.

## 0.3.0

Surface and reliability work against the Polestar Data Portal M2M API, verified with live
authenticated calls.

### Added

- `get_car_status`, `is_car_secure`, `get_needs_attention`, `get_charging_estimate`,
  `plan_cheapest_charge`, `list_domains`, `polestar_status`: aggregate and decision tools
  that replace sequences of individual domain reads.
- Opt-in local history store (`POLESTAR_HISTORY_DIR`) with `get_history`,
  `get_charging_sessions` and `get_degradation_report`, plus an opt-in background sampler
  (`POLESTAR_SAMPLE`) that never runs unless asked and stands down at 80 % of the daily budget.
- Per-minute request ceiling (`POLESTAR_BUDGET_PER_MINUTE`, default 100) alongside the daily
  budget; transient minute windows are waited out rather than surfaced, within the deadline.
- Response cache with per-domain TTLs, single-flight refresh and stale-while-revalidate.
- Streamable HTTP mode (`POLESTAR_HTTP_PORT`) with bearer authentication
  (`POLESTAR_HTTP_TOKEN`); refuses to bind a non-loopback interface without a token.
- MCP protocol surface: server `instructions`, `outputSchema` on every tool with a
  structured result envelope, `readOnlyHint` annotations, resources with VIN completion and
  subscriptions, prompts, graceful shutdown, `--help` / `--version`.
- An ambiguous VIN asks the client which vehicle to read through server-initiated
  elicitation, degrading to `AMBIGUOUS_VIN` when the client cannot be asked and
  `VIN_NOT_CHOSEN` when it declines.
- Per-call `delegated_account_id`, accepted only if allowlisted via
  `POLESTAR_DELEGATED_ACCOUNT_IDS`.
- `POLESTAR_ALLOW_LOCATION=false` blocks position at the request layer, not just its display.
- `POLESTAR_VEHICLE_LABELS` to name your cars; `POLESTAR_UNITS` for km/mi.
- `scripts/capture.ts` (refresh a capture and regenerate sanitized fixtures),
  `scripts/verify-fixtures.mjs`, `server.json`, Dockerfile, CI, `LICENSE` (MIT), `.env.example`.

### Changed

- Domain tools answer with a humanized summary and the data's age instead of a raw payload;
  `raw: true` returns the untouched API response.
- Tools are declarative specs registered by one module (`src/tools.ts`), so a handler is
  callable in a test without starting a server, and the domain read takes a registry row and
  an argument record instead of eight positional parameters.
- Each Domain's route, scope, cache lifetime, sampling decision and pinned key set live in
  one registry (`src/domains.ts`); the cache, the sampler, the fixture gate and the docs gate
  derive from it instead of keeping parallel lists.
- Payload shape is read through `src/domain-data.ts` and charging maths through
  `src/charge-model.ts`, so `get_charging_estimate` and `plan_cheapest_charge` can no longer
  disagree about kilowatts for the same vehicle.
- Failures return `isError: true` with a structured `{code, httpStatus, requestId, hint}`
  envelope instead of plain prose.
- `POLESTAR_ACCOUNT_ID` is now required in live mode. The gateway answers
  `403 AUTHZ_CLIENT_ID_MISMATCH` when `x-client-id` carries the OAuth client id, so the old
  fallback could not work.
- Secrets live outside the project tree (`~/.config/polestar-mcp/.env.secrets`); the
  hygiene gate treats any `.env*` file inside the repo as a finding.
- Fixture misses answer `NOT_FOUND`, deliberately distinct from a vehicle reporting no data.

### Fixed

- `activeWarnings()` missed nested warning objects, so `health.lightWarnings` (nineteen
  bulb positions) never reached `get_needs_attention`; it now walks nested structures.
- `Retry-After` was clamped to the local backoff cap, retrying sooner than the API asked.
- The background sampler was constructed but never started.
- The dotenv loader mishandled `export KEY=`, inline comments and quoted values containing
  `#`, which could make a complete-looking configuration fail.
- A trailing slash in `POLESTAR_BASE_URL` produced `//token`; invalid values now fail at
  startup rather than as an unexplained 404.
- Token expiry now respects the returned `tokenType`.

### Verification

Proven by the CI checks rather than restated here: typecheck, build, the unit suites, the
stdio, HTTP and bin smokes, the offline demo, fixture completeness, secret hygiene and the
documentation gates. The smoke run calls the 24 zero-argument tools plus `get_history`;
`plan_cheapest_charge` is covered by the planner unit tests. Fixtures cover 15/15 domains with
real response shapes, and the secrets gate also detects personal email, phone numbers,
precise coordinates and an endpoint dump parked in the tree.
