import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface S3StoreConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

async function readSecretValue(envValue?: string, filePath?: string): Promise<string> {
  if (envValue && envValue.trim().length > 0) {
    return envValue.trim();
  }
  if (filePath) {
    const raw = await fs.readFile(filePath, 'utf8');
    return raw.trim();
  }
  return '';
}

export async function loadS3ConfigFromEnv(): Promise<S3StoreConfig> {
  const endpoint = process.env.S3_ENDPOINT ?? 'http://versitygw.object-storage.svc:7070';
  const bucket = process.env.S3_BUCKET ?? 'agent-platform-artifacts';
  const region = process.env.S3_REGION ?? 'us-east-1';
  const accessKeyId = await readSecretValue(
    process.env.AWS_ACCESS_KEY_ID,
    process.env.S3_ACCESS_KEY_FILE ?? '/run/agent-platform/s3/ACCESS_KEY_ID',
  );
  const secretAccessKey = await readSecretValue(
    process.env.AWS_SECRET_ACCESS_KEY,
    process.env.S3_SECRET_KEY_FILE ?? '/run/agent-platform/s3/ACCESS_SECRET_KEY',
  );

  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Missing S3 credentials (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY or mounted files).');
  }

  return { endpoint, bucket, region, accessKeyId, secretAccessKey };
}

export interface JsonObjectStore {
  readonly bucket: string;
  putJson(key: string, value: unknown): Promise<string>;
  getJson<T>(key: string): Promise<T | null>;
  listKeys(prefix: string, maxKeys?: number): Promise<string[]>;
  createPresignedPutUrl(key: string, contentType: string, expiresInSeconds?: number): Promise<{ url: string; uri: string }>;
  downloadToFile(key: string, destPath: string, maxBytes: number): Promise<{ bytes: number; sha256: string }>;
  deleteObject(key: string): Promise<void>;
  sweepPrefixOlderThan(prefix: string, maxAgeMs: number): Promise<number>;
}

export function createS3JsonStore(config: S3StoreConfig): JsonObjectStore {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  return {
    bucket: config.bucket,

    async putJson(key: string, value: unknown): Promise<string> {
      const normalizedKey = key.replace(/^\/+/, '');
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: normalizedKey,
          Body: JSON.stringify(value, null, 2),
          ContentType: 'application/json',
        }),
      );
      return `s3://${config.bucket}/${normalizedKey}`;
    },

    async getJson<T>(key: string): Promise<T | null> {
      const normalizedKey = key.replace(/^\/+/, '');
      try {
        const res = await client.send(
          new GetObjectCommand({
            Bucket: config.bucket,
            Key: normalizedKey,
          }),
        );
        if (!res.Body) return null;
        const text = await res.Body.transformToString('utf8');
        return JSON.parse(text) as T;
      } catch (err) {
        const name = (err as { name?: string }).name;
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (name === 'NoSuchKey' || status === 404) {
          return null;
        }
        throw err;
      }
    },

    async listKeys(prefix: string, maxKeys = 50): Promise<string[]> {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix.replace(/^\/+/, ''),
          MaxKeys: maxKeys,
        }),
      );
      return (res.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((k): k is string => typeof k === 'string');
    },

    async createPresignedPutUrl(
      key: string,
      contentType: string,
      expiresInSeconds = 900,
    ): Promise<{ url: string; uri: string }> {
      const normalizedKey = key.replace(/^\/+/, '');
      const cmd = new PutObjectCommand({
        Bucket: config.bucket,
        Key: normalizedKey,
        ContentType: contentType,
      });
      const url = await getSignedUrl(client, cmd, { expiresIn: expiresInSeconds });
      return { url, uri: `s3://${config.bucket}/${normalizedKey}` };
    },

    async downloadToFile(
      key: string,
      destPath: string,
      maxBytes: number,
    ): Promise<{ bytes: number; sha256: string }> {
      const normalizedKey = key.replace(/^\/+/, '');
      const res = await client.send(
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: normalizedKey,
        }),
      );
      if (!res.Body) {
        throw new Error(`Empty S3 body for s3://${config.bucket}/${normalizedKey}`);
      }
      const stream = res.Body as Readable;
      const hash = crypto.createHash('sha256');
      let totalBytes = 0;
      const out = createWriteStream(destPath, { mode: 0o600 });
      try {
        for await (const chunk of stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            throw new Error(
              `S3 object s3://${config.bucket}/${normalizedKey} exceeds maxBytes (${maxBytes})`,
            );
          }
          hash.update(buf);
          if (!out.write(buf)) {
            await new Promise<void>((resolve, reject) => {
              out.once('drain', resolve);
              out.once('error', reject);
            });
          }
        }
        await new Promise<void>((resolve, reject) => {
          out.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
        return { bytes: totalBytes, sha256: hash.digest('hex') };
      } catch (err) {
        out.destroy();
        await fs.rm(destPath, { force: true }).catch(() => undefined);
        throw err;
      }
    },

    async deleteObject(key: string): Promise<void> {
      const normalizedKey = key.replace(/^\/+/, '');
      await client.send(
        new DeleteObjectCommand({
          Bucket: config.bucket,
          Key: normalizedKey,
        }),
      );
    },

    async sweepPrefixOlderThan(prefix: string, maxAgeMs: number): Promise<number> {
      const cutoff = Date.now() - maxAgeMs;
      let continuationToken: string | undefined;
      let deleted = 0;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: config.bucket,
            Prefix: prefix.replace(/^\/+/, ''),
            ContinuationToken: continuationToken,
          }),
        );
        for (const obj of page.Contents ?? []) {
          if (obj.Key && obj.LastModified && obj.LastModified.getTime() < cutoff) {
            await this.deleteObject(obj.Key);
            deleted += 1;
          }
        }
        continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (continuationToken);
      return deleted;
    },
  };
}

export async function uploadFileViaPresignedUrl(params: {
  presignedUrl: string;
  filePath: string;
  contentType: string;
}): Promise<{ bytes: number; sha256: string }> {
  const st = await fs.stat(params.filePath);
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(params.filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', resolve);
    rs.on('error', reject);
  });
  const sha256 = hash.digest('hex');

  const url = new URL(params.presignedUrl);
  const transport = url.protocol === 'https:' ? https : http;
  await new Promise<void>((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method: 'PUT',
        headers: {
          'Content-Type': params.contentType,
          'Content-Length': String(st.size),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(
              new Error(
                `Presigned PUT failed HTTP ${res.statusCode ?? 0}: ${Buffer.concat(chunks).toString('utf8').slice(0, 300)}`,
              ),
            );
          }
        });
      },
    );
    req.on('error', reject);
    const rs = createReadStream(params.filePath);
    rs.on('error', (err) => req.destroy(err));
    rs.pipe(req);
  });

  return { bytes: st.size, sha256 };
}

export function parseS3Uri(uri: string): { bucket: string; key: string } {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match || !match[1] || !match[2]) {
    throw new Error(`Invalid S3 URI: "${uri}"`);
  }
  return { bucket: match[1], key: match[2] };
}
