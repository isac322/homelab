import { startAgentGatewayFromEnv } from './agent-gateway.js';
import { startControlWorkerFromEnv } from './control-worker.js';
import { startHaechiWorkerFromEnv } from './haechi-worker.js';
import { startHindsightBrokerFromEnv } from './hindsight-broker.js';
import { startTemporalSandboxProxyFromEnv } from './temporal-sandbox-proxy.js';

async function main(): Promise<void> {
  const role = process.env.AGENT_ROLE;
  switch (role) {
    case 'agent-gateway':
      await startAgentGatewayFromEnv();
      break;
    case 'control-worker':
      await startControlWorkerFromEnv();
      break;
    case 'haechi-worker':
      await startHaechiWorkerFromEnv();
      break;
    case 'hindsight-broker':
      await startHindsightBrokerFromEnv();
      break;
    case 'temporal-sandbox-proxy':
      await startTemporalSandboxProxyFromEnv();
      break;
    default:
      throw new Error(
        `Unknown or unset AGENT_ROLE="${role ?? ''}". Expected one of: agent-gateway, control-worker, haechi-worker, hindsight-broker, temporal-sandbox-proxy.`,
      );
  }
}

main().catch((err) => {
  console.error('[agent-platform] fatal error:', err);
  process.exit(1);
});
