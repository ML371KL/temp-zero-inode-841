// Страница локально: node scripts/serve.mjs [порт] → http://localhost:8642
// Не python -m http.server: у него очередь на пять соединений, и часть модулей
// страницы, запрошенных разом, не загружается.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const TYPE = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
const port = Number(process.argv[2]) || 8642;
http
  .createServer(async (req, res) => {
    const file = join(WEB, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    try {
      if (!file.startsWith(WEB)) throw new Error('вне папки');
      const body = await readFile(file.endsWith('/') ? join(file, 'index.html') : file);
      res.writeHead(200, { 'content-type': TYPE[extname(file)] ?? TYPE['.html'], 'cache-control': 'no-cache' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  })
  .listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}`));
