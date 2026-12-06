import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode } from '@temporalio/worker';

async function main(): Promise<void> {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const workflowsPath = path.join(pkgRoot, 'src', 'workflows', 'index.ts');
  const outPath = path.join(pkgRoot, 'dist', 'workflow-bundle.js');

  const bundle = await bundleWorkflowCode({ workflowsPath });
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, bundle.code, 'utf8');
  console.log(`Built Temporal workflow bundle -> ${outPath} (${bundle.code.length} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
