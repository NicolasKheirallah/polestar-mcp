#!/usr/bin/env node
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createStdioInputFilter } from './stdio-filter.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TokenProvider } from './auth.js';
import { BudgetMeter, MinuteWindowMeter } from './budget.js';
import { CachingTransport } from './caching-transport.js';
import { PolestarClient } from './client.js';
import { collectScopes, DOMAINS } from './domains.js';
import { createSubscriptionPoller, type SubscriptionDeps, type SubscriptionPoller } from './subscriptions.js';
import type { BindSuccess } from './bind.js';
import { domainToolSpecs } from './domain-tools.js';
import { aggregateToolSpecs } from './aggregate-tools.js';
import { advisorToolSpecs } from './advisor-tools.js';
import { historyToolSpecs } from './history-tools.js';
import { extraHistoryToolSpecs } from './extra-history-tools.js';
import { systemToolSpecs } from './system-tools.js';
import { registerTools, toolNames, type ToolSpec } from './tools.js';
import { accountIdLooksLikeClientId, InvalidConfigError, KNOWN_ENV_VARIABLES, loadConfig, loadEnvFileInto, unknownEnvFatal, unknownEnvVariables, type Config } from './config.js';
import { availabilityStandsDown, HistorySampler, SAMPLED_DOMAINS } from './sampler.js';
import { HistoryStore } from './history.js';
import { valueObservedAtMs } from './domain-data.js';
import { FixtureTransport, HttpTransport, type Transport } from './transport.js';
import { RetryingTransport } from './retrying-transport.js';
import { maskFailureResult, type ToolDeps } from './tool-output.js';
import { maskVinsInText } from './format.js';
import {
  completeVehicleResource,
  listVehicleResources,
  readVehicleResource,
  registerResources,
  type VehicleResource,
} from './resources.js';
import {
  buildInstructions,
  promptSpecs,
  promptVinCompleter,
  registerPrompts,
  type InstructionsInput,
  type PromptSpec,
} from './prompts.js';
import {
  createFetchHandlerForServer,
  createHttpHandlerForServer,
  MAX_HTTP_REQUEST_BYTES,
  payloadTooLargeBody,
  serveHttpListener,
  type HttpHandlerOptions,
} from './http.js';

export {
  buildInstructions,
  completeVehicleResource,
  listVehicleResources,
  MAX_HTTP_REQUEST_BYTES,
  payloadTooLargeBody,
  promptSpecs,
  readVehicleResource,
  type HttpHandlerOptions,
  type InstructionsInput,
  type PromptSpec,
  type VehicleResource,
};

const require = createRequire(import.meta.url);
const PKG_VERSION: string = require('../package.json').version;

/**
 * Candidate secrets files, in order. The project tree is deliberately absent:
 * a file holding a live token belongs outside a directory that gets zipped,
 * shared or committed. Set POLESTAR_ENV_FILE to point somewhere else.
 */
function secretsFileCandidates(env: NodeJS.ProcessEnv): string[] {
  const override = env.POLESTAR_ENV_FILE?.trim();
  if (override) return [resolve(override)];
  return [resolve(homedir(), '.config', 'polestar-mcp', '.env.secrets')];
}

/**
 * The stderr line for a failed background refresh.
 *
 * The request path carries the VIN, so a diagnostic about a cache refresh used
 * to write the identifier to stderr with POLESTAR_REDACT_VIN on. Masking the
 * path here keeps the diagnostic useful without widening the redaction promise.
 */
export function refreshFailureLine(url: string, message: string, redact: boolean): string {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    /* keep the raw value when it is not a URL */
  }
  return `background refresh failed for ${maskVinsInText(pathname, redact)}: ${maskVinsInText(message, redact)}`;
}

export interface Engine {
  config: Config;
  budget: BudgetMeter;
  minute: MinuteWindowMeter;
  cacheStats: CachingTransport['stats'];
  client: PolestarClient;
  tokenProvider: TokenProvider;
  store?: HistoryStore | undefined;
  sampler?: HistorySampler | undefined;
  log: (message: string) => void;
}

