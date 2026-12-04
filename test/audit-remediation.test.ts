import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { decideHttpRequest } from '../src/bind.js';
import { BudgetMeter } from '../src/budget.js';
import { estimateCapacity } from '../src/cost-ledger.js';
import { parseResourceUri } from '../src/domains.js';
import { domainView } from '../src/domain-view.js';
import { humanizeEnum, maskVinsInText, summarizeDomain } from '../src/format.js';
import { HistoryStore } from '../src/history.js';
import { historyToolSpecs, renderHistorySample } from '../src/history-tools.js';
import { createSubscriptionPoller } from '../src/subscriptions.js';
import { buildTimeline, TIMELINE_SOURCES } from '../src/timeline.js';
import { PolestarApiError, PolestarClient } from '../src/client.js';
import { TokenProvider } from '../src/auth.js';
import { ScriptedTransport, ok } from './helpers.js';

const VIN_A = 'YSMTEST22PL000001';
const VIN_B = 'YSMTEST22PL000002';

test('F-04: history tools refuse an explicit VIN not authorized for the active account', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'polestar-f04-'));
  try {
    const store = new HistoryStore(dir);
    store.append(VIN_A, 'telemetry', 'battery', { observedAt: 1_000, data: { batteryChargeLevelPercentage: 55 } });
    const transport = new ScriptedTransport([
      ok({ accessToken: 'tok', expiresIn: 3600, tokenType: 'Bearer' }),
      ok({ data: [VIN_B] }),
    ]);
    const tp = new TokenProvider(transport, { tokenUrl: 'https://x/token', clientId: 'id', clientSecret: 'sec' });
    const client = new PolestarClient(tp, transport, { baseUrl: 'https://x', accountId: 'acct-b' });
    const tool = historyToolSpecs({
      client,
      store,
      units: 'km',
      redactVin: false,
      vehicleLabels: {},
      delegatedAccounts: [],
      allowLocation: true,
    }).find((t) => t.name === 'get_history')!;
    const result = await tool.run({ vin: VIN_A, domain: 'telemetry/battery' }, {});
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.code, 'AUTHZ_VIN_UNAUTHORIZED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F-05: estimateCapacity falls back on out-of-range caller input and warns on >20% valid discrepancy', () => {
  const samples = [
    {
      observedAt: 1_000,
      data: { batteryChargeLevelPercentage: 50, dischargeInfo: { energyAvailable: 39 } },
    },
  ];
  const badHigh = estimateCapacity(samples, 9999);
  assert.equal(badHigh.capacityKwh, 78);
  assert.ok(badHigh.missing.some((m) => m.includes('outside')));

  const badNeg = estimateCapacity(samples, -50);
  assert.equal(badNeg.capacityKwh, 78);

  const validDiff = estimateCapacity(samples, 110);
  assert.equal(validDiff.capacityKwh, 110);
  assert.ok(validDiff.assumptions.some((a) => a.includes('worth checking')));
});

test('F-07 & F-08 & F-10: renderHistorySample retains exterior fields, lightWarnings, and strips raw vin', () => {
  const extFixture = JSON.parse(readFileSync('test/fixtures/dump/dataportal/telemetry/exterior.json', 'utf8')) as {
    data: Record<string, unknown>;
  };
  const renderedExt = renderHistorySample('telemetry', 'exterior', extFixture.data);
  assert.equal(renderedExt.centralLock, extFixture.data.centralLock);
  assert.equal(renderedExt.tailgateLock, extFixture.data.tailgateLock);
  assert.ok(Object.keys(renderedExt).length >= 14);

  const healthFixture = JSON.parse(readFileSync('test/fixtures/dump/dataportal/telemetry/health.json', 'utf8')) as {
    data: Record<string, unknown>;
  };
  const renderedHealth = renderHistorySample('telemetry', 'health', healthFixture.data);
  assert.ok('lightWarnings' in renderedHealth);

  const view = domainView('health', {
    daysToService: 100,
    brakeFluidLevelWarning: 'BRAKE_FLUID_LEVEL_WARNING_TOO_LOW',
  });
  assert.deepEqual(view.warnings, ['brake fluid level']);

  const locCheck = renderHistorySample('charging', 'is-at-charge-location', {
    vin: VIN_A,
    isAtChargeLocation: true,
  });
  assert.equal('vin' in locCheck, false);
  assert.equal(locCheck.isAtChargeLocation, true);

  const fallback = renderHistorySample('telemetry', 'future-domain', { vin: VIN_A, foo: 'bar' });
  assert.equal('vin' in fallback, false);
  assert.equal(fallback.foo, 'bar');
});

test('F-09: HTTP Origin guard enforces exact scheme/port and excludes localhost when allowlist is explicit', () => {
  const base = {
    boundHost: '127.0.0.1',
    hostHeader: '127.0.0.1:8080',
    allowedOrigins: ['https://app.example.com:8443'],
  };
  assert.equal(decideHttpRequest({ ...base, originHeader: 'https://app.example.com:8443' }).ok, true);
  assert.equal(decideHttpRequest({ ...base, originHeader: 'http://app.example.com:8443' }).ok, false);
  assert.equal(decideHttpRequest({ ...base, originHeader: 'https://app.example.com:9999' }).ok, false);
  assert.equal(decideHttpRequest({ ...base, originHeader: 'http://localhost:3000' }).ok, false);
});

