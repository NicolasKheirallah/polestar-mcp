import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isLoopbackHost } from './bind.js';
import { DOMAINS } from './domains.js';

export const DEFAULT_BASE_URL = 'https://pc-api.polestar.com/eu-north-1/data-portal/m2m';

export type ToolsetName = 'core' | 'domains' | 'history';
export const ALL_TOOLSETS: readonly ToolsetName[] = ['core', 'domains', 'history'];

export interface Config {
  clientId: string;
  clientSecret: string;
  /** Sent verbatim as `x-client-id`. The gateway rejects a token's own clientId here. */
  accountId: string;
  /** Sent as `x-delegated-account-id` when running third-party credentials on shared VINs. */
  delegatedAccountId?: string;
  /** Accounts a caller may name per tool call with `delegated_account_id`; empty means never. */
  delegatedAccounts: string[];
  baseUrl: string;
  tokenUrl: string;
  /** When set, all reads are served from captured JSON responses in this directory (offline fixture mode). No real credential is needed; the dump supplies a token response. */
  fixturesDir?: string;
  /**
   * Local JSON tariff file used as the default price curve by plan_cheapest_charge
   * when the caller passes no prices. Either an array of {startsAt, price} or an
   * object whose "default" key (else first array-valued key) holds one. Local
   * file only: the planner never fetches prices over the network.
   */
  tariffFile?: string;
  /** Hard deadline per HTTP request, ms. */
  timeoutMs: number;
  /** Disable the response cache. */
  cacheDisabled: boolean;
  /** Daily live-call ceiling; the server fails closed at the limit. */
  budgetLimit: number;
  /** Per-minute ceiling the API also publishes (100 req/min). */
  budgetPerMinute: number;
  /**
   * Persist the daily live-call count in this JSON file so a restart or a second
   * process continues from the same allowance instead of a fresh one.
   */
  budgetLedgerPath?: string;
  /** Explicit scope list override; defaults to the union of all domains. */
  scopes?: string[];
  /** Enable the local history store + background sampler in this directory. */
  historyDir?: string;
  /** Actually run the background sampler. Off by default: polling spends the shared quota. */
  sample: boolean;
  /** Seconds between sampler rounds (clamped 60..3600). */
  historySampleSeconds: number;
  /** Optional override of which Domains the background sampler polls. */
  sampleDomains?: string[];
  /** Which tool groups to expose on the MCP surface (default: core, domains, history). */
  toolsets: ToolsetName[];
  /** Owner-facing labels for VINs: "VIN=My Car;OTHER=Spouse's". Identity the API never returns. */
  vehicleLabels: Record<string, string>;
  /**
   * Mask VINs in rendered output and in the structured envelope. `raw: true` is the
   * deliberate exception: that payload is handed back exactly as the API sent it,
   * identifier included, because its purpose is upstream fidelity.
   */
  redactVin: boolean;
  /** Omit position entirely: `get_location` refuses and coordinates are stripped from aggregates. */
  allowLocation: boolean;
  /** POLESTAR_LOG=debug: extra stderr diagnostics. Nothing else reads the flag. */
  debug: boolean;
  /** Preferred distance unit for humanized output. */
  units: 'km' | 'mi';
  /** Scaffold for future write endpoints; registers nothing today. */
  enableWrites: boolean;
  /** Serve Streamable HTTP on this port instead of stdio (0 = stdio). */
  httpPort: number;
  /** Interface to bind in HTTP mode. Defaults to loopback. */
  httpHost: string;
  /** Bearer token required in HTTP mode; required before a non-loopback bind. */
  httpToken: string;
  /**
   * Cross-origin callers allowed to reach the HTTP listener, as absolute
   * origins. Empty means the request's own host only, which keeps the default
   * loopback listener closed to a web page that resolves a hostname to it.
   */
  httpAllowedOrigins: string[];
  /** Make an unrecognized POLESTAR_* variable fatal instead of a warning. */
  strictEnv: boolean;
}