/** Compose the runtime. Exported so the chain itself can be assembled in a test. */
export function buildEngine(env: NodeJS.ProcessEnv): Engine {
  const config = loadConfig(env);
  // POLESTAR_LOG=json emits one JSON object per stderr line for operators who
  // tail the log with jq; every other value keeps the human line. Stdout still
  // carries only the MCP protocol.
  const jsonLog = env.POLESTAR_LOG?.trim().toLowerCase() === 'json';
  const log = (message: string): void => {
    // Protocol owns stdout; everything diagnosable goes to stderr.
    if (jsonLog) console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: message }));
    else console.error(`[polestar-mcp] ${message}`);
  };
  // A fixtures path that does not exist used to start and fail one call at a
  // time with a filesystem error, which reads like a data problem instead of a
  // configuration one. Fail before anything is served. (A dump missing only its
  // token response still fails later, as the fixture adapter documents.)
  if (config.fixturesDir !== undefined) {
    let isDirectory = false;
    try {
      isDirectory = statSync(config.fixturesDir).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new InvalidConfigError(
        'POLESTAR_FIXTURES_DIR',
        `${JSON.stringify(config.fixturesDir)} does not exist or is not a directory.`,
        'Point it at a captured dump directory (for example test/fixtures/dump for the shipped synthetic one), or unset it for live mode.',
      );
    }
  }
  // The optional ledger makes the daily count survive a restart and be shared
  // by two processes holding the same credential; without it the meter is the
  // in-memory count it always was. Identity is hashed by the ledger itself.
  const budget = new BudgetMeter(config.budgetLimit, {
    ledger:
      config.budgetLedgerPath === undefined
        ? undefined
        : { path: config.budgetLedgerPath, clientId: config.clientId, accountId: config.accountId },
  });
  const minute = new MinuteWindowMeter(config.budgetPerMinute);
  const store = config.historyDir ? new HistoryStore(config.historyDir) : undefined;

  let transport: Transport;
  const base: Transport = config.fixturesDir
    ? new FixtureTransport(config.fixturesDir)
    : new HttpTransport(config.timeoutMs);
  // Retry and metering belong to every live attempt, not to the cache flag:
  // metering used to live inside a wrapper composed only when the cache was on,
  // so POLESTAR_CACHE=off silently removed the daily guard, the per-minute guard
  // and every retry. The cache now wraps the retry layer instead of owning it.
  // Fixture reads stay unmetered and retry-free: they spend no quota.
  const inner: Transport = config.fixturesDir ? base : new RetryingTransport(base, { budget, minute });
  let tokenProviderRef: TokenProvider | undefined;
  const cache = new CachingTransport(inner, {
    onRefreshError: ({ url, message }) => {
      // A stale entry that cannot be refreshed is worth a line on stderr even
      // without debug on: the caller was served an answer it cannot tell is old.
      log(refreshFailureLine(url, message, config.redactVin));
    },
    onUnauthorized: (failedToken) => {
      tokenProviderRef?.invalidate(failedToken);
    },
    disabled: config.cacheDisabled || (config.fixturesDir !== undefined && store === undefined),
  });
  const cacheStats = cache.stats;
  transport = cache;

  const tokenProvider = new TokenProvider(transport, {
    tokenUrl: config.tokenUrl,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    scopes: config.scopes ?? collectScopes(),
  });
  tokenProviderRef = tokenProvider;
  const client = new PolestarClient(tokenProvider, transport, {
    baseUrl: config.baseUrl,
    accountId: config.accountId,
    allowLocation: config.allowLocation,
    // The client raises VIN_MISMATCH and AMBIGUOUS_VIN; a mask that stopped at
    // the tool text would leave the identifier in the failure path.
    redactVin: config.redactVin,
    ...(config.delegatedAccountId ? { delegatedAccountId: config.delegatedAccountId } : {}),
    ...(store === undefined
      ? {}
      : {
          // The cloud re-serves an unchanged metaEventId until the car reports
          // anew, so the store dedupes on it and files only grow when something
          // actually changed. Watching the client rather than the bytes means the
          // recorder sees the payload already unwrapped, with the change id read
          // out of the same Envelope the client just opened.
          onDomainRead: ({ vin, kind, name, data, metaEventId }) => {
            // observedAt is when this process made the read; valueObservedAt is
            // the car's own clock from the payload, so a fixture captured months
            // ago is not presented as a sample taken today. A local disk error
            // must not abort an already-succeeded live API read.
            try {
              store.append(vin, kind, name, { observedAt: Date.now(), valueObservedAt: valueObservedAtMs(data), metaEventId, data });
            } catch (err) {
              const detail = maskVinsInText(err instanceof Error ? err.message : String(err), config.redactVin);
              log(`history append failed for ${kind}/${name}: ${detail}`);
            }
          },
        }),
  });

  let sampler: HistorySampler | undefined;
  if (store) {
    const domainsToSample = config.sampleDomains !== undefined
      ? config.sampleDomains
          .map((name) => DOMAINS.find((d) => d.name === name))
          .filter((d): d is (typeof DOMAINS)[number] => d !== undefined)
      : SAMPLED_DOMAINS;
    // The sampler asks availability first and skips a car that reports itself
    // unreachable: polling an asleep car spends shared quota on answers the
    // cloud will re-serve unchanged.
    sampler = new HistorySampler(
      client,
      budget,
      async (vin) => {
        const availability = await client.domain(vin, 'telemetry', 'availability').catch(() => undefined);
        if (availabilityStandsDown(availability)) {
          const status = (availability as Record<string, unknown>).availabilityStatus;
          log(`sampler skipping ${vin}: availability reports ${status}`);
          return;
        }
        for (const domain of domainsToSample) {
          if (domain.name === 'availability') continue;
          if (domain.name === 'location' && !config.allowLocation) continue;
          await client.domain(vin, domain.kind, domain.name).catch(() => undefined);
        }
      },
      { intervalSeconds: config.historySampleSeconds, log },
    );
  }

  return { config, budget, minute, cacheStats, client, tokenProvider, store, sampler, log };
}

