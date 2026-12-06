import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildEngine, createMcpServer } from '../src/server.js';
import { planCheapestCharge } from '../src/planner.js';
import { tariffCurve } from '../src/advisor-tools.js';
import { scopesForToolsets, systemToolSpecs } from '../src/system-tools.js';
import { promptSpecs, promptVinCompleter } from '../src/prompts.js';
import { availabilityStandsDown } from '../src/sampler.js';
import { toCsv, historyToolSpecs } from '../src/history-tools.js';
import { toolSpec } from '../src/tools.js';
import { HistoryStore } from '../src/history.js';
import { loadConfig, InvalidConfigError } from '../src/config.js';
import type { ToolDeps } from '../src/tool-output.js';

const DUMP = fileURLToPath(new URL('../test/fixtures/dump', import.meta.url));
const VIN = 'VINX';
const DAY = 86_400_000;
const T0 = Date.parse('2026-01-01T00:00:00Z');

function stubDeps(store: HistoryStore, nowMs = T0 + 365 * DAY): Parameters<typeof historyToolSpecs>[0] {
  const client = {
    async resolveVin(v?: string) { return v ?? VIN; },
    async vehicles() { return [VIN]; },
    async domain() { return null; },
    forDelegation() { return this; },
  };
  const base = { client, redactVin: false, vehicleLabels: {}, delegatedAccounts: [], units: 'km', nowMs: () => nowMs } as unknown as ToolDeps;
  return { ...base, store };
}

function withStore(run: (store: HistoryStore, dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'polestar-f18-'));
  const store = new HistoryStore(dir);
  const out = run(store, dir);
  const done = () => rmSync(dir, { recursive: true, force: true });
  return Promise.resolve(out).then(done, (err) => { done(); throw err; });
}

test('every prompt argument carries a description', () => {
  for (const history of [false, true]) {
    for (const spec of promptSpecs({ history })) {
      const shape = spec.argsSchema as Record<string, { description?: string }>;
      for (const [name, schema] of Object.entries(shape)) {
        assert.ok(typeof schema.description === 'string' && schema.description.length > 0, `${spec.name}.${name} has no description`);
      }
    }
  }
});

test('road-trip prompt is always registered and names plan_trip_range', () => {
  const names = promptSpecs({ history: false }).map((p) => p.name);
  assert.ok(names.includes('road-trip'));
  const built = promptSpecs({ history: false }).find((p) => p.name === 'road-trip')!.build({ distanceKm: '300', roundTrip: 'yes', winter: 'yes' });
  assert.match(built.messages[0]!.content.text, /plan_trip_range/);
  assert.match(built.messages[0]!.content.text, /20 percent/);
});

test('prompt VIN completion masks and filters', async () => {
  const complete = promptVinCompleter({ vehicles: async () => ['YSMTEST22PL000001'] }, true);
  assert.deepEqual(await complete('ysm'), ['YSM…001']);
  assert.deepEqual(await complete('zzz'), []);
});

test('sub-hourly prices are matched to the latest interval, not file order', () => {
  const nowMs = Date.parse('2026-09-19T22:10:00Z');
  const plan = planCheapestCharge({
    prices: [
      { startsAt: '2026-09-19T22:45:00Z', price: 9 },
      { startsAt: '2026-09-19T23:00:00Z', price: 1 },
    ],
    socPct: 50, targetPct: 60, capacityKwh: 60, powerKw: 11,
    windowStartHour: 0, windowEndHour: 0, windowOffsetMinutes: 0, nowMs,
  });
  assert.equal(plan.feasible, true);
  assert.equal(plan.steps[0]!.price, 1, 'the 23:00 interval price wins over the earlier 22:45 quarter');
});

