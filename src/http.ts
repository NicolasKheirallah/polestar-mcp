import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createMcpHandler, type McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { bearerMatches, decideBind, decideHttpRequest, forbiddenBody, unauthenticatedBody, type BindSuccess } from './bind.js';

/** Upper bound on one JSON-RPC request body in HTTP mode, 4 MiB. */
export const MAX_HTTP_REQUEST_BYTES = 4 * 1024 * 1024;

/** The 413 body an oversized request gets: the same JSON-RPC error shape a client parses elsewhere. */
export function payloadTooLargeBody(limitBytes: number = MAX_HTTP_REQUEST_BYTES): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32000,
      message: `Payload Too Large: one request body must not exceed ${limitBytes} bytes.`,
    },
  });
}

/** Optional per-listener limits; production uses the constants, a test may lower them. */
export interface HttpHandlerOptions {
  maxRequestBytes?: number;
}

export interface HttpEngine {
  config: {
    httpHost: string;
    httpToken: string;
    httpAllowedOrigins: string[];
  };
  sampler?: { stop(): void } | undefined;
  log(message: string): void;
}

/**
 * Web Fetch handler for one bound MCP listener (Cloudflare Workers, Deno, Bun,
 * or Node Fetch runtimes). Applies the same Host, Origin, bearer token, and
 * request size guards as the Node HTTP handler before invoking `createMcpHandler`.
 */
export function createFetchHandlerForServer(
  engine: HttpEngine,
  bind: BindSuccess,
  createServer: () => McpServer,
  options: HttpHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const token = bind.token;
  const maxRequestBytes = options.maxRequestBytes ?? MAX_HTTP_REQUEST_BYTES;
  const handler = createMcpHandler(createServer, { legacy: 'stateless', maxRequestBodySize: maxRequestBytes });
  return async (request: Request): Promise<Response> => {
    let hostHeader = request.headers.get('host') ?? undefined;
    if (hostHeader === undefined) {
      try {
        hostHeader = new URL(request.url).host;
      } catch {
        hostHeader = undefined;
      }
    }
    const guard = decideHttpRequest({
      boundHost: bind.host,
      allowedOrigins: engine.config.httpAllowedOrigins,
      hostHeader,
      originHeader: request.headers.get('origin') ?? undefined,
    });
    if (!guard.ok) {
      return new Response(forbiddenBody(guard.message), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (token !== undefined && !bearerMatches(request.headers.get('authorization') ?? undefined, token)) {
      return new Response(unauthenticatedBody(), {
        status: 401,
        headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer' },
      });
    }
    const declared = Number(request.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxRequestBytes) {
      return new Response(payloadTooLargeBody(maxRequestBytes), {
        status: 413,
        headers: { 'content-type': 'application/json' },
      });
    }
    return handler.fetch(request);
  };
}

/**
 * The HTTP request gate for one bound listener: Host, Origin and bearer token,
 * all decided from headers before the transport reads a byte of the body.
 */
export function createHttpHandlerForServer(
  engine: HttpEngine,
  bind: BindSuccess,
  createServer: () => McpServer,
  options: HttpHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const token = bind.token;
  const maxRequestBytes = options.maxRequestBytes ?? MAX_HTTP_REQUEST_BYTES;
  const handler = createMcpHandler(createServer, { legacy: 'stateless', maxRequestBodySize: maxRequestBytes });
  const nodeHandler = toNodeHandler(handler, {
    maxRequestBodySize: maxRequestBytes,
    onerror: (err) => engine.log(`HTTP adapter failure: ${err.message}`),
  });
  return (req: IncomingMessage, res: ServerResponse) => {
    const guard = decideHttpRequest({
      boundHost: bind.host,
      allowedOrigins: engine.config.httpAllowedOrigins,
      hostHeader: req.headers.host,
      originHeader: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    });
    if (!guard.ok) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(forbiddenBody(guard.message));
      return;
    }
    if (token !== undefined && !bearerMatches(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined, token)) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' }).end(unauthenticatedBody());
      return;
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxRequestBytes) {
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end(payloadTooLargeBody(maxRequestBytes));
      return;
    }
    void nodeHandler(
      req as unknown as Parameters<typeof nodeHandler>[0],
      res as unknown as Parameters<typeof nodeHandler>[1],
    ).catch((err: unknown) => {
      engine.log(`HTTP request failed: ${err instanceof Error ? err.message : err}`);
      if (!res.headersSent) res.writeHead(500).end();
    });
  };
}

/** Serve the MCP surface over Streamable HTTP (stateless mode). */
export async function serveHttpListener(
  engine: HttpEngine,
  port: number,
  createServer: () => McpServer,
  startSampler: () => void,
  installShutdown: (shutdown: () => Promise<void>, log: (message: string) => void) => void,
): Promise<void> {
  const bind = decideBind({ host: engine.config.httpHost, token: engine.config.httpToken });
  if (!bind.ok) throw new Error(bind.reason);
  const { host } = bind;
  const guarded = createHttpServer(createHttpHandlerForServer(engine, bind, createServer));
  if (bind.token !== undefined) engine.log('HTTP mode: Authorization: Bearer <POLESTAR_HTTP_TOKEN> required');
  const origins = engine.config.httpAllowedOrigins;
  engine.log(
    origins.length === 0
      ? 'HTTP mode: Origin must match the request host; set POLESTAR_HTTP_ALLOWED_ORIGINS to admit a browser client'
      : `HTTP mode: allowed origins ${origins.join(', ')}`,
  );
  await new Promise<void>((resolveListen) => guarded.listen(port, host, resolveListen));
  startSampler();
  installShutdown(
    async () => {
      engine.sampler?.stop();
      guarded.closeIdleConnections?.();
      await new Promise<void>((resolveClose) => guarded.close(() => resolveClose()));
    },
    engine.log,
  );
  engine.log(`HTTP mode: http://${host}:${port} (stateless; tools, resources and prompts; no subscriptions)`);
}
