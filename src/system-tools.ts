import { DOMAINS } from './domains.js';
import { z } from 'zod';
import { PolestarApiError } from './client.js';
import type { CacheStats } from './caching-transport.js';
import type { HistoryStore } from './history.js';
import type { BudgetMeter, MinuteWindowMeter } from './budget.js';
import { EXPIRY_SKEW_MS } from './auth.js';
import { activeWarnings, maskVin } from './format.js';
import { errorResult, withData, type ToolDeps } from './tool-output.js';
import type { ToolSpec } from './tools.js';

export interface SystemDeps extends ToolDeps {
  budget: BudgetMeter;
  /** Rolling per-minute ceiling, reported next to the daily budget. */
  minute: MinuteWindowMeter;
  cacheStats: CacheStats;
  /** Epoch ms when the current access token stops being trusted. */
  tokenExpiresAt: () => number | undefined;
  /** Local history store when history is on; status names fresh warnings without spending a live call. */
  historyStore?: HistoryStore | undefined;
  fixtureMode: boolean;
  /**
   * The background sampler, when history is on. It describes itself: it holds the
   * cadence it actually runs at and the guard it actually uses.
   */
  sampler?: { describe(): string } | undefined;
}

/**
 * polestar_status: self-observation for the agent. The API has hard daily and
 * per-minute ceilings, so an agent that can see the budget, the cache
 * efficiency and the token clock can pace itself instead of tripping the
 * fail-closed guards.
 */
/**
 * Least-privilege scope list for one toolset: every Domain the named tool
 * groups can read, deduplicated. An operator pastes the answer into
 * POLESTAR_SCOPES to stop minting the full 15-scope token.
 */
export function scopesForToolsets(toolsets: readonly string[]): string[] {
  const wantHistory = toolsets.includes('history');
  const wantCore = toolsets.includes('core') || toolsets.includes('domains');
  if (!wantHistory && !wantCore) return [...new Set(DOMAINS.map((d) => d.scope))];
  const names = new Set<string>();
  // Domain reads, aggregates and the advisor only ever read Domains; history
  // tools read the local store, so "history" alone still needs the sampler's
  // four fast Domains to record anything new.
  if (wantCore) for (const d of DOMAINS) names.add(d.scope);
  if (wantHistory) for (const d of DOMAINS.filter((d) => d.sampled)) names.add(d.scope);
  return [...names];
}