/**
 * One MCP surface and everything it started.
 *
 * Pollers used to live in a module-level array every surface pushed into, which
 * made a surface's lifetime unownable. HTTP mode builds one surface per request
 * and its teardown closed the transport and the server but never the poller it
 * had just created, so a stateless deployment kept one per request until a signal
 * arrived, while the comment beside that teardown and the docs both said
 * subscriptions were a stdio feature. A surface now closes what it opened, so
 * nothing about a resource outlives the thing that created it.
 */
export interface McpSurface {
  server: McpServer;
  /** Every tool this surface registered, which is the list the instructions name. */
  toolNames: readonly string[];
  /** Every prompt this surface registered; the history prompt exists only with a store. */
  prompts: readonly PromptSpec[];
  /** Prompt names, for a caller that only needs to know what answers prompts/list. */
  promptNames: readonly string[];
  /** The text the handshake returns. Built from the surface above, never hand-copied. */
  instructions: string;
  /** How many resource subscriptions this surface is polling for. */
  readonly subscriptions: number;
  /** Subscribe to a resource URI and start polling. The protocol handler calls this. */
  subscribe(uri: string): Promise<void>;
  unsubscribe(uri: string): void;
  /** Stop every poller this surface started, then close the session. Idempotent. */
  close(): Promise<void>;
}

/** The poller's clock, so a test need not wait a minute. Same hooks subscriptions.ts takes. */
export interface McpSurfaceOptions {
  pollerClock?: Pick<SubscriptionDeps, 'intervalMs' | 'setTimer' | 'clearTimer'>;
  /**
   * Whether this surface can keep a subscription alive. False for the stateless
   * HTTP mode, where the surface is closed as the response ends: a poller whose
   * first tick is a minute away can never fire, so accepting a subscribe request
   * and dropping it silently is worse than not advertising the capability. Stdio
   * defaults to true.
   */
  subscriptions?: boolean;
}

