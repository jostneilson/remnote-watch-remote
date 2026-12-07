// Reproduces the layout RemNote expects from its webpack template, using esbuild.
import * as esbuild from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const dist = join(here, 'dist', 'plugin');
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await cp(join(here, 'public'), dist, { recursive: true });
await writeFile(join(dist, 'index.html'), `<body></body>
<script type="text/javascript">
const name = new URLSearchParams(window.location.search).get("widgetName");
if (!name) document.body.textContent = "Widget ID not specified.";
const s = document.createElement("script");
s.type = "module";
s.src = name + "-sandbox.js";
document.body.appendChild(s);
</script>
`);

const options = {
  entryPoints: [join(here, 'src/index.tsx')],
  bundle: true, format: 'esm', target: 'es2020', minify: !process.argv.includes('--serve'),
  define: { 'process.env.NODE_ENV': '"production"' },
};
await esbuild.build({ ...options, outfile: join(dist, 'index-sandbox.js') });
await esbuild.build({ ...options, outfile: join(dist, 'index.js'), banner: { js: 'const IMPORT_META=import.meta;' } });
await cp(join(here, 'README.md'), join(dist, 'README.md'));
console.log('built', dist);

// The upload RemNote expects: the built files at the top level of a zip.
if (!process.argv.includes('--serve')) {
  const { execSync } = await import('node:child_process');
  await rm(join(here, 'PluginZip.zip'), { force: true });
  execSync(`zip -qr ${JSON.stringify(join(here, 'PluginZip.zip'))} .`, { cwd: dist });
  console.log('zip', join(here, 'PluginZip.zip'));
}

if (process.argv.includes('--serve')) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
  createServer(async (req, res) => {
    const path = normalize(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    res.setHeader('Access-Control-Allow-Origin', '*');
    try {
      const body = await readFile(join(dist, path));
      res.setHeader('Content-Type', types[extname(path)] ?? 'application/octet-stream');
      res.end(body);
    } catch { res.statusCode = 404; res.end(); }
  }).listen(8091, '127.0.0.1', () => console.log('RemNote: Develop from localhost -> http://localhost:8091'));
}