test('tariffCurve reads an array, a default key, and rejects junk', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'polestar-tariff-'));
  try {
    const array = path.join(dir, 'a.json');
    writeFileSync(array, JSON.stringify([{ startsAt: '2026-09-19T23:00:00Z', price: 0.4 }]));
    assert.deepEqual(tariffCurve(array), [{ startsAt: '2026-09-19T23:00:00Z', price: 0.4 }]);
    const obj = path.join(dir, 'b.json');
    writeFileSync(obj, JSON.stringify({ default: [{ startsAt: '2026-09-19T23:00:00Z', price: 0.5 }], other: [] }));
    assert.deepEqual(tariffCurve(obj), [{ startsAt: '2026-09-19T23:00:00Z', price: 0.5 }]);
    const junk = path.join(dir, 'c.json');
    writeFileSync(junk, JSON.stringify({ nothing: [1] }));
    assert.throws(() => tariffCurve(junk), /no usable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan_cheapest_charge falls back to the tariff file, else names it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'polestar-tariff-plan-'));
  try {
    const now = Date.now();
    const slots = Array.from({ length: 48 }, (_, i) => ({
      startsAt: new Date(Math.ceil(now / 3_600_000) * 3_600_000 + i * 3_600_000).toISOString(),
      price: 0.3,
    }));
    const file = path.join(dir, 'tariff.json');
    writeFileSync(file, JSON.stringify(slots));
    const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_TARIFF_FILE: file });
    const surface = createMcpServer(engine);
    try {
      const spec = toolSpec(surface.toolNames.map((n) => ({ name: n, run: async () => { throw new Error('unreachable'); } })) as never, 'plan_cheapest_charge');
      void spec;
      const { advisorToolSpecs } = await import('../src/advisor-tools.js');
      const deps = {
        client: engine.client, redactVin: false, vehicleLabels: {}, delegatedAccounts: [],
        units: 'km' as const, tariffFile: file,
      };
      const run = toolSpec(advisorToolSpecs(deps as ToolDeps), 'plan_cheapest_charge').run;
      const withTariff = await run({ vin: 'YSMTEST22PL000001' }, {});
      assert.equal(withTariff.structuredContent?.ok, true, JSON.stringify(withTariff.structuredContent));
      assert.match(withTariff.content[0]!.text, /tariff file/);
      const engineBare = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP });
      const depsBare = {
        client: engineBare.client, redactVin: false, vehicleLabels: {}, delegatedAccounts: [],
        units: 'km' as const,
      };
      const runBare = toolSpec(advisorToolSpecs(depsBare as ToolDeps), 'plan_cheapest_charge').run;
      const bare = await runBare({ vin: 'YSMTEST22PL000001' }, {});
      assert.equal((bare.structuredContent?.data as { needsPrices?: boolean })?.needsPrices, true);
      assert.match(bare.content[0]!.text, /POLESTAR_TARIFF_FILE/);
    } finally {
      await surface.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POLESTAR_TARIFF_FILE must be absolute', () => {
  assert.throws(() => loadConfig({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_TARIFF_FILE: 'relative/tariff.json' }), InvalidConfigError);
});

test('scope advice maps toolsets to scopes', async () => {
  assert.equal(scopesForToolsets(['core']).length, 15);
  assert.equal(scopesForToolsets(['history']).length, 4);
  assert.deepEqual(scopesForToolsets(['unknown']).length, 15);
  const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP });
  const run = toolSpec(systemToolSpecs({
    client: engine.client, redactVin: false, vehicleLabels: {}, delegatedAccounts: [], units: 'km',
    budget: engine.budget, minute: engine.minute, cacheStats: engine.cacheStats,
    tokenExpiresAt: () => undefined, fixtureMode: true,
  }), 'get_scope_advice').run;
  const ok = await run({ toolsets: 'history' }, {});
  assert.equal(ok.structuredContent?.ok, true);
  assert.equal((ok.structuredContent?.data as { scopes: string[] }).scopes.length, 4);
  const bad = await run({ toolsets: 'nope' }, {});
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent?.code, 'INVALID_TOOLSETS');
});

test('POLESTAR_LOG=json emits one JSON object per line', () => {
  const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_LOG: 'json' });
  const lines: string[] = [];
  const original = console.error;
  console.error = (msg?: unknown) => { lines.push(String(msg)); };
  try {
    engine.log('hello log');
  } finally {
    console.error = original;
  }
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!) as { event?: string };
  assert.equal(parsed.event, 'hello log');
});