export class MissingConfigError extends Error {
  constructor(missing: string[]) {
    super(
      `Missing environment variables: ${missing.join(', ')}. ` +
        `POLESTAR_CLIENT_ID and POLESTAR_CLIENT_SECRET come from the Polestar Data Portal ` +
        `(data-portal.polestar.com → Data Portal API tab → credentials), and POLESTAR_ACCOUNT_ID is the ` +
        `Account ID shown on that same page: it is a separate identifier, sent as the x-client-id header. ` +
        `You can put all three in ~/.config/polestar-mcp/.env.secrets (read at startup; override the path ` +
        `with POLESTAR_ENV_FILE). Alternatively set POLESTAR_FIXTURES_DIR to run offline against captured responses.`,
    );
    this.name = 'MissingConfigError';
  }
}

/** A configuration value was present but unusable, reported before any request is made. */
export class InvalidConfigError extends Error {
  constructor(variable: string, problem: string, guidance: string) {
    super(`Invalid ${variable}: ${problem} ${guidance}`);
    this.name = 'InvalidConfigError';
  }
}

/** Every variable the server reads, so an unrecognized one can be flagged instead of ignored. */
export const KNOWN_ENV_VARIABLES: readonly string[] = [
  'POLESTAR_CLIENT_ID', 'POLESTAR_CLIENT_SECRET', 'POLESTAR_ACCOUNT_ID', 'POLESTAR_DELEGATED_ACCOUNT_ID', 'POLESTAR_DELEGATED_ACCOUNT_IDS',
  'POLESTAR_BASE_URL', 'POLESTAR_M2M_TOKEN_ENDPOINT', 'POLESTAR_FIXTURES_DIR', 'POLESTAR_ENV_FILE', 'POLESTAR_TARIFF_FILE',
  'POLESTAR_TIMEOUT_MS', 'POLESTAR_BUDGET', 'POLESTAR_BUDGET_PER_MINUTE', 'POLESTAR_BUDGET_LEDGER', 'POLESTAR_CACHE', 'POLESTAR_SCOPES', 'POLESTAR_HISTORY_DIR',
  'POLESTAR_HISTORY_SAMPLE_SECONDS', 'POLESTAR_SAMPLE', 'POLESTAR_SAMPLE_DOMAINS', 'POLESTAR_TOOLSETS', 'POLESTAR_VEHICLE_LABELS', 'POLESTAR_REDACT_VIN', 'POLESTAR_ALLOW_LOCATION', 'POLESTAR_UNITS',
  'POLESTAR_LOG', 'POLESTAR_ENABLE_WRITES', 'POLESTAR_HTTP_PORT', 'POLESTAR_HTTP_HOST', 'POLESTAR_HTTP_TOKEN', 'POLESTAR_HTTP_ALLOWED_ORIGINS', 'POLESTAR_STRICT_ENV',
];

/**
 * Unrecognized `POLESTAR_*` names, each paired with the closest real one. A typo
 * in a variable the server never reads is otherwise invisible: the value is
 * simply absent and the behaviour silently stays at its default.
 */
export function unknownEnvVariables(env: NodeJS.ProcessEnv = process.env): Array<{ name: string; suggests?: string }> {
  const known = new Set(KNOWN_ENV_VARIABLES);
  const found: Array<{ name: string; suggests?: string }> = [];
  for (const name of Object.keys(env)) {
    if (!name.startsWith('POLESTAR_') || known.has(name) || env[name]?.trim() === '') continue;
    const suggests = closest(name, KNOWN_ENV_VARIABLES);
    found.push(suggests ? { name, suggests } : { name });
  }
  return found;
}

