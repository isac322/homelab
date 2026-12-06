import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const ALLOWED_BANK_REGEX = /^repo--isac322--[a-z0-9-]+$/;

export interface HindsightBrokerConfig {
  port: number;
  hindsightApiUrl: string;
  hindsightApiKey: string;
  brokerAuthToken: string;
  shadowMode: boolean;
}

async function readSecret(envVal?: string, filePath?: string): Promise<string> {
  if (envVal && envVal.trim()) return envVal.trim();
  if (filePath) {
    return (await fs.readFile(filePath, 'utf8')).trim();
  }
  return '';
}

function timingSafeBearerMatch(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue || !headerValue.startsWith('Bearer ')) {
    return false;
  }
  const actual = Buffer.from(headerValue.slice('Bearer '.length).trim(), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (actual.length !== expected.length || actual.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

export function createHindsightBrokerServer(config: HindsightBrokerConfig): http.Server {
  return http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', shadowMode: config.shadowMode }));
      return;
    }

    if (!timingSafeBearerMatch(req.headers.authorization, config.brokerAuthToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'POST' && url === '/recall') {
      try {
        const body = (await readJsonBody(req)) as {
          bank?: string;
          query?: string;
          tags?: string[];
          limit?: number;
        };
        if (!body.bank || !ALLOWED_BANK_REGEX.test(body.bank)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'disallowed hindsight bank' }));
          return;
        }
        if (!body.query || body.query.trim().length < 2) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'query required' }));
          return;
        }

        const upstream = await fetch(
          `${config.hindsightApiUrl.replace(/\/+$/, '')}/v1/default/banks/${body.bank}/memories/recall`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.hindsightApiKey}`,
            },
            body: JSON.stringify({
              query: body.query,
              tags: body.tags ?? ['bot:haechi', 'bot:shared'],
              tags_match: 'any_strict',
              budget: 'low',
              max_tokens: 1500,
              include: { entities: true },
            }),
          },
        );

        if (upstream.status === 404) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        if (!upstream.ok) {
          const text = await upstream.text();
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `hindsight upstream ${upstream.status}`, detail: text.slice(0, 300) }));
          return;
        }

        const payload = (await upstream.json()) as {
          results?: Array<{ id?: string; text?: string; content?: string; tags?: string[] }>;
        };
        const items = (payload.results ?? []).slice(0, body.limit ?? 5).map((r) => ({
          id: r.id,
          content: r.text ?? r.content ?? '',
          tags: r.tags ?? [],
          referencedPaths: [],
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (req.method === 'POST' && url === '/retain') {
      try {
        const body = (await readJsonBody(req)) as {
          bank?: string;
          summary?: string;
          tags?: string[];
        };
        if (!body.bank || !ALLOWED_BANK_REGEX.test(body.bank)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'disallowed hindsight bank' }));
          return;
        }

        if (config.shadowMode) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ retained: false, shadowDryRun: true, bank: body.bank }));
          return;
        }

        const upstream = await fetch(
          `${config.hindsightApiUrl.replace(/\/+$/, '')}/v1/default/banks/${body.bank}/memories`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.hindsightApiKey}`,
            },
            body: JSON.stringify({
              items: [{ content: body.summary ?? '', tags: body.tags ?? ['bot:shared'] }],
              async: true,
            }),
          },
        );

        res.writeHead(upstream.ok ? 200 : 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ retained: upstream.ok, status: upstream.status }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}

export async function startHindsightBrokerFromEnv(): Promise<http.Server> {
  const port = Number.parseInt(process.env.HINDSIGHT_BROKER_PORT ?? '8081', 10);
  const hindsightApiUrl = process.env.HINDSIGHT_API_URL ?? 'http://hindsight-api.hindsight.svc:8888';
  const hindsightApiKey = await readSecret(
    process.env.HINDSIGHT_API_TENANT_API_KEY,
    process.env.HINDSIGHT_API_KEY_FILE ?? '/run/agent-platform/hindsight/api-key',
  );
  const brokerAuthToken = await readSecret(
    process.env.HINDSIGHT_BROKER_AUTH_TOKEN,
    process.env.HINDSIGHT_BROKER_AUTH_FILE ?? '/run/agent-platform/hindsight/broker-token',
  );
  const shadowMode = (process.env.SHADOW_MODE ?? 'true').toLowerCase() !== 'false';

  const server = createHindsightBrokerServer({
    port,
    hindsightApiUrl,
    hindsightApiKey,
    brokerAuthToken,
    shadowMode,
  });

  await new Promise<void>((resolve) => {
    server.listen(port, '0.0.0.0', resolve);
  });
  console.log(`[hindsight-broker] listening on :${port} (shadowMode=${shadowMode})`);
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startHindsightBrokerFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
