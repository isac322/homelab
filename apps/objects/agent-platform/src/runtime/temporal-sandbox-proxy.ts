import http from 'node:http';
import http2 from 'node:http2';
import { pathToFileURL } from 'node:url';

/**
 * Strict gRPC method allowlist for sandbox workers connecting to Temporal via :7234.
 * Sandboxed workers can ONLY poll/heartbeat/respond on Activity tasks — never start, signal,
 * terminate, or poll Workflow tasks.
 */
export const ALLOWED_SANDBOX_GRPC_METHODS = new Set([
  '/temporal.api.workflowservice.v1.WorkflowService/GetSystemInfo',
  '/temporal.api.workflowservice.v1.WorkflowService/DescribeNamespace',
  '/temporal.api.workflowservice.v1.WorkflowService/PollActivityTaskQueue',
  '/temporal.api.workflowservice.v1.WorkflowService/RespondActivityTaskCompleted',
  '/temporal.api.workflowservice.v1.WorkflowService/RespondActivityTaskCompletedById',
  '/temporal.api.workflowservice.v1.WorkflowService/RespondActivityTaskFailed',
  '/temporal.api.workflowservice.v1.WorkflowService/RespondActivityTaskFailedById',
  '/temporal.api.workflowservice.v1.WorkflowService/RespondActivityTaskCanceled',
  '/temporal.api.workflowservice.v1.WorkflowService/RespondActivityTaskCanceledById',
  '/temporal.api.workflowservice.v1.WorkflowService/RecordActivityTaskHeartbeat',
  '/temporal.api.workflowservice.v1.WorkflowService/RecordActivityTaskHeartbeatById',
  '/temporal.api.workflowservice.v1.WorkflowService/RecordWorkerHeartbeat',
  '/temporal.api.workflowservice.v1.WorkflowService/ShutdownWorker',
]);

export interface TemporalSandboxProxyOptions {
  grpcPort: number;
  healthPort: number;
  upstreamTarget: string;
}

export interface RunningTemporalSandboxProxy {
  grpcServer: http2.Http2Server;
  healthServer: http.Server;
  grpcPort: number;
  healthPort: number;
  close(): Promise<void>;
}

const HOP_BY_HOP_FILTERED = new Set([
  ':method',
  ':path',
  ':scheme',
  ':authority',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'host',
]);

function copySafeHeaders(
  headers: http2.IncomingHttpHeaders,
): http2.OutgoingHttpHeaders {
  const out: http2.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_FILTERED.has(lower) || lower.startsWith(':')) continue;
    out[lower] = v;
  }
  return out;
}