function closest(name: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestScore = -1;
  for (const c of candidates) {
    const score = commonPrefixLength(name, c) + commonPrefixLength(reverse(name), reverse(c));
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return bestScore >= 10 ? best : undefined;
}

const reverse = (s: string): string => [...s].reverse().join('');
function commonPrefixLength(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

/**
 * Loader for the local secrets file. Real environment variables always win; the
 * file only fills blanks.
 *
 * Handles the dotenv idioms a hand-rolled parser gets wrong: a leading
 * `export `, values quoted with either kind of quote, and trailing `#`
 * comments. A quoted value keeps its `#`, inside quotes it is data.
 */
export function loadEnvFileInto(file: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const declaration = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = declaration.indexOf('=');
    if (eq <= 0) continue;
    const key = declaration.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    // Parse the value quote-first, then handle comments. The previous order let a
    // trailing comment defeat quote detection (`K="a#b" # note` failed endsWith and
    // fell through to the comment branch, which only matched `#!`), so a real `#`
    // inside a quoted value was unreachable and the comment leaked into the value.
    const raw = declaration.slice(eq + 1).trim();
    let value: string;
    const quote = raw[0];
    if (quote === '"' || quote === "'") {
      const end = raw.indexOf(quote, 1);
      // Quoted: everything between the quotes is data, anything after is noise.
      // An unterminated quote keeps the remainder rather than dropping it silently.
      value = end > 0 ? raw.slice(1, end) : raw.slice(1).trim();
    } else {
      // Unquoted: whitespace before `#` starts a comment, so `pass#word` survives.
      const comment = /\s+#/.exec(raw);
      value = comment?.index !== undefined ? raw.slice(0, comment.index).trim() : raw;
    }

    const existing = env[key];
    if (existing === undefined || existing === '') env[key] = value;
  }
  return true;
}

/** Trim trailing slashes and prove the value is usable as a URL base. */
export function normalizeBaseUrl(raw: string, variable = 'POLESTAR_BASE_URL'): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new InvalidConfigError(
      variable,
      `${JSON.stringify(raw)} is not a valid absolute URL.`,
      'Expected for example https://pc-api.polestar.com/eu-north-1/data-portal/m2m',
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new InvalidConfigError(variable, `has scheme ${url.protocol}, expected https://.`, 'Check for a copied quote or a missing scheme.');
  }
  // A bearer token over plain HTTP is readable by anything on the path. A
  // loopback host is the one exception: it never leaves the machine, and the
  // fixture and smoke paths use it.
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new InvalidConfigError(
      variable,
      `uses http:// for ${url.hostname}, which sends the token in clear text.`,
      'Use https:// for any non-loopback host; http:// is accepted only for 127.0.0.1 or localhost testing.',
    );
  }
  return trimmed;
}

/**
 * `POLESTAR_TARIFF_FILE`: a local JSON price curve. Must be absolute and its
 * parent must exist, for the same reason as the ledger path: a relative path
 * resolves differently per working directory. The file itself is read per plan
 * call rather than at startup, so editing the tariff needs no restart; a
 * missing or unparseable file is a plan-time guidance message, not a startup
 * failure.
 */
function tariffPathOrThrow(env: NodeJS.ProcessEnv): string {
  const raw = env.POLESTAR_TARIFF_FILE?.trim() ?? '';
  if (raw.includes('\u0000')) {
    throw new InvalidConfigError('POLESTAR_TARIFF_FILE', 'contains a NUL byte.', 'Use a normal filesystem path ending in .json.');
  }
  if (raw.startsWith('~')) {
    throw new InvalidConfigError('POLESTAR_TARIFF_FILE', 'starts with ~, which is used literally here.', 'Use an absolute path to the JSON tariff file.');
  }
  if (!path.isAbsolute(raw)) {
    throw new InvalidConfigError('POLESTAR_TARIFF_FILE', 'is not an absolute path.', 'Use an absolute path so the file resolves the same from any working directory.');
  }
  return path.resolve(raw);
}

/**
 * `POLESTAR_BUDGET_LEDGER`: one JSON file that holds the daily live-call count so
 * a restart or a second process shares the credential's real allowance. The path
 * must be absolute and its parent must already exist: a relative path would name
 * a different file for every working directory, and a typo'd parent would
 * otherwise create a directory tree nobody asked for. The file itself does not
 * have to exist yet; the first write creates it.
 */