test('availabilityStandsDown matches only unreachable states and fails open', () => {
  assert.equal(availabilityStandsDown({ availabilityStatus: 'AVAILABILITY_STATUS_AVAILABLE' }), false);
  assert.equal(availabilityStandsDown({ availabilityStatus: 'AVAILABILITY_STATUS_UNAVAILABLE' }), true);
  assert.equal(availabilityStandsDown({ availabilityStatus: 'OFFLINE' }), true);
  assert.equal(availabilityStandsDown(null), false);
  assert.equal(availabilityStandsDown(undefined), false);
  assert.equal(availabilityStandsDown('AVAILABILITY_STATUS_UNAVAILABLE'), false);
  assert.equal(availabilityStandsDown({}), false);
});

test('toCsv quotes and flattens per RFC 4180', () => {
  const csv = toCsv([{ a: 1, b: 'x,y' }, { a: 2, b: 'plain', c: { nested: true } }]);
  const lines = csv.split('\n');
  assert.deepEqual(lines[0], 'a,b,c');
  assert.deepEqual(lines[1], '1,"x,y",');
  assert.ok(lines[2]!.includes('"{""nested"":true}"'));
});

test('get_history csv mirrors its structured rows and rejects bad formats', async () => {
  await withStore(async (store) => {
    store.append(VIN, 'telemetry', 'battery', { observedAt: T0, metaEventId: 'e1', data: { batteryChargeLevelPercentage: 50 } });
    const run = toolSpec(historyToolSpecs(stubDeps(store)), 'get_history').run;
    const csv = await run({ domain: 'telemetry/battery', format: 'csv' }, {});
    assert.equal(csv.isError, undefined);
    const text = csv.content[0]!.text;
    assert.ok(text.includes('observedAt') && text.includes('batteryChargeLevelPercentage'), text);
    const bad = await run({ domain: 'telemetry/battery', format: 'yaml' }, {});
    assert.equal(bad.isError, true);
    assert.equal(bad.structuredContent?.code, 'INVALID_FORMAT');
  });
});

test('efficiency trend reports a slope over 90 days of rising consumption', async () => {
  await withStore(async (store) => {
    for (let i = 0; i < 10; i++) {
      store.append(VIN, 'telemetry', 'battery', {
        observedAt: T0 + i * 11 * DAY, metaEventId: `eff-${i}`,
        data: { batteryChargeLevelPercentage: 60, averageEnergyConsumptionKwhPer100Km: 18 + i * 0.5 },
      });
    }
    const run = toolSpec(historyToolSpecs(stubDeps(store)), 'get_efficiency_trend').run;
    const result = await run({}, {});
    assert.match(result.content[0]!.text, /Consumption trend/);
    assert.match(result.content[0]!.text, /\+1\.38 kWh\/100km per month/);
    assert.equal((result.structuredContent?.data as { sampleCount: number }).sampleCount, 10);
  });
});

test('efficiency trend withholds the slope under 90 days of history', async () => {
  await withStore(async (store) => {
    for (let i = 0; i < 8; i++) {
      store.append(VIN, 'telemetry', 'battery', {
        observedAt: T0 + i * DAY, metaEventId: `short-${i}`,
        data: { batteryChargeLevelPercentage: 60, averageEnergyConsumptionKwhPer100Km: 18 + i * 0.2 },
      });
    }
    const run = toolSpec(historyToolSpecs(stubDeps(store)), 'get_efficiency_trend').run;
    const result = await run({}, {});
    assert.match(result.content[0]!.text, /needs at least 90 days/);
  });
});

