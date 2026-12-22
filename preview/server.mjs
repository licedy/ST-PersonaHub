import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const htmlPath = path.join(__dirname, 'index.html');
const manifestPath = path.join(rootDir, 'manifest.json');
const PORT = Number(process.env.PORT) || 3000;

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];

  if (url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url === '/manifest.json' && fs.existsSync(manifestPath)) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(fs.readFileSync(manifestPath, 'utf8'));
    return;
  }

  try {
    const html = fs.readFileSync(htmlPath, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(html);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Preview page error: ' + (err instanceof Error ? err.message : String(err)));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[st-persona-hub] Static preview page running at http://0.0.0.0:${PORT}`);
});
