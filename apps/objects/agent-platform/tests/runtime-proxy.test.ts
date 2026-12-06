import http2 from 'node:http2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTemporalSandboxProxy, type RunningTemporalSandboxProxy } from '../src/runtime/temporal-sandbox-proxy.js';

let upstreamServer: http2.Http2Server;
let proxy: RunningTemporalSandboxProxy;

beforeAll(async () => {
  upstreamServer = http2.createServer();
  upstreamServer.on('stream', (stream, headers) => {
    const rpcPath = String(headers[':path'] ?? '');
    stream.respond(
      {
        ':status': 200,
        'content-type': 'application/grpc',
      },
      { waitForTrailers: true },
    );
    stream.on('wantTrailers', () => {
      stream.sendTrailers({
        'grpc-status': '0',
        'x-upstream-rpc': rpcPath,
      });
    });
    stream.end(Buffer.from('ok'));
  });

  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const addr = upstreamServer.address();
  const upstreamPort = typeof addr === 'object' && addr ? addr.port : 0;

  proxy = await startTemporalSandboxProxy({
    grpcPort: 0,
    healthPort: 0,
    upstreamTarget: `http://127.0.0.1:${upstreamPort}`,
  });
});

afterAll(async () => {
  await proxy?.close();
  await new Promise<void>((resolve) => upstreamServer?.close(() => resolve()));
});

async function callGrpcRpc(
  port: number,
  rpcPath: string,
): Promise<{
  status: number;
  headers: http2.IncomingHttpHeaders;
  trailers: http2.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const client = http2.connect(`http://127.0.0.1:${port}`);
    client.on('error', reject);
    const req = client.request({
      ':method': 'POST',
      ':path': rpcPath,
      'content-type': 'application/grpc',
    });

    let status = 0;
    let headers: http2.IncomingHttpHeaders = {};
    let trailers: http2.IncomingHttpHeaders = {};
    const chunks: Buffer[] = [];

    req.on('response', (respHeaders) => {
      headers = respHeaders;
      status = Number(respHeaders[':status'] ?? 0);
    });
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('trailers', (t) => {
      trailers = t;
    });
    req.on('end', () => {
      client.close();
      resolve({ status, headers, trailers, body: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', (err) => {
      client.close();
      reject(err);
    });
    req.end();
  });
}

describe('temporal-sandbox-proxy gRPC allowlist', () => {
  it('forwards allowlisted activity & read-only DescribeNamespace RPCs and trailers to upstream', async () => {
    for (const rpcPath of [
      '/temporal.api.workflowservice.v1.WorkflowService/PollActivityTaskQueue',
      '/temporal.api.workflowservice.v1.WorkflowService/DescribeNamespace',
    ]) {
      const res = await callGrpcRpc(proxy.grpcPort, rpcPath);
      expect(res.status).toBe(200);
      expect(res.trailers['grpc-status']).toBe('0');
      expect(res.trailers['x-upstream-rpc']).toBe(rpcPath);
      expect(res.body).toBe('ok');
    }
  });

  it('rejects non-allowlisted workflow RPCs with gRPC PERMISSION_DENIED (status 7)', async () => {
    const res = await callGrpcRpc(
      proxy.grpcPort,
      '/temporal.api.workflowservice.v1.WorkflowService/StartWorkflowExecution',
    );
    expect(res.status).toBe(200);
    // HTTP/2 gRPC Trailers-Only delivers status inside initial HEADERS frame with END_STREAM
    expect(res.headers['grpc-status'] ?? res.trailers['grpc-status']).toBe('7');
    expect(String(res.headers['grpc-message'] ?? res.trailers['grpc-message'] ?? '')).toContain(
      'method denied',
    );
  });

  it('exposes /healthz HTTP probe endpoint', async () => {
    const res = await fetch(`http://127.0.0.1:${proxy.healthPort}/healthz`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string };
    expect(json.status).toBe('ok');
  });
});