test('vampire drain finds a parked weekend and skips driven spans', async () => {
  await withStore(async (store) => {
    store.append(VIN, 'telemetry', 'odometer', { observedAt: T0, metaEventId: 'o1', data: { odometerMeters: 100000 } });
    store.append(VIN, 'telemetry', 'odometer', { observedAt: T0 + 2 * DAY, metaEventId: 'o2', data: { odometerMeters: 100000 } });
    store.append(VIN, 'telemetry', 'odometer', { observedAt: T0 + 3 * DAY, metaEventId: 'o3', data: { odometerMeters: 100500 } });
    store.append(VIN, 'telemetry', 'battery', { observedAt: T0, metaEventId: 'b1', data: { batteryChargeLevelPercentage: 80 } });
    store.append(VIN, 'telemetry', 'battery', { observedAt: T0 + 2 * DAY, metaEventId: 'b2', data: { batteryChargeLevelPercentage: 78 } });
    store.append(VIN, 'telemetry', 'battery', { observedAt: T0 + 3 * DAY, metaEventId: 'b3', data: { batteryChargeLevelPercentage: 70 } });
    const run = toolSpec(historyToolSpecs(stubDeps(store)), 'get_vampire_drain').run;
    const result = await run({}, {});
    assert.equal((result.structuredContent?.data as { count: number }).count, 1);
    assert.match(result.content[0]!.text, /median loss 1\.00 percent per day/);
  });
});

test('charge curve buckets mean power by SoC band and marks thin bands', async () => {
  await withStore(async (store) => {
    const samples: Array<[number, number, number]> = [
      [10, 11000, 1], [15, 11000, 2], [25, 9000, 3], [55, 5000, 4],
    ];
    for (const [soc, watts, i] of samples) {
      store.append(VIN, 'telemetry', 'battery', {
        observedAt: T0 + i * 600_000, metaEventId: `c${i}`,
        data: { batteryChargeLevelPercentage: soc, chargingPowerWatts: watts, chargingStatusV2: 'CHARGING_STATUS_V2_CHARGING' },
      });
    }
    const run = toolSpec(historyToolSpecs(stubDeps(store)), 'get_charge_curve').run;
    const result = await run({}, {});
    const data = result.structuredContent?.data as { bands: Array<{ bandStart: number; meanKw: number; n: number }> };
    assert.equal(data.bands.length, 3);
    assert.deepEqual(data.bands[0], { bandStart: 10, bandEnd: 20, meanKw: 11, n: 2 });
    assert.match(result.content[0]!.text, /thin/);
  });
});

test('polestar_status names fresh warnings from the local store', async () => {
  await withStore(async (store) => {
    store.append(VIN, 'telemetry', 'health', {
      observedAt: Date.now() - 3_600_000, metaEventId: 'h1',
      data: { serviceWarning: 'SERVICE_WARNING_ACTIVE' },
    });
    const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP });
    const run = toolSpec(systemToolSpecs({
      client: engine.client, redactVin: false, vehicleLabels: {}, delegatedAccounts: [], units: 'km',
      budget: engine.budget, minute: engine.minute, cacheStats: engine.cacheStats,
      tokenExpiresAt: () => undefined, fixtureMode: true, historyStore: store,
    }), 'polestar_status').run;
    const result = await run({}, {});
    assert.match(result.content[0]!.text, /Attention: VINX: 1 active warning/);
    assert.ok(Array.isArray((result.structuredContent?.data as { attention?: unknown }).attention));
  });
});

test('stateless subscribe refusal names the polling alternative', async () => {
  const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP });
  const surface = createMcpServer(engine, { subscriptions: false });
  try {
    await assert.rejects(() => surface.subscribe('polestar://vehicle/x/telemetry/battery'), /get_timeline/);
  } finally {
    await surface.close();
  }
});

test('fleet and resource descriptions state the large-fleet bound', async () => {
  const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP });
  const surface = createMcpServer(engine);
  try {
    const fleet = surface.toolNames.includes('get_fleet_status');
    assert.ok(fleet);
    const { aggregateToolSpecs } = await import('../src/aggregate-tools.js');
    const spec = toolSpec(aggregateToolSpecs({
      client: engine.client, redactVin: false, vehicleLabels: {}, delegatedAccounts: [], units: 'km',
    }), 'get_fleet_status');
    assert.match(spec.description, /past 10 vehicles/);
    const { readFileSync: read } = await import('node:fs');
    void read;
  } finally {
    await surface.close();
  }
});

test('bundle manifest points at a shipped icon', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const manifest = JSON.parse(readFileSync(path.join(root, 'mcpb/manifest.json'), 'utf8')) as { icon?: string };
  assert.equal(manifest.icon, 'icon.svg');
  assert.ok(existsSync(path.join(root, 'mcpb', 'icon.svg')));
});
