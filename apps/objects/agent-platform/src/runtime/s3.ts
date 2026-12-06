import fs from 'node:fs/promises';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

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
  const region = process.env.S3_REGION ?? 'ap-northeast-2';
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
  };
}

export function parseS3Uri(uri: string): { bucket: string; key: string } {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match || !match[1] || !match[2]) {
    throw new Error(`Invalid S3 URI: "${uri}"`);
  }
  return { bucket: match[1], key: match[2] };
}
