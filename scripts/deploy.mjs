// Builds the plugin, copies it where the relay serves it, and deploys both.
import { execSync } from 'node:child_process';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
const run = (command, cwd = '.') => execSync(command, { stdio: 'inherit', cwd });
run('npm test');
run('npm run plugin:build');
await rm('relay/public', { recursive: true, force: true });
await mkdir('relay/public', { recursive: true });
await cp('plugin/dist', 'relay/public/plugin', { recursive: true });
await writeFile('relay/public/_headers', '/plugin/*\n  Access-Control-Allow-Origin: *\n  Cache-Control: no-cache\n');
run('npx wrangler deploy', 'relay');