/**
 * The MCP surface: 15 humanized domain tools + aggregates + charging
 * advisor + system status (+ history tools when enabled), resources with VIN
 * completions and metaEventId-driven subscriptions, and starter prompts.
 * Every read tool carries readOnlyHint so clients can auto-approve.
 */
export function createMcpServer(engine: Engine, options: McpSurfaceOptions = {}): McpSurface {
  const subscriptionsAllowed = options.subscriptions !== false;
  const deps: ToolDeps = {
    client: engine.client,
    redactVin: engine.config.redactVin,
    vehicleLabels: engine.config.vehicleLabels,
    delegatedAccounts: engine.config.delegatedAccounts,
    units: engine.config.units,
    allowLocation: engine.config.allowLocation,
    ...(engine.config.tariffFile === undefined ? {} : { tariffFile: engine.config.tariffFile }),
  };

  // The registry is built before the server that advertises it. The instructions
  // used to be a hand-written copy of these names and limits, and had drifted:
  // they sent every agent to a `get_security_status` that was never registered.
  // Built once: the instructions below name the aggregates, and rebuilding the
  // registry inside that string meant one surface carried two copies of it.
  const includeCore = engine.config.toolsets.includes('core');
  const includeDomains = engine.config.toolsets.includes('domains');
  const includeHistory = engine.config.toolsets.includes('history');
  const aggregates = includeCore ? aggregateToolSpecs(deps) : [];
  const store = engine.store;
  const specs: ToolSpec[] = [
    ...(includeDomains ? domainToolSpecs(deps) : []),
    ...aggregates,
    ...(includeCore ? advisorToolSpecs(deps) : []),
    ...(includeCore
      ? systemToolSpecs({
          ...deps,
          budget: engine.budget,
          minute: engine.minute,
          cacheStats: engine.cacheStats,
          ...(store === undefined ? {} : { historyStore: store }),
          tokenExpiresAt: () => engine.tokenProvider.expiresAt(),
          fixtureMode: engine.config.fixturesDir !== undefined,
          ...(engine.sampler === undefined ? {} : { sampler: engine.sampler }),
        })
      : []),
    // Three derived history tools read only the local store: trips, a
    // cross-domain timeline and the weekly digest. They need the same store
    // and the location switch the aggregate reads honour.
    ...(store === undefined || !includeHistory
      ? []
      : [
          ...historyToolSpecs({ ...deps, store }),
          ...extraHistoryToolSpecs({
            ...deps,
            store,
            allowLocation: engine.config.allowLocation,
            backgroundSampling: engine.config.sample ? 'on' : 'off',
          }),
        ]),
  ];

  // The instructions are generated from the surface the process actually
  // registered: a hand-written copy had drifted and sent agents to a tool that
  // was never registered, and it promised a requestId on errors that do not
  // carry one. Built from the same values the registration used.
  const instructions = buildInstructions({
    aggregates: aggregates.map((spec) => spec.name),
    domainCount: DOMAINS.length,
    budgetLimit: engine.config.budgetLimit,
    minuteLimit: engine.minute.snapshot().limit,
    history: store !== undefined && includeHistory,
    units: engine.config.units,
    delegated: engine.config.delegatedAccounts.length > 0,
  });
  const prompts = promptSpecs({ history: store !== undefined && includeHistory, redactVin: engine.config.redactVin });

  const server = new McpServer(
    { name: 'polestar-mcp', version: PKG_VERSION },
    {
      instructions,
      // Advertise only what a sender exists for: nothing in this process sends
      // logging or list-changed notifications, and a client that waits for either
      // waits forever.
      capabilities: { resources: { subscribe: subscriptionsAllowed } },
    },
  );

  registerTools(
    server,
    engine.config.redactVin
      ? specs.map((spec) => ({
          ...spec,
          run: async (args: Record<string, unknown>, ctx) =>
            maskFailureResult(await spec.run(args, ctx), true),
        }))
      : specs,
  );
  if (engine.config.enableWrites) {
    // No v1 write endpoints exist yet; the flag is
    // the deliberate opt-in they will slot behind when Polestar ships them.
    engine.log('POLESTAR_ENABLE_WRITES is set, but the documented v1 API has no write endpoints, nothing registered.');
  }

  // Subscriptions: the SDK declares the protocol but not the bookkeeping. The
  // poller lives in subscriptions.ts, where the clock and the budget are
  // parameters instead of a closure. It is created here, by the same object that
  // closes it, rather than inside the resource registration: the thing that
  // starts a timer owns stopping it.
  const subscriptions: SubscriptionPoller = subscriptionsAllowed
    ? createSubscriptionPoller({
        read: (vin, kind, name) => engine.client.domain(vin, kind, name),
        budget: engine.budget,
        notify: (uri) => server.server.sendResourceUpdated({ uri }),
        log: engine.log,
        ...(options.pollerClock ?? {}),
      })
    : {
        size: 0,
        async subscribe() {
          throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Resource subscriptions are disabled in stateless HTTP mode: poll get_timeline or enable POLESTAR_SAMPLE and read the history tools instead.");
        },
        unsubscribe() {},
        async pollOnce() {},
        stop() {},
      };

  registerResources(server, engine, deps, subscriptions, subscriptionsAllowed);
  registerPrompts(server, prompts, promptVinCompleter(engine.client, engine.config.redactVin));

  return {
    server,
    toolNames: toolNames(specs),
    prompts,
    promptNames: prompts.map((spec) => spec.name),
    instructions,
    get subscriptions() {
      return subscriptions.size;
    },
    async subscribe(uri: string) {
      await subscriptions.subscribe(uri);
    },
    unsubscribe(uri: string) {
      subscriptions.unsubscribe(uri);
    },
    async close() {
      subscriptions.stop();
      await server.close();
    },
  };
}