export function systemToolSpecs(deps: SystemDeps): ToolSpec[] {
  return [
    {
      name: 'get_scope_advice',
      title: 'Get scope advice',
      description:
        'Least-privilege OAuth scopes for a toolset selection: maps POLESTAR_TOOLSETS groups (core, domains, history) to the Domain scopes those tools read, so POLESTAR_SCOPES can stop minting the full 15-scope token. Reads no vehicle data.',
      annotations: { readOnlyHint: true },
      args: {
        toolsets: z.string().optional().describe('Comma-separated subset of core, domains, history; default all three.'),
      },
      run: async (args: { toolsets?: string }) => {
        const raw = String(args.toolsets ?? 'core,domains,history').split(/[;,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
        const known = ['core', 'domains', 'history'];
        const bad = raw.filter((s) => !known.includes(s));
        if (bad.length > 0 || raw.length === 0) {
          return errorResult(new PolestarApiError('INVALID_TOOLSETS', `Unknown toolset(s): ${bad.join(', ') || '(none)'}. Use a comma-separated subset of core, domains, history.`, 400));
        }
        const scopes = scopesForToolsets(raw);
        const line = `Scopes for toolsets [${raw.join(', ')}] (${scopes.length} of ${DOMAINS.length}): ${scopes.join(' ')}`;
        const eol = String.fromCharCode(10);
        return withData(`${line}${eol}Set POLESTAR_SCOPES to the space-separated list above to mint a least-privilege token.`, {
          toolsets: raw,
          scopes,
          envLine: `POLESTAR_SCOPES="${scopes.join(' ')}"`,
        });
      },
    },
    {
      name: 'polestar_status',
      title: 'Server status',
      description:
        'Server self-report: daily API budget (used/limit/reset), per-minute ceiling, cache hit rate, token expiry, and mode. Call this if you suspect you are burning through the daily API budget.',
      annotations: { readOnlyHint: true },
      run: async () => {
        const budget = deps.budget.snapshot();
        const minute = deps.minute.snapshot();
        const cache = deps.cacheStats;
        const lines = [
          `Mode: ${deps.fixtureMode ? 'fixture (offline)' : 'live'}`,
          `API budget: ${budget.used}/${budget.limit} used (${budget.remaining} left), resets ${budget.resetsAtUtc}`,
          `Per-minute ceiling: ${minute.used}/${minute.limit} used in this minute`,
        ];
        // Sampling spends the same daily budget as an agent's questions, so an
        // operator has to be able to see it is happening without reading stderr.
        if (deps.sampler !== undefined) lines.push(`Background sampling: ${deps.sampler.describe()}`);
        if (cache.enabled) {
          const totalReads = cache.hits + cache.staleServed + cache.misses;
          const hitRate = totalReads === 0 ? 0 : Math.round(((cache.hits + cache.staleServed) / totalReads) * 100);
          lines.push(
            `Cache: ${cache.hits} hits + ${cache.staleServed} stale-served of ${totalReads} reads (${hitRate}%), ${cache.misses} live misses, ${cache.refreshes} refreshes, ${cache.entries} entries`,
          );
        } else {
          lines.push('Cache: off (POLESTAR_CACHE=off, or fixture mode without a history store)');
        }
        // Fresh warnings from the local store, no live call: the sampler already
        // recorded them, so status is where an unattended operator looks next.
        // Only the last day counts; older warnings belong to get_warning_changes.
        const attention: string[] = [];
        if (deps.historyStore !== undefined) {
          const nowMs = deps.nowMs?.() ?? Date.now();
          for (const vin of deps.historyStore.vehicleIds()) {
            const latest = deps.historyStore.query(vin, 'telemetry', 'health', { limit: 1 });
            const record = latest[0];
            if (record === undefined) continue;
            const at = typeof record.observedAt === 'number' ? record.observedAt : 0;
            if (nowMs - at > 86_400_000) continue;
            const stored = record.data;
            const warnings = stored !== null && typeof stored === 'object' && !Array.isArray(stored)
              ? activeWarnings(stored as Record<string, unknown>)
              : [];
            if (warnings.length === 0) continue;
            const label = deps.vehicleLabels[vin.toUpperCase()] ?? maskVin(vin, deps.redactVin);
            attention.push(`${label}: ${warnings.length} active warning(s): ${warnings.join(', ')}`);
          }
        }
        if (attention.length > 0) lines.push(`Attention: ${attention.join(' | ')}`);
        const expiresAt = deps.tokenExpiresAt();
        // The clock is injected like every other one this server reads, so the
        // reported expiry can be asserted instead of drifting with the wall.
        const nowMs = deps.nowMs?.() ?? Date.now();
        // The provider refetches before the advertised expiry, so report the life
        // it will actually use; the advertised number overstates it by the skew.
        const trustedUntil = expiresAt !== undefined ? expiresAt - EXPIRY_SKEW_MS : undefined;
        const trustedMinutes =
          trustedUntil === undefined ? undefined : Math.max(0, Math.round((trustedUntil - nowMs) / 60_000));
        lines.push(
          trustedMinutes !== undefined ? `Token: trusted ~${trustedMinutes} more min` : 'Token: not yet issued',
        );
        // The same facts as fields, so a client can pace itself without parsing
        // the prose: the budget arithmetic, the cache counters and the token
        // clock are the reasons this tool exists.
        const totalReads = cache.hits + cache.staleServed + cache.misses;
        return withData(lines.join('\n'), {
          mode: deps.fixtureMode ? 'fixture' : 'live',
          budget: {
            used: budget.used,
            limit: budget.limit,
            remaining: budget.remaining,
            resetsAtUtc: budget.resetsAtUtc,
          },
          minute: { used: minute.used, limit: minute.limit },
          cache: {
            enabled: cache.enabled,
            hits: cache.hits,
            staleServed: cache.staleServed,
            misses: cache.misses,
            refreshes: cache.refreshes,
            entries: cache.entries,
            ...(cache.enabled && totalReads > 0
              ? { hitRatePct: Math.round(((cache.hits + cache.staleServed) / totalReads) * 100) }
              : {}),
          },
          token:
            trustedUntil === undefined
              ? { issued: false }
              : { expiresAt, trustedUntil, trustedMinutes },
          ...(attention.length === 0 ? {} : { attention }),
          ...(deps.sampler === undefined ? {} : { sampling: deps.sampler.describe() }),
        });
      },
    },
  ];
}