test('F-10: maskVinsInText masks lowercase VINs while leaving ordinary 17-letter words alone', () => {
  const lower = VIN_A.toLowerCase();
  assert.equal(maskVinsInText(`car ${lower} failed`, true), 'car ysm…001 failed');
  assert.equal(maskVinsInText('characterizations', true), 'characterizations');
});

test('F-13: parseResourceUri rejects non-polestar schemes', () => {
  assert.equal(parseResourceUri(`http://vehicle/${VIN_A}/telemetry/battery`), undefined);
  assert.ok(parseResourceUri(`polestar://vehicle/${VIN_A}/telemetry/battery`));
});

test('F-20 & F-32: SubscriptionPoller respects unsubscribe/stop during in-flight read and refuses disallowed location', async () => {
  let resolveRead!: (value: Record<string, unknown> | null) => void;
  const notified: string[] = [];
  const poller = createSubscriptionPoller({
    read: (_vin, _kind, name) => {
      if (name === 'location') {
        return Promise.reject(new PolestarApiError('LOCATION_DISALLOWED', 'disabled', 403));
      }
      return new Promise((resolve) => {
        resolveRead = resolve;
      });
    },
    notify: async (uri) => {
      notified.push(uri);
    },
    budget: new BudgetMeter(100),
    log: () => undefined,
  });

  await assert.rejects(() => poller.subscribe(`polestar://vehicle/${VIN_A}/telemetry/location`));

  const uri = `polestar://vehicle/${VIN_A}/telemetry/battery`;
  const subPromise = poller.subscribe(uri);
  poller.stop();
  resolveRead({ metaEventId: 'ev-1' });
  await subPromise;
  assert.equal(poller.size, 0);
  assert.equal(notified.length, 0);
});

test('F-21 & F-23: HistoryStore normalizes lowercase VINs and tailEventId survives a torn trailing line', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'polestar-f23-'));
  try {
    const store = new HistoryStore(dir);
    store.append(VIN_A.toLowerCase(), 'telemetry', 'battery', {
      observedAt: 1_000,
      metaEventId: 'ev-1',
      data: { batteryChargeLevelPercentage: 50 },
    });
    assert.equal(store.hasAnyRecords(VIN_A, 'telemetry', 'battery'), true);
    const file = path.join(dir, VIN_A, 'telemetry-battery.jsonl');
    appendFileSync(file, '{"observedAt":2000,"truncated');
    // Re-instantiate store so tailEventId reads disk past the torn line.
    const store2 = new HistoryStore(dir);
    store2.append(VIN_A, 'telemetry', 'battery', {
      observedAt: 3_000,
      metaEventId: 'ev-1',
      data: { batteryChargeLevelPercentage: 50 },
    });
    assert.equal(store2.query(VIN_A, 'telemetry', 'battery').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F-22: buildTimeline includes telemetry/exterior and emits unsampled-domains note', () => {
  assert.ok(TIMELINE_SOURCES.some((s) => s.name === 'exterior'));
  const extSource = TIMELINE_SOURCES.find((s) => s.name === 'exterior')!;
  const healthSource = TIMELINE_SOURCES.find((s) => s.name === 'health')!;
  const result = buildTimeline(
    [
      {
        source: extSource,
        records: [
          { observedAt: 1_000, data: { centralLock: 'LOCK_STATUS_LOCKED', tailgateLock: 'LOCK_STATUS_LOCKED' } },
          { observedAt: 2_000, data: { centralLock: 'LOCK_STATUS_LOCKED', tailgateLock: 'LOCK_STATUS_UNLOCKED' } },
        ],
        anyRecords: true,
      },
      { source: healthSource, records: [], anyRecords: false },
    ],
    { sinceMs: 0, untilMs: 10_000, nowMs: 10_000, units: 'km', allowLocation: true },
  );
  assert.equal(result.events.length, 2);
  assert.ok(result.notes.some((n) => n.includes('recorded only when a tool reads them')));
});

test('F-25: humanizeEnum maps ALARM_STATUS_UNSPECIFIED to Unknown, get_exterior reports unlocked tailgate, parking-climate-timer tolerates non-array', () => {
  assert.equal(humanizeEnum('ALARM_STATUS_UNSPECIFIED'), 'Unknown');
  assert.equal(humanizeEnum('HEATING_INTENSITY_UNSPECIFIED'), 'Off');

  const extLines = summarizeDomain('exterior', {
    centralLock: 'LOCK_STATUS_LOCKED',
    tailgateLock: 'LOCK_STATUS_UNLOCKED',
    alarm: 'ALARM_STATUS_IDLE',
  }, 'km');
  assert.ok(extLines?.[0]?.includes('Unlocked (tailgate lock)'));

  const timerLines = summarizeDomain('parking-climate-timer', { parkingClimateTimers: 'not-an-array' }, 'km');
  assert.deepEqual(timerLines, ['No parking climate timers']);
});