export function createHttpHandler(
  engine: Engine,
  bind: BindSuccess,
  options: HttpHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  return createHttpHandlerForServer(engine, bind, () => createMcpServer(engine, { subscriptions: false }).server, options);
}

/** Web Fetch handler for edge and serverless runtimes (Cloudflare Workers, Deno, Bun). */
export function createFetchHandler(
  engine: Engine,
  bind: BindSuccess,
  options: HttpHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return createFetchHandlerForServer(engine, bind, () => createMcpServer(engine, { subscriptions: false }).server, options);
}

/** Serve the same MCP surface over Streamable HTTP (stateless mode). */
async function serveHttp(engine: Engine, port: number): Promise<void> {
  await serveHttpListener(
    engine,
    port,
    () => createMcpServer(engine, { subscriptions: false }).server,
    () => startSampler(engine),
    installShutdown,
  );
}

/**
 * Stop cleanly on a supervisor signal: the sampler stops taking quota calls,
 * the MCP session closes so clients see a real end-of-session instead of a
 * dead pipe, and the exit code says "stopped" rather than "crashed".
 */
function installShutdown(shutdown: () => Promise<void>, log: (message: string) => void): void {
  let closing = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      log(`${signal} received, shutting down`);
      const timer = setTimeout(() => process.exit(1), 5_000);
      timer.unref();
      void shutdown().then(() => process.exit(0), () => process.exit(1));
    });
  }
}

/**
 * Background sampling is opt-in (`POLESTAR_SAMPLE`): a sampler that runs
 * unattended spends a shared 10,000-call/day quota on nobody's behalf, so it
 * never starts itself. History still accrues from ordinary tool calls.
 */
function startSampler(engine: Engine): void {
  if (engine.sampler === undefined) return;
  if (!engine.config.sample) {
    engine.log('history store enabled, background sampling off, set POLESTAR_SAMPLE=on to sample within the daily budget');
    return;
  }
  void engine.sampler
    .start()
    .then((count) => engine.log(`background sampling on: ${count} vehicle(s) every ${engine.config.historySampleSeconds}s, budget-guarded`))
    .catch((err: unknown) => engine.log(`background sampling did not start: ${err instanceof Error ? err.message : err}`));
}

