import { McpServer, completable } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { maskVin, maskVinsInText, type Units } from './format.js';
import type { PolestarClient } from './client.js';
import { historyToolNames } from './history-tools.js';
import { extraHistoryToolNames } from './extra-history-tools.js';

/** Inputs used to generate the MCP initialize instructions string from live config. */
export interface InstructionsInput {
  aggregates: readonly string[];
  domainCount: number;
  budgetLimit: number;
  minuteLimit: number;
  history: boolean;
  units: Units;
  delegated: boolean;
}

export function buildInstructions(input: InstructionsInput): string {
  return [
    'Polestar Data Portal (M2M) is READ-ONLY: every tool is a GET, no command is sent to the car.',
    'A vin argument is optional when the credential sees exactly one vehicle; list_vehicles names the vehicles this credential can reach.',
    'Domain data is reported by the car, not by the API: fields are absent when unreported, and a whole domain can answer DATA_NOT_AVAILABLE. That is normal, not an error.',
    ...(input.aggregates.length > 0
      ? [`Prefer ${input.aggregates.join(' or ')} over the ${input.domainCount} individual domain reads; every live call spends a shared allowance of ${input.budgetLimit.toLocaleString('en-US')} calls/day and ${input.minuteLimit}/minute, and polestar_status reports what is left.`]
      : [`Every live call spends a shared allowance of ${input.budgetLimit.toLocaleString('en-US')} calls/day and ${input.minuteLimit}/minute.`]),
    'Every payload carries an age: charging configuration can be days old while telemetry is minutes old, so read the age before treating a value as current.',
    ...(input.history
      ? [`History tools (${[...historyToolNames, ...extraHistoryToolNames].join(', ')}) answer from the local history store and are empty until a read has been recorded.`]
      : []),
    `Distances are rendered in ${input.units === 'mi' ? 'miles' : 'kilometres'}.`,
    ...(input.delegated
      ? ["A delegated_account_id from POLESTAR_DELEGATED_ACCOUNT_IDS reads that account's shared vehicles for one call."]
      : []),
    'Failures return structured JSON with a code and httpStatus, plus requestId when the upstream sent one; quote it only then.',
  ].join(' ');
}

/** One prompt as a value: the same array is what the server registers and what a test renders. */
export interface PromptSpec {
  name: string;
  title: string;
  description: string;
  argsSchema: z.ZodRawShape;
  build(args: Record<string, unknown> | undefined): {
    messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>;
  };
}

