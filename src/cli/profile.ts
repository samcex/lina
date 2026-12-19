// Loaded before the CLI, daemon and their shared, immutable agent roster.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { linaHome } from '../server/paths.js';

if (!process.env.LINA_AGENT_PROFILE) {
  try {
    process.env.LINA_AGENT_PROFILE = readFileSync(join(linaHome(), 'agent-profile'), 'utf8').trim();
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
}
if (process.env.LINA_AGENT_PROFILE && !['classic', 'antigravity'].includes(process.env.LINA_AGENT_PROFILE)) {
  throw new Error('Unknown LINA agent profile. Choose classic or antigravity.');
}