export async function startTemporalSandboxProxy(
  options: TemporalSandboxProxyOptions,
): Promise<RunningTemporalSandboxProxy> {
  const upstreamUrl = options.upstreamTarget.startsWith('http')
    ? options.upstreamTarget
    : `http://${options.upstreamTarget}`;

  let clientSession: http2.ClientHttp2Session | null = null;
  const getUpstreamSession = (): http2.ClientHttp2Session => {
    if (clientSession && !clientSession.closed && !clientSession.destroyed) {
      return clientSession;
    }
    const next = http2.connect(upstreamUrl);
    next.on('error', (err) => {
      console.warn(`[temporal-sandbox-proxy] upstream error: ${err.message}`);
      clientSession = null;
    });
    next.on('close', () => {
      if (clientSession === next) {
        clientSession = null;
      }
    });
    clientSession = next;
    return next;
  };

  const grpcServer = http2.createServer();

  grpcServer.on('stream', (downstream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    const rpcPath = String(headers[':path'] ?? '');
    if (!ALLOWED_SANDBOX_GRPC_METHODS.has(rpcPath)) {
      downstream.respond(
        {
          ':status': 200,
          'content-type': 'application/grpc',
          'grpc-status': '7',
          'grpc-message': `method denied by temporal-sandbox-proxy: ${rpcPath}`,
        },
        { endStream: true },
      );
      return;
    }

    let upstreamStream: http2.ClientHttp2Stream;
    try {
      const session = getUpstreamSession();
      const outgoingHeaders: http2.OutgoingHttpHeaders = {
        ':method': headers[':method'] ?? 'POST',
        ':path': rpcPath,
        ...copySafeHeaders(headers),
      };
      upstreamStream = session.request(outgoingHeaders, { waitForTrailers: true });
    } catch (err) {
      if (!downstream.destroyed) {
        downstream.respond(
          {
            ':status': 200,
            'content-type': 'application/grpc',
            'grpc-status': '14',
            'grpc-message': `upstream connect failed: ${(err as Error).message}`,
          },
          { endStream: true },
        );
      }
      return;
    }

    let headersSent = false;
    let pendingTrailers: http2.OutgoingHttpHeaders | null = null;
    let trailersSent = false;

    const flushTrailers = (): void => {
      if (trailersSent || downstream.destroyed) return;
      trailersSent = true;
      downstream.sendTrailers(pendingTrailers ?? {});
    };

    downstream.pipe(upstreamStream);

    downstream.on('wantTrailers', () => {
      flushTrailers();
    });

    upstreamStream.on('response', (respHeaders, flags) => {
      if (downstream.destroyed) return;
      headersSent = true;
      const safe = copySafeHeaders(respHeaders);
      safe[':status'] = respHeaders[':status'] ?? 200;
      const endStream = Boolean(flags & http2.constants.NGHTTP2_FLAG_END_STREAM);
      downstream.respond(safe, {
        waitForTrailers: !endStream,
        endStream,
      });
    });

    upstreamStream.on('data', (chunk) => {
      if (!downstream.destroyed) {
        downstream.write(chunk);
      }
    });

    upstreamStream.on('trailers', (trailers) => {
      const cleanTrailers: http2.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(trailers)) {
        if (v !== undefined && !k.startsWith(':')) {
          cleanTrailers[k] = v;
        }
      }
      pendingTrailers = cleanTrailers;
    });

    upstreamStream.on('end', () => {
      if (!downstream.destroyed) {
        downstream.end();
      }
    });

    upstreamStream.on('error', (err) => {
      if (downstream.destroyed) return;
      if (!headersSent) {
        downstream.respond(
          {
            ':status': 200,
            'content-type': 'application/grpc',
            'grpc-status': '14',
            'grpc-message': `upstream error: ${err.message}`,
          },
          { endStream: true },
        );
      } else {
        downstream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      }
    });

    downstream.on('close', () => {
      if (!upstreamStream.destroyed) {
        upstreamStream.close();
      }
    });
  });

  const healthServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', upstream: upstreamUrl }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise<void>((resolve) => grpcServer.listen(options.grpcPort, '0.0.0.0', resolve)),
    new Promise<void>((resolve) => healthServer.listen(options.healthPort, '0.0.0.0', resolve)),
  ]);

  const grpcAddr = grpcServer.address();
  const healthAddr = healthServer.address();
  const grpcPort = typeof grpcAddr === 'object' && grpcAddr ? grpcAddr.port : options.grpcPort;
  const healthPort = typeof healthAddr === 'object' && healthAddr ? healthAddr.port : options.healthPort;

  console.log(
    `[temporal-sandbox-proxy] gRPC allowlist proxy listening on :${grpcPort} -> ${upstreamUrl}, health on :${healthPort}`,
  );

  return {
    grpcServer,
    healthServer,
    grpcPort,
    healthPort,
    async close() {
      clientSession?.close();
      await Promise.all([
        new Promise<void>((resolve) => grpcServer.close(() => resolve())),
        new Promise<void>((resolve) => healthServer.close(() => resolve())),
      ]);
    },
  };
}

export async function startTemporalSandboxProxyFromEnv(): Promise<RunningTemporalSandboxProxy> {
  return startTemporalSandboxProxy({
    grpcPort: Number.parseInt(process.env.SANDBOX_PROXY_PORT ?? '7234', 10),
    healthPort: Number.parseInt(process.env.SANDBOX_PROXY_HEALTH_PORT ?? '8082', 10),
    upstreamTarget: process.env.TEMPORAL_UPSTREAM ?? 'temporal.agent-control.svc:7233',
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startTemporalSandboxProxyFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
