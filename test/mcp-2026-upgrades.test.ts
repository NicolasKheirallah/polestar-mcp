import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { buildEngine, createFetchHandler, createMcpServer } from '../src/server.js';
import { decideBind } from '../src/bind.js';
import { InvalidConfigError, loadConfig } from '../src/config.js';
import { BATTERY_HEALTH_UI_URI, CAR_STATUS_UI_URI, CHARGE_PLAN_UI_URI, MCP_APP_MIME_TYPE, UI_APP_RESOURCES } from '../src/ui-apps.js';
import { aggregateToolSpecs } from '../src/aggregate-tools.js';
import { advisorToolSpecs } from '../src/advisor-tools.js';
import { toolSpec } from '../src/tools.js';
import { promptSpecs } from '../src/prompts.js';

const DUMP = fileURLToPath(new URL('../test/fixtures/dump', import.meta.url));

interface RpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function withRpcSession(
  env: Record<string, string | undefined>,
  fn: (request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<void>,
): Promise<void> {
  const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_HISTORY_DIR: undefined, ...env });
  const surface = createMcpServer(engine);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (msg: RpcResponse) => void>();
  let nextId = 1;

  clientTransport.onmessage = (raw) => {
    const msg = raw as RpcResponse;
    if (msg.id !== undefined) {
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  };

  await surface.server.connect(serverTransport);
  await clientTransport.start();

  const request = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, (msg) => {
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result ?? {});
      });
      void clientTransport.send({ jsonrpc: '2.0', id, method, params });
    });
  };

  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  try {
    await fn(request);
  } finally {
    await clientTransport.close();
    await surface.close();
  }
}

test('MCP Apps ui:// resources are registered and bound via _meta.ui.resourceUri', async () => {
  assert.equal(UI_APP_RESOURCES.length, 3);
  for (const res of UI_APP_RESOURCES) {
    assert.ok(res.uri.startsWith('ui://polestar/'));
    assert.equal(res.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(res.html.includes('<!doctype html>'));
    assert.ok(!res.html.includes('https://'), 'UI widgets must be zero-CDN and self-contained');
  }

  await withRpcSession({}, async (request) => {
    const listedTools = await request('tools/list');
    const tools = (listedTools.tools ?? []) as Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    const statusTool = tools.find((t) => t.name === 'get_car_status');
    const planTool = tools.find((t) => t.name === 'plan_cheapest_charge');
    assert.equal(statusTool?._meta?.ui?.resourceUri, CAR_STATUS_UI_URI);
    assert.equal(planTool?._meta?.ui?.resourceUri, CHARGE_PLAN_UI_URI);

    const listedResources = await request('resources/list');
    const resources = (listedResources.resources ?? []) as Array<{ uri: string }>;
    const uris = resources.map((r) => r.uri);
    assert.ok(uris.includes(CAR_STATUS_UI_URI));
    assert.ok(uris.includes(CHARGE_PLAN_UI_URI));
    assert.ok(uris.includes(BATTERY_HEALTH_UI_URI));

  });

  await withRpcSession({ POLESTAR_HISTORY_DIR: mkdtempSync(join(tmpdir(), 'polestar-ui-health-')) }, async (request) => {
    const listedTools = await request('tools/list');
    const tools = (listedTools.tools ?? []) as Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    const healthTool = tools.find((t) => t.name === 'get_degradation_report');
    assert.equal(healthTool?._meta?.ui?.resourceUri, BATTERY_HEALTH_UI_URI, 'the degradation tool binds the battery-health widget');

    const healthRead = await request('resources/read', { uri: BATTERY_HEALTH_UI_URI });
    const healthContents = (healthRead.contents ?? []) as Array<{ mimeType?: string; text?: string }>;
    assert.equal(healthContents.length, 1);
    assert.equal(healthContents[0]?.mimeType, MCP_APP_MIME_TYPE);
    assert.match(healthContents[0]?.text ?? '', /Battery Health/);

    const read = await request('resources/read', { uri: CAR_STATUS_UI_URI });
    const contents = (read.contents ?? []) as Array<{ mimeType?: string; text?: string }>;
    assert.equal(contents.length, 1);
    assert.equal(contents[0]?.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(contents[0]?.text?.includes('ui/notifications/tool-result'));
  });
});

test('get_fleet_status summarizes visible vehicles from fixture dump', async () => {
  const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_HISTORY_DIR: undefined });
  const spec = toolSpec(
    aggregateToolSpecs({
      client: engine.client,
      redactVin: false,
      vehicleLabels: { YSMTEST22PL000001: 'My Polestar' },
      delegatedAccounts: [],
      units: 'km',
    }),
    'get_fleet_status',
  );
  const res = await spec.run({}, {});
  assert.equal(res.isError, undefined);
  const data = res.structuredContent?.data as {
    count: number;
    shown: number;
    truncated: boolean;
    vehicles: Array<{ label: string; chargePct: number | null; rangeKm: number | null }>;
  };
  assert.equal(data.count, 1);
  assert.equal(data.shown, 1);
  assert.equal(data.truncated, false);
  assert.equal(data.vehicles[0]?.label, 'My Polestar');
  assert.equal(data.vehicles[0]?.chargePct, 52);
  assert.equal(data.vehicles[0]?.rangeKm, 170);
});