/** `--help` / `--version` on stderr and stdout respectively; stdout is protocol-only in server mode. */
function handleCliArgs(): boolean {
  const args = process.argv.slice(2);
  if (args.includes('--version') || args.includes('-v')) {
    console.log(PKG_VERSION);
    return true;
  }
  if (args.includes('--help') || args.includes('-h')) {
    // stdout is reserved for the protocol while serving, but these answers exit
    // before any transport is connected, so they belong on stdout like --version.
    // Writing help to stderr made `polestar-mcp --help > file` produce an empty file.
    console.log(helpText());
    return true;
  }
  return false;
}

/**
 * The `--help` text, generated from the configuration registry rather than
 * restated by hand.
 *
 * It used to show four hand-picked settings and claim every variable was listed
 * in `.env.example` while that file was short by five names. The complete list
 * now comes from KNOWN_ENV_VARIABLES, and the `.env.example` sentence no longer
 * asserts completeness, because the file is owned by the release lane and a
 * claim about it can go stale without this file changing.
 */
export function helpText(): string {
  return [
    `polestar-mcp ${PKG_VERSION}, read-only Polestar Data Portal MCP server over stdio (or Streamable HTTP).`,
    '',
    'There are no positional arguments; configuration is environment-only.',
    '  POLESTAR_CLIENT_ID / POLESTAR_CLIENT_SECRET / POLESTAR_ACCOUNT_ID   required for live mode',
    '  POLESTAR_FIXTURES_DIR=<dir>                        offline mode, no credentials needed',
    '  POLESTAR_HTTP_PORT=<port>                          serve Streamable HTTP instead of stdio',
    '  POLESTAR_ALLOW_LOCATION=false                      never request or return vehicle position',
    '',
    `Every variable the server reads (${KNOWN_ENV_VARIABLES.length} names):`,
    ...wrapNames(KNOWN_ENV_VARIABLES),
    '',
    'The same names are documented in .env.example and docs/getting-started.md, as a template to',
    'copy; real environment variables always win, and an unrecognized POLESTAR_* name is reported',
    'at startup because a typo is otherwise invisible.',
    `HTTP mode caps one request body at ${MAX_HTTP_REQUEST_BYTES / (1024 * 1024)} MiB; a larger body gets a 413 JSON error.`,
    'Docs: docs/getting-started.md, docs/tools-reference.md, docs/upstream-api.md.',
  ].join('\n');
}