/** The prompt surface for one running configuration. */
export function promptSpecs(options: { history: boolean; redactVin?: boolean }): PromptSpec[] {
  const first = (value: unknown): string | undefined =>
    Array.isArray(value) ? (value[0] as string | undefined) : typeof value === 'string' ? value : undefined;
  const message = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });
  const shownVin = (value: unknown): string | undefined => {
    const vin = first(value);
    return vin === undefined ? undefined : maskVinsInText(vin, options.redactVin === true);
  };

  const specs: PromptSpec[] = [
    {
      name: 'car-status',
      title: 'Car status briefing',
      description: 'A one-glance briefing: charge, range, security, and anything needing attention.',
      argsSchema: { vin: z.string().optional().describe('Vehicle VIN; omit on a single-vehicle credential to use that car.') },
      build(args) {
        const vin = shownVin(args?.vin);
        return message(
          `Give me a status briefing for my Polestar${vin ? ` (VIN ${vin})` : ''}. Use get_car_status, then is_car_secure, then get_needs_attention, and finish with a two-line summary plus anything that needs action.`,
        );
      },
    },
    {
      name: 'charge-plan',
      title: 'Cheapest charge plan',
      description: 'Plan the cheapest charging hours for tonight given spot prices.',
      argsSchema: { vin: z.string().optional().describe('Vehicle VIN; omit on a single-vehicle credential to use that car.'), prices: z.string().optional().describe('Hourly spot prices as JSON [{startsAt, price}]; omit to be asked for them before planning.') },
      build(args) {
        const vin = shownVin(args?.vin);
        const prices = first(args?.prices);
        return message(
          `I want to charge my Polestar as cheaply as possible tonight${vin ? ` (VIN ${vin})` : ''}. Spot prices from my tariff provider: ${prices ?? 'ask me for hourly prices as {"startsAt": ISO, "price": number} pairs before planning'}. Call plan_cheapest_charge with these prices and present the result as a simple schedule with estimated cost.`,
        );
      },
    },
    {
      name: 'departure-check',
      title: 'Departure readiness check',
      description: 'Check whether the car will be charged and preconditioned by your departure time.',
      argsSchema: { vin: z.string().optional().describe('Vehicle VIN; omit on a single-vehicle credential to use that car.'), departureAt: z.string().optional().describe('Requested departure as ISO 8601 with zone, e.g. 2026-09-20T14:00:00+02:00; omit to use the next scheduled climate timer.') },
      build(args) {
        const vin = shownVin(args?.vin);
        const departureAt = first(args?.departureAt);
        return message(
          `Check whether my Polestar${vin ? ` (VIN ${vin})` : ''} will be charged to its target and preconditioned${departureAt ? ` by ${departureAt}` : ' for the next scheduled departure'}. Call get_departure_readiness${departureAt ? ` with departureAt "${departureAt}"` : ''} and list any action I need to take in the Polestar app.`,
        );
      },
    },
  ];

  specs.push({
    name: 'road-trip',
    title: 'Road trip range check',
    description: 'Check whether current range covers a trip distance, with an optional winter derate.',
    argsSchema: {
      vin: z.string().optional().describe('Vehicle VIN; omit on a single-vehicle credential to use that car.'),
      distanceKm: z.string().optional().describe('One-way trip distance in km.'),
      roundTrip: z.string().optional().describe('Set to "yes" for a round trip (distance there and back).'),
      winter: z.string().optional().describe('Set to "yes" below freezing: applies a 20 percent cold-weather range derate, stated as an assumption.'),
    },
    build(args) {
      const vin = shownVin(args?.vin);
      const distanceKm = first(args?.distanceKm) ?? 'ask me for the one-way distance in km';
      const roundTrip = (first(args?.roundTrip) ?? '').toLowerCase() === 'yes';
      const winter = (first(args?.winter) ?? '').toLowerCase() === 'yes';
      return message(
        `Check whether my Polestar${vin ? ` (VIN ${vin})` : ''} can cover ${distanceKm} km${roundTrip ? ' each way (round trip)' : ''}${winter ? ', applying a 20 percent cold-weather derate' : ''}. Call plan_trip_range${winter ? ' with a winter derate and name it as an assumption' : ''} and say what to do if the range falls short.`,
      );
    },
  });

  if (options.history) {
    specs.push(
      {
        name: 'battery-health-report',
        title: 'Battery health report',
        description: 'Degradation and charging-session report from recorded history.',
        argsSchema: { vin: z.string().optional().describe('Vehicle VIN; omit on a single-vehicle credential to use that car.') },
        build(args) {
          const vin = shownVin(args?.vin);
          return message(
            `Report on my Polestar's battery health${vin ? ` (VIN ${vin})` : ''}: call get_degradation_report and get_charging_sessions, summarize the implied capacity trend, and say clearly whether there is enough history to conclude anything.`,
          );
        },
      },
      {
        name: 'weekly-digest',
        title: 'Weekly driving and charging digest',
        description: 'Summarize distance driven, energy added, and charging sessions over the last 7 days.',
        argsSchema: { vin: z.string().optional().describe('Vehicle VIN; omit on a single-vehicle credential to use that car.') },
        build(args) {
          const vin = shownVin(args?.vin);
          return message(
            `Give me a weekly digest for my Polestar${vin ? ` (VIN ${vin})` : ''}. Call get_weekly_digest and summarize distance driven, energy added, charging sessions, and any warnings recorded in local history.`,
          );
        },
      },
      {
        name: 'charging-cost',
        title: 'Charging cost summary',
        description: 'Estimate total charging cost over recorded sessions at a given electricity rate.',
        argsSchema: { vin: z.string().optional().describe('Vehicle VIN; omit on a single-vehicle credential to use that car.'), rate: z.string().optional().describe('Electricity rate per kWh in your own currency; omit to be asked before costing.') },
        build(args) {
          const vin = shownVin(args?.vin);
          const rate = first(args?.rate);
          return message(
            `Calculate my Polestar's recent charging cost${vin ? ` (VIN ${vin})` : ''}. ${rate ? `Use electricity rate ${rate} per kWh` : 'Ask me for my electricity price per kWh (or hourly prices)'} and call get_charging_cost to summarize energy from the grid and total cost.`,
          );
        },
      },
    );
  }
  return specs;
}

/**
 * VIN completion for every prompt that takes one: the same masked vehicle list
 * resources complete on, so a redacted transcript never leaks the identifier
 * through the completion path either.
 */
export function promptVinCompleter(
  client: Pick<PolestarClient, 'vehicles'>,
  redactVin: boolean,
): (value: string) => Promise<string[]> {
  return async (value: string) => {
    let vins: string[];
    try {
      vins = await client.vehicles();
    } catch {
      return [];
    }
    return vins.map((vin) => maskVin(vin, redactVin)).filter((vin) => vin.toLowerCase().includes(value.toLowerCase())).slice(0, 20);
  };
}

export function registerPrompts(
  server: McpServer,
  specs: readonly PromptSpec[],
  vinComplete?: (value: string) => Promise<string[]>,
): void {
  for (const spec of specs) {
    const shape = { ...(spec.argsSchema as Record<string, z.ZodTypeAny>) };
    if (vinComplete !== undefined && shape.vin !== undefined) {
      shape.vin = completable(shape.vin as z.ZodTypeAny, (value: unknown) => vinComplete(String(value ?? ''))) as typeof shape.vin;
    }
    server.registerPrompt(
      spec.name,
      { title: spec.title, description: spec.description, argsSchema: z.object(shape as z.ZodRawShape) },
      (args) => spec.build(args as Record<string, unknown> | undefined),
    );
  }
}