test('plan_trip_range evaluates feasible and infeasible trips with reserve and derate', async () => {
  const engine = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_HISTORY_DIR: undefined });
  const spec = toolSpec(
    advisorToolSpecs({
      client: engine.client,
      redactVin: false,
      vehicleLabels: {},
      delegatedAccounts: [],
      units: 'km',
    }),
    'plan_trip_range',
  );

  // Fixture battery has 52% SoC and 170 km range.
  const shortTrip = await spec.run({ distance: 80, reservePct: 10 }, {});
  assert.equal(shortTrip.isError, undefined);
  const shortData = shortTrip.structuredContent?.data as { feasible: boolean; needsChargingStop: boolean; marginKm: number };
  assert.equal(shortData.feasible, true);
  assert.equal(shortData.needsChargingStop, false);
  assert.equal(shortData.marginKm, 90);

  const longRoundTrip = await spec.run({ distance: 100, roundTrip: true, weatherDeratePct: 20 }, {});
  assert.equal(longRoundTrip.isError, undefined);
  const longData = longRoundTrip.structuredContent?.data as { feasible: boolean; needsChargingStop: boolean; effectiveRangeKm: number };
  assert.equal(longData.feasible, false);
  assert.equal(longData.needsChargingStop, true);
  assert.equal(longData.effectiveRangeKm, 136);
});

test('starter prompts include departure-check, road-trip, weekly-digest, and charging-cost', () => {
  const baseNames = promptSpecs({ history: false }).map((p) => p.name);
  assert.deepEqual(baseNames, ['car-status', 'charge-plan', 'departure-check', 'road-trip']);

  const withHistory = promptSpecs({ history: true });
  const historyNames = withHistory.map((p) => p.name);
  assert.deepEqual(historyNames, [
    'car-status',
    'charge-plan',
    'departure-check',
    'road-trip',
    'battery-health-report',
    'weekly-digest',
    'charging-cost',
  ]);
  const departurePrompt = withHistory.find((p) => p.name === 'departure-check')!.build({ departureAt: '2026-09-20T08:00:00+02:00' });
  assert.match(departurePrompt.messages[0]!.content.text, /get_departure_readiness/);
  assert.match(departurePrompt.messages[0]!.content.text, /2026-09-20T08:00:00\+02:00/);
});

test('POLESTAR_TOOLSETS filters exposed tools and rejects unknown names', () => {
  assert.throws(
    () => loadConfig({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_TOOLSETS: 'core,unknown' }),
    InvalidConfigError,
  );
  const engineCoreOnly = buildEngine({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_TOOLSETS: 'core' });
  const surfaceCore = createMcpServer(engineCoreOnly);
  assert.ok(surfaceCore.toolNames.includes('get_car_status'));
  assert.ok(surfaceCore.toolNames.includes('get_fleet_status'));
  assert.ok(surfaceCore.toolNames.includes('plan_trip_range'));
  assert.ok(!surfaceCore.toolNames.includes('get_battery'));

  const historyDir = mkdtempSync(join(tmpdir(), 'polestar-toolsets-'));
  const engineNoHistoryTools = buildEngine({
    POLESTAR_FIXTURES_DIR: DUMP,
    POLESTAR_HISTORY_DIR: historyDir,
    POLESTAR_TOOLSETS: 'core,domains',
  });
  const surfaceNoHistory = createMcpServer(engineNoHistoryTools);
  assert.ok(!surfaceNoHistory.toolNames.includes('get_history'));
  assert.equal(surfaceNoHistory.promptNames.length, 4);
});

test('POLESTAR_SAMPLE_DOMAINS validates names and rejects unknown Domains', () => {
  const cfg = loadConfig({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_SAMPLE_DOMAINS: 'battery,telemetry/health' });
  assert.deepEqual(cfg.sampleDomains, ['battery', 'health']);
  assert.throws(
    () => loadConfig({ POLESTAR_FIXTURES_DIR: DUMP, POLESTAR_SAMPLE_DOMAINS: 'battery,not-a-domain' }),
    InvalidConfigError,
  );
});

test('createFetchHandler enforces Host, Origin, Bearer token, 413 size guard, and answers MCP initialize', async () => {
  const engine = buildEngine({
    POLESTAR_FIXTURES_DIR: DUMP,
    POLESTAR_HTTP_TOKEN: 'secret-token-for-fetch-test',
  });
  const bind = decideBind({ host: '127.0.0.1', token: 'secret-token-for-fetch-test' });
  assert.equal(bind.ok, true);
  if (!bind.ok) return;

  const fetchHandler = createFetchHandler(engine, bind, { maxRequestBytes: 512 });

  // Bad host -> 403
  const badHost = await fetchHandler(new Request('http://evil.example/mcp', { method: 'POST', headers: { host: 'evil.example' } }));
  assert.equal(badHost.status, 403);

  // Missing bearer -> 401
  const noAuth = await fetchHandler(new Request('http://127.0.0.1:8420/mcp', { method: 'POST', headers: { host: '127.0.0.1:8420' } }));
  assert.equal(noAuth.status, 401);

  // Oversized Content-Length -> 413
  const tooLarge = await fetchHandler(
    new Request('http://127.0.0.1:8420/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:8420',
        authorization: 'Bearer secret-token-for-fetch-test',
        'content-length': '1024',
      },
    }),
  );
  assert.equal(tooLarge.status, 413);

  // Valid MCP initialize request -> 200
  const initBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fetch-test', version: '1.0' } },
  });
  const ok = await fetchHandler(
    new Request('http://127.0.0.1:8420/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:8420',
        authorization: 'Bearer secret-token-for-fetch-test',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initBody,
    }),
  );
  assert.equal(ok.status, 200);
});
