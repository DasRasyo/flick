// Post-build step: puts the build's network config at dist/config.json.
// FLICK_CONFIG=public/config.onyx.json npm run build → dist/config.json is that
// file (validated), and the per-network / example files are not shipped.
// Without FLICK_CONFIG, public/config.json (already copied by Vite) is kept.
import { copyFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { configName, configPath, readConfig, root } from './csp.mjs';

const dist = join(root, 'dist');
if (!existsSync(dist)) {
  console.error('use-config: dist/ not found; run vite build first');
  process.exit(1);
}
let cfg;
try {
  cfg = readConfig(); // refuses placeholders and missing fields
} catch (e) {
  console.error(`use-config: ${e.message}`);
  process.exit(1);
}
copyFileSync(configPath(), join(dist, 'config.json'));
// Vite copies everything in public/: drop the other network files (config.onyx.json, *.example.json, …).
for (const f of readdirSync(dist)) {
  if (/^config\..+\.json$/.test(f)) rmSync(join(dist, f));
}
console.log(`dist/config.json ← ${configName()} (${cfg.network}, ${cfg.chainId})`);