function budgetLedgerPathOrThrow(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.POLESTAR_BUDGET_LEDGER?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (raw.includes('\u0000')) {
    throw new InvalidConfigError('POLESTAR_BUDGET_LEDGER', 'contains a NUL byte.', 'Use a normal filesystem path such as /home/you/.local/state/polestar-mcp/budget.json.');
  }
  if (raw.startsWith('~')) {
    throw new InvalidConfigError(
      'POLESTAR_BUDGET_LEDGER',
      'starts with ~, which is used literally here (the shell does not expand a value read from a file).',
      'Use an absolute path such as /home/you/.local/state/polestar-mcp/budget.json.',
    );
  }
  if (!path.isAbsolute(raw)) {
    throw new InvalidConfigError(
      'POLESTAR_BUDGET_LEDGER',
      'is not an absolute path.',
      'Use an absolute path: a relative path resolves against each process working directory, so two processes would keep two counts.',
    );
  }
  const file = path.resolve(raw);
  let stats;
  try {
    stats = statSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') {
      throw new InvalidConfigError('POLESTAR_BUDGET_LEDGER', `names ${file}, whose parent is not a directory.`, 'Point the variable at a file under an existing directory.');
    }
    if (code !== 'ENOENT') {
      throw new InvalidConfigError('POLESTAR_BUDGET_LEDGER', `cannot be inspected (${code ?? 'unknown error'}).`, 'Check the path and its permissions.');
    }
    const parent = path.dirname(file);
    let parentStats;
    try {
      parentStats = statSync(parent);
    } catch {
      throw new InvalidConfigError('POLESTAR_BUDGET_LEDGER', `names ${parent}, which does not exist.`, 'Create that directory first, or point the variable at a file under an existing directory.');
    }
    if (!parentStats.isDirectory()) {
      throw new InvalidConfigError('POLESTAR_BUDGET_LEDGER', `names ${parent}, which is not a directory.`, 'Point the variable at a file under an existing directory.');
    }
    return file;
  }
  if (stats.isDirectory()) {
    throw new InvalidConfigError('POLESTAR_BUDGET_LEDGER', `${file} is a directory, not a JSON file.`, 'Point the variable at a file such as /home/you/.local/state/polestar-mcp/budget.json.');
  }
  if (!stats.isFile()) {
    throw new InvalidConfigError('POLESTAR_BUDGET_LEDGER', `${file} is not a regular file.`, 'Point the variable at a regular file that the server may create or replace.');
  }
  return file;
}

/**
 * A numeric setting that is only meaningful above zero. A zero or negative
 * value used to load and fail later inside a meter with a generic message; here
 * the variable and the fix are named before startup does anything.
 */
function positiveNumberEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  what: 'whole number' | 'number',
): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || (what === 'whole number' && !Number.isInteger(parsed))) {
    throw new InvalidConfigError(
      name,
      `${JSON.stringify(raw)} is not a positive ${what}.`,
      `Set ${name} to a positive ${what}, for example ${fallback}; remove it to use that default.`,
    );
  }
  return parsed;
}

/**
 * `POLESTAR_HTTP_ALLOWED_ORIGINS`: absolute origins, comma-separated. Parsed here
 * so a typo is a startup error instead of a guard that admits nothing or a
 * browser origin silently compared against a string the server never stored.
 */
function allowedOriginsOrThrow(raw: string | undefined): string[] {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return entries.map((entry) => {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new InvalidConfigError(
        'POLESTAR_HTTP_ALLOWED_ORIGINS',
        `${JSON.stringify(entry)} is not an absolute origin.`,
        'Use origins such as https://app.example.com, comma-separated; leave it unset to allow the request host only.',
      );
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      throw new InvalidConfigError(
        'POLESTAR_HTTP_ALLOWED_ORIGINS',
        `${JSON.stringify(entry)} is not an origin (scheme and host only).`,
        'Use origins such as https://app.example.com, comma-separated; leave it unset to allow the request host only.',
      );
    }
    return url.origin.toLowerCase();
  });
}

/** Port must be a real TCP port; a typo here otherwise starts a server on a nonsense socket. */
function httpPortOrThrow(env: NodeJS.ProcessEnv): number {
  const raw = env.POLESTAR_HTTP_PORT?.trim();
  if (raw === undefined || raw === '') return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new InvalidConfigError('POLESTAR_HTTP_PORT', `${JSON.stringify(raw)} is not a valid port.`, 'Use 0 for stdio or 1-65535 for HTTP.');
  }
  return port;
}

/**
 * `VIN=Label;VIN2=Label2`. The M2M contract returns bare VINs and nothing else,
 * so an owner's question ("is my car locked?") has no bridge to an identifier
 * unless somebody states it; this is that statement, kept in the env file.
 */
export function parseVehicleLabels(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (raw ?? '').split(';').map((p) => p.trim()).filter(Boolean)) {
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const vin = pair.slice(0, i).trim().toUpperCase();
    const label = pair.slice(i + 1).trim();
    if (/^[A-HJ-NPR-Z0-9]{17}$/.test(vin) && label !== '') out[vin] = label;
  }
  return out;
}

