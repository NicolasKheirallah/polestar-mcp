import { McpServer, ProtocolError, ProtocolErrorCode, ResourceTemplate } from '@modelcontextprotocol/server';
import { DOMAINS } from './domains.js';
import { maskVin, maskVinsInText } from './format.js';
import type { PolestarClient } from './client.js';
import type { SubscriptionPoller } from './subscriptions.js';
import { resultText, type ToolDeps } from './tool-output.js';
import { UI_APP_RESOURCES } from './ui-apps.js';
import { readDomain } from './vehicle-read.js';

export const RESOURCE_KINDS = ['telemetry', 'charging'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export interface ResourceEngine {
  client: PolestarClient;
  config: { allowLocation: boolean };
}

function domainsOf(kind: ResourceKind, allowLocation = true): string[] {
  return DOMAINS.filter((d) => d.kind === kind && (allowLocation || !(d.kind === 'telemetry' && d.name === 'location'))).map(
    (d) => d.name,
  );
}

/**
 * A vehicle's display label in resource text: the configured owner label when
 * one exists, otherwise the VIN itself, masked when POLESTAR_REDACT_VIN is on.
 */
function resourceLabel(vin: string, deps: ToolDeps): string {
  const label = deps.vehicleLabels[vin.toUpperCase()];
  return label !== undefined ? label : maskVin(vin, deps.redactVin);
}

export interface VehicleResource {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

type ResourceVariables = Record<string, string | string[] | undefined>;

/** Every Domain of a kind for every vehicle the credential can reach. */
export async function listVehicleResources(
  engine: ResourceEngine,
  deps: ToolDeps,
  kind: ResourceKind,
): Promise<VehicleResource[]> {
  const vins = await engine.client.vehicles();
  return vins.flatMap((vin) => {
    const label = resourceLabel(vin, deps);
    return domainsOf(kind, engine.config.allowLocation).map((domain) => ({
      uri: `polestar://vehicle/${vin}/${kind}/${domain}`,
      name: `${domain} (${label})`,
      description: `${kind}/${domain} for vehicle ${label}`,
      mimeType: 'text/plain',
    }));
  });
}

/** Completion values for a resource template variable; VINs obey POLESTAR_REDACT_VIN. */
export async function completeVehicleResource(
  engine: ResourceEngine,
  deps: ToolDeps,
  kind: ResourceKind,
  variable: 'vin' | 'domain',
  value: string,
): Promise<string[]> {
  if (variable === 'domain') {
    return domainsOf(kind, engine.config.allowLocation)
      .filter((d) => d.includes(value.toLowerCase()))
      .slice(0, 20);
  }
  let vins: string[];
  try {
    vins = await engine.client.vehicles();
  } catch {
    return [];
  }
  return vins
    .map((vin) => maskVin(vin, deps.redactVin))
    .filter((vin) => vin.toLowerCase().includes(value.toLowerCase()))
    .slice(0, 20);
}

/** One resource read, sharing the exact readDomain path with domain tools. */
export async function readVehicleResource(
  deps: ToolDeps,
  kind: ResourceKind,
  uri: URL,
  variables: ResourceVariables,
): Promise<{ contents: Array<{ uri: string; text: string; mimeType: string }> }> {
  const rawVin = variables.vin;
  let vin: string;
  try {
    vin = decodeURIComponent(String(Array.isArray(rawVin) ? rawVin[0] ?? '' : rawVin ?? ''));
  } catch {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'The VIN segment of the resource URI has invalid percent-encoding.',
    );
  }
  const domain = String(Array.isArray(variables.domain) ? variables.domain[0] ?? '' : variables.domain ?? '');
  const spec = DOMAINS.find((d) => d.kind === kind && d.name === domain.toLowerCase());
  if (!spec) {
    const exception =
      deps.redactVin
        ? ' Resource names, descriptions and completions are masked because POLESTAR_REDACT_VIN is on; the resource URI keeps the raw VIN as the documented exception.'
        : '';
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Unknown ${kind} domain ${JSON.stringify(domain)}. Use one of the resource domains listed in resources/list.${exception}`,
    );
  }
  // When POLESTAR_REDACT_VIN=1, resource completions emit masked VINs
  // (e.g. YSM…001). Unmask a unique match back to the real VIN so completed
  // URIs remain readable, refusing collisions cleanly.
  if (deps.redactVin && vin !== '' && (vin.includes('…') || vin.includes('...'))) {
    const normalizedMask = vin.replace('...', '…');
    try {
      const visible = await deps.client.vehicles();
      const matches = visible.filter((candidate) => maskVin(candidate, true) === normalizedMask);
      if (matches.length === 1) vin = matches[0]!;
    } catch {
      // Fall through to readDomain with the raw input.
    }
  }
  const outcome = await readDomain(deps, spec, vin === '' ? {} : { vin }, undefined);
  const body = outcome.ok ? outcome.reading.text : resultText(outcome.result);
  return {
    contents: [{ uri: uri.href, text: outcome.ok ? body : maskVinsInText(body, deps.redactVin), mimeType: 'text/plain' }],
  };
}

/** Register vehicle telemetry and charging resources, completions, and optional stdio subscriptions. */
export function registerResources(
  server: McpServer,
  engine: ResourceEngine,
  deps: ToolDeps,
  subscriptions: SubscriptionPoller,
  subscriptionsAllowed: boolean,
): void {
  for (const kind of RESOURCE_KINDS) {
    const template = new ResourceTemplate(`polestar://vehicle/{vin}/${kind}/{domain}`, {
      list: async () => ({ resources: await listVehicleResources(engine, deps, kind) }),
      complete: {
        vin: (value) => completeVehicleResource(engine, deps, kind, 'vin', value),
        domain: (value) => completeVehicleResource(engine, deps, kind, 'domain', value),
      },
    });
    server.registerResource(
      `Vehicle ${kind} domains`,
      template,
      { description: `Live ${kind} for one vehicle and domain, humanized. The URI keeps the raw VIN. Large fleets list one entry per vehicle and domain (10 vehicles is 150 entries); prefer get_fleet_status for a one-call summary.`, mimeType: 'text/plain' },
      (uri, variables) => readVehicleResource(deps, kind, uri, variables as ResourceVariables),
    );
  }

  for (const app of UI_APP_RESOURCES) {
    server.registerResource(
      app.name,
      app.uri,
      {
        title: app.title,
        description: app.description,
        mimeType: app.mimeType,
      },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: app.mimeType, text: app.html }],
      }),
    );
  }

  if (!subscriptionsAllowed) return;
  server.server.setRequestHandler('resources/subscribe', async (request: { params: { uri: string } }) => {
    await subscriptions.subscribe(request.params.uri);
    return {};
  });
  server.server.setRequestHandler('resources/unsubscribe', async (request: { params: { uri: string } }) => {
    subscriptions.unsubscribe(request.params.uri);
    return {};
  });
}