/** Wrap the complete variable list over indented lines, so it stays readable and copyable. */
function wrapNames(names: readonly string[], width = 92): string[] {
  const lines: string[] = [];
  let current = '';
  for (const name of names) {
    if (current !== '' && current.length + 1 + name.length > width) {
      lines.push(current);
      current = name;
      continue;
    }
    current = current === '' ? name : `${current} ${name}`;
  }
  if (current !== '') lines.push(current);
  return lines.map((line) => `  ${line}`);
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Real env vars always win; the file only fills blanks. Skipped entirely in
  // fixture mode, which must not touch a live credential file to run offline.
  if (!env.POLESTAR_FIXTURES_DIR?.trim()) {
    for (const candidate of secretsFileCandidates(env)) {
      if (loadEnvFileInto(candidate, env)) {
        console.error(`[polestar-mcp] loaded local environment from ${candidate}`);
        // The file holds a live client secret. On a shared POSIX machine mode
        // 0644 means anyone who can read the home directory can mint tokens;
        // skip on win32 where Node reports 0666 for writable files.
        if (process.platform !== 'win32') {
          try {
            const mode = statSync(candidate).mode & 0o777;
            if (mode & 0o077) {
              console.error(`[polestar-mcp] WARNING: ${candidate} is readable/writable by group or others (mode ${mode.toString(8)}). Run: chmod 600 "${candidate}"`);
            }
          } catch {
            /* unreadable stat is not worth failing startup over */
          }
        }
        break;
      }
    }
  }

  const unknown = unknownEnvVariables(env);
  if (unknown.length > 0) {
    const detail = unknown.map((u) => (u.suggests ? `${u.name} (did you mean ${u.suggests}?)` : u.name)).join(', ');
    console.error(`[polestar-mcp] unrecognized variable${unknown.length > 1 ? 's' : ''}: ${detail}, the server does not read them, so whatever you wanted configured is not configured.`);
    if (unknownEnvFatal(env)) {
      // The same truthy decision config.ts already makes; spelling it out again
      // here meant one list living in two files.
      process.exit(1);
    }
  }

  const engine = buildEngine(env);
  if (accountIdLooksLikeClientId(engine.config)) {
    console.error('[polestar-mcp] POLESTAR_ACCOUNT_ID equals POLESTAR_CLIENT_ID. The gateway answers 403 AUTHZ_CLIENT_ID_MISMATCH when x-client-id is the OAuth client id; set POLESTAR_ACCOUNT_ID to the Account ID shown next to the Base URL in the Data Portal.');
  }
  engine.log(
    `${engine.config.fixturesDir ? 'fixture mode' : 'live'} · v${PKG_VERSION} · budget ${engine.config.budgetLimit}/day · cache ${engine.config.cacheDisabled ? 'off' : 'on'} · history ${engine.config.historyDir ? 'on' : 'off'}`,
  );
  if (engine.config.debug) {
    // Credentials are named by variable, never by value.
    engine.log(
      `debug: baseUrl=${engine.config.baseUrl} accountId=${engine.config.accountId === '' ? '(unset)' : 'set'} scopes=${engine.config.scopes?.length ?? 'derived'} timeoutMs=${engine.config.timeoutMs} minuteLimit=${engine.minute.snapshot().limit} units=${engine.config.units} redactVin=${engine.config.redactVin} allowLocation=${engine.config.allowLocation}`,
    );
  }

  if (engine.config.httpPort > 0) {
    await serveHttp(engine, engine.config.httpPort);
    return;
  }

  const surface = createMcpServer(engine);
  // Answer malformed lines and batches on the wire before the SDK transport sees
  // them: its read buffer drops invalid JSON silently and its message validator
  // rejects arrays without a reply.
  const filtered = createStdioInputFilter(process.stdin, process.stdout);
  const transport = new StdioServerTransport(filtered.input, process.stdout);
  transport.onerror = (error: Error) => engine.log(`stdio transport error: ${error.message}`);
  await surface.server.connect(transport);
  startSampler(engine);
  installShutdown(async () => {
    engine.sampler?.stop();
    filtered.dispose();
    await surface.close();
  }, engine.log);
  // Both numbers come from the surface and the config that the lines above
  // actually used: this line used to restate "10,000 calls/day" and a hand-copied
  // tool list naming status twice, so it was wrong under POLESTAR_BUDGET.
  engine.log(
    `ready: ${surface.toolNames.length} tools over ${DOMAINS.length} domains · rate limit ${engine.config.budgetLimit.toLocaleString('en-US')} calls/day`,
  );
}

// Compare realpaths: a global install or `npx` launches this file through its bin
// symlink, so argv[1] is the link while import.meta.url is the resolved file. The
// old direct comparison silently failed there, and the documented `npx polestar-mcp`
// path started a process that ran nothing at all.
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

const isDirect = invokedDirectly();
if (isDirect) {
  if (handleCliArgs()) process.exit(0);
  // stdout carries the JSON-RPC protocol, so nothing may be written there and
  // the process must not die on a rejection the transport cannot report.
  process.on('unhandledRejection', (reason) => {
    console.error('[polestar-mcp] unhandled rejection:', reason instanceof Error ? reason.message : reason);
  });
  main().catch((err: unknown) => {
    console.error('[polestar-mcp] fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
