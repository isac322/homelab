import { Client, Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';

const DEFAULT_MAX_ATTEMPTS = 30;

export async function connectTemporalNativeWithRetry(params: {
  address: string;
  role: string;
  maxAttempts?: number;
}): Promise<NativeConnection> {
  const maxAttempts = params.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await NativeConnection.connect({ address: params.address });
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      const delayMs = Math.min(5000, attempt * 1000);
      console.warn(
        `[${params.role}] waiting for Temporal at ${params.address} (attempt ${attempt}): ${(err as Error).message}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export async function connectTemporalClientWithRetry(params: {
  address: string;
  namespace: string;
  role: string;
  maxAttempts?: number;
}): Promise<Client> {
  const maxAttempts = params.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      const connection = await Connection.connect({ address: params.address });
      return new Client({ connection, namespace: params.namespace });
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      const delayMs = Math.min(5000, attempt * 1000);
      console.warn(
        `[${params.role}] waiting for Temporal client at ${params.address} (attempt ${attempt}): ${(err as Error).message}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}
