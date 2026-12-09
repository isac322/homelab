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
  putJson(key: string, value: unknown): Promise<string>;
  createPresignedPutUrl(key: string, contentType: string, expiresInSeconds?: number): Promise<{ url: string }>;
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

    async createPresignedPutUrl(
      key: string,
      contentType: string,
      expiresInSeconds = 900,
    ): Promise<{ url: string }> {
      const normalizedKey = key.replace(/^\/+/, '');
      const cmd = new PutObjectCommand({
        Bucket: config.bucket,
        Key: normalizedKey,
        ContentType: contentType,
      });
      const url = await getSignedUrl(client, cmd, { expiresIn: expiresInSeconds });
      return { url };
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
      let writeErr: Error | null = null;
      out.on('error', (err) => {
        writeErr = err;
      });
      try {
        for await (const chunk of stream) {
          if (writeErr) throw writeErr;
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
              const onDrain = () => {
                out.off('error', onErr);
                resolve();
              };
              const onErr = (err: Error) => {
                out.off('drain', onDrain);
                reject(err);
              };
              out.once('drain', onDrain);
              out.once('error', onErr);
            });
          }
        }
        if (writeErr) throw writeErr;
        await new Promise<void>((resolve, reject) => {
          const onFinish = () => {
            out.off('error', onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            out.off('finish', onFinish);
            reject(err);
          };
          out.once('finish', onFinish);
          out.once('error', onErr);
          out.end();
        });
        if (writeErr) throw writeErr;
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
  timeoutMs?: number;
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

  const timeoutMs = params.timeoutMs ?? 120_000;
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
    const rs = createReadStream(params.filePath);
    const failUpload = (err: Error) => {
      rs.destroy();
      req.destroy(err);
      reject(err);
    };
    req.setTimeout(timeoutMs, () => {
      failUpload(new Error(`Presigned PUT timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      rs.destroy();
      reject(err);
    });
    rs.on('error', (err) => failUpload(err));
    rs.pipe(req);
  });

  return { bytes: st.size, sha256 };
}