/** One truthy spelling list, shared by every flag and by the startup checks. */
export const TRUTHY_ENV = ['1', 'true', 'on'];

/**
 * The spellings of "off". A privacy switch needs the vocabulary a person
 * writes, not only the one a programmer writes: `POLESTAR_ALLOW_LOCATION=no`
 * used to read as "not 0/false/off/disabled" and left location on.
 */
export const FALSEY_ENV = ['0', 'false', 'off', 'no', 'never', 'disabled'];

function flagEnv(raw: string | undefined, truthy: string[]): boolean {
  return truthy.includes((raw?.trim().toLowerCase() ?? ''));
}

function parseToolsetsOrThrow(raw: string | undefined): ToolsetName[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [...ALL_TOOLSETS];
  const entries = trimmed.split(/[;,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (entries.length === 0) return [...ALL_TOOLSETS];
  const valid = new Set<string>(ALL_TOOLSETS);
  const out: ToolsetName[] = [];
  for (const entry of entries) {
    if (!valid.has(entry)) {
      throw new InvalidConfigError(
        'POLESTAR_TOOLSETS',
        `${JSON.stringify(entry)} is not a known toolset.`,
        `Use a comma-separated subset of: ${ALL_TOOLSETS.join(', ')}.`,
      );
    }
    const typed = entry as ToolsetName;
    if (!out.includes(typed)) out.push(typed);
  }
  return out;
}

function parseSampleDomainsOrThrow(raw: string | undefined): string[] | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const knownNames = new Set(DOMAINS.map((d) => d.name));
  const entries = trimmed.split(/[;,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (entries.length === 0) return undefined;
  const out: string[] = [];
  for (const entry of entries) {
    const normalized = entry.includes('/') ? entry.slice(entry.indexOf('/') + 1) : entry;
    if (!knownNames.has(normalized)) {
      throw new InvalidConfigError(
        'POLESTAR_SAMPLE_DOMAINS',
        `${JSON.stringify(entry)} is not a known Domain name.`,
        `Use comma-separated Domain names such as battery,odometer,health,exterior,location.`,
      );
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const fixturesDir = env.POLESTAR_FIXTURES_DIR?.trim() || undefined;
  const budgetLedgerPath = budgetLedgerPathOrThrow(env);
  const baseUrl = normalizeBaseUrl(env.POLESTAR_BASE_URL?.trim() || DEFAULT_BASE_URL);
  const clientId = env.POLESTAR_CLIENT_ID?.trim() || '';
  const clientSecret = env.POLESTAR_CLIENT_SECRET?.trim() || '';
  const accountId = env.POLESTAR_ACCOUNT_ID?.trim() || '';
  const delegatedAccountId = env.POLESTAR_DELEGATED_ACCOUNT_ID?.trim() || undefined;

  if (env.POLESTAR_UNITS !== undefined && !['km', 'mi', 'miles', ''].includes(env.POLESTAR_UNITS.trim().toLowerCase())) {
    throw new InvalidConfigError('POLESTAR_UNITS', `${JSON.stringify(env.POLESTAR_UNITS)} is not a supported unit.`, 'Use km or mi.');
  }

  if (!fixturesDir) {
    // x-client-id must carry the Data Portal Account ID. Falling back to the
    // OAuth clientId, as this loader once did, is answered live by the
    // gateway with 403 AUTHZ_CLIENT_ID_MISMATCH, so every call fails while the
    // configuration looks complete. Ask instead of guessing.
    const missing: string[] = [];
    if (!clientId) missing.push('POLESTAR_CLIENT_ID');
    if (!clientSecret) missing.push('POLESTAR_CLIENT_SECRET');
    if (!accountId) missing.push('POLESTAR_ACCOUNT_ID');
    if (missing.length > 0) throw new MissingConfigError(missing);
  }

  const resolvedAccountId = accountId || clientId || 'fixture-account';
  const unitsRaw = env.POLESTAR_UNITS?.trim().toLowerCase() ?? '';
  const allowLocation = !flagEnv(env.POLESTAR_ALLOW_LOCATION, FALSEY_ENV);

  return {
    clientId,
    clientSecret,
    accountId: resolvedAccountId,
    baseUrl,
    tokenUrl: env.POLESTAR_M2M_TOKEN_ENDPOINT?.trim()
      ? normalizeBaseUrl(env.POLESTAR_M2M_TOKEN_ENDPOINT.trim(), 'POLESTAR_M2M_TOKEN_ENDPOINT')
      : `${baseUrl}/token`,
    timeoutMs: positiveNumberEnv(env, 'POLESTAR_TIMEOUT_MS', 15_000, 'whole number'),
    budgetLimit: positiveNumberEnv(env, 'POLESTAR_BUDGET', 10_000, 'whole number'),
    budgetPerMinute: positiveNumberEnv(env, 'POLESTAR_BUDGET_PER_MINUTE', 100, 'whole number'),
    ...(budgetLedgerPath !== undefined ? { budgetLedgerPath } : {}),
    historySampleSeconds: positiveNumberEnv(env, 'POLESTAR_HISTORY_SAMPLE_SECONDS', 600, 'whole number'),
    sample: flagEnv(env.POLESTAR_SAMPLE, TRUTHY_ENV),
    ...(parseSampleDomainsOrThrow(env.POLESTAR_SAMPLE_DOMAINS) !== undefined
      ? { sampleDomains: parseSampleDomainsOrThrow(env.POLESTAR_SAMPLE_DOMAINS)! }
      : {}),
    toolsets: parseToolsetsOrThrow(env.POLESTAR_TOOLSETS),
    httpPort: httpPortOrThrow(env),
    httpHost: (env.POLESTAR_HTTP_HOST ?? '').trim() || '127.0.0.1',
    httpToken: (env.POLESTAR_HTTP_TOKEN ?? '').trim(),
    httpAllowedOrigins: allowedOriginsOrThrow(env.POLESTAR_HTTP_ALLOWED_ORIGINS),
    cacheDisabled: flagEnv(env.POLESTAR_CACHE, FALSEY_ENV),
    redactVin: flagEnv(env.POLESTAR_REDACT_VIN, TRUTHY_ENV),
    vehicleLabels: parseVehicleLabels(env.POLESTAR_VEHICLE_LABELS),
    allowLocation,
    units: unitsRaw === 'mi' || unitsRaw === 'miles' ? 'mi' : 'km',
    debug: (env.POLESTAR_LOG?.trim().toLowerCase() ?? '') === 'debug',
    enableWrites: flagEnv(env.POLESTAR_ENABLE_WRITES, TRUTHY_ENV),
    strictEnv: flagEnv(env.POLESTAR_STRICT_ENV, TRUTHY_ENV),
    delegatedAccounts: (env.POLESTAR_DELEGATED_ACCOUNT_IDS ?? '').split(/[;,\s]+/).map((v) => v.trim()).filter((v) => v.length > 0),
    ...(delegatedAccountId ? { delegatedAccountId } : {}),
    ...(env.POLESTAR_SCOPES?.trim()
      ? { scopes: env.POLESTAR_SCOPES.trim().split(/[\s,]+/).filter((s) => s.length > 0) }
      : {}),
    ...(env.POLESTAR_HISTORY_DIR?.trim() ? { historyDir: env.POLESTAR_HISTORY_DIR.trim() } : {}),
    ...(env.POLESTAR_TARIFF_FILE?.trim() ? { tariffFile: tariffPathOrThrow(env) } : {}),
    ...(fixturesDir ? { fixturesDir } : {}),
  };
}

/**
 * Whether the resolved configuration can only be wrong: the gateway matches
 * `x-client-id` against the identity behind the token, so copying the OAuth
 * client ID into the Account ID is a guaranteed 403 on every vehicle route.
 */
export function accountIdLooksLikeClientId(config: Config): boolean {
  return config.fixturesDir === undefined && config.accountId !== '' && config.accountId === config.clientId;
}

/**
 * Whether an unrecognized variable should stop startup dead. `POLESTAR_STRICT_ENV`
 * is answered here because `loadConfig` has not run yet when the server reports
 * unknown names, this is the one decision the entry point makes without a
 * Config object, so it lives beside the flag that defines it.
 */
export function unknownEnvFatal(env: NodeJS.ProcessEnv): boolean {
  return flagEnv(env.POLESTAR_STRICT_ENV, TRUTHY_ENV);
}
