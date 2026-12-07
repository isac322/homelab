import { startAgentGatewayFromEnv } from './agent-gateway.js';
import { startControlWorkerFromEnv } from './control-worker.js';
import { startHaechiWorkerFromEnv } from './haechi-worker.js';
import { startWebhookServerFromEnv } from './webhook-server.js';

async function main(): Promise<void> {
  const role = process.env.AGENT_ROLE;
  switch (role) {
    case 'agent-gateway':
      await startAgentGatewayFromEnv();
      break;
    case 'agent-webhook':
      await startWebhookServerFromEnv();
      break;
    case 'control-worker':
      await startControlWorkerFromEnv();
      break;
    case 'haechi-worker':
      await startHaechiWorkerFromEnv();
      break;
    default:
      throw new Error(
        `Unknown or unset AGENT_ROLE="${role ?? ''}". Expected one of: agent-gateway, agent-webhook, control-worker, haechi-worker.`,
      );
  }
}

main().catch((err) => {
  console.error('[agent-platform] fatal error:', err);
  process.exit(1);
});
