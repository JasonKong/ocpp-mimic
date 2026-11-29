/**
 * Serves the built Web UI (apps/web/dist) from the engine, so a single
 * process hosts both the API and the UI.
 */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { badRequest, decodeSegment, requestUrl } from './http-guard.js';

/**
 * The Web UI loads nothing from elsewhere, so it can say so: only its own
 * scripts, styles (Vue sets style attributes), images and connections, and no
 * page may frame it.
 */
export const WEB_UI_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
} as const;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/**
 * Answers GET requests for files under `root`; unknown paths get index.html
 * so client-side routes work. Answers false when it did not handle the request.
 */
export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const base = resolve(root);
  const url = requestUrl(req);
  const pathname = url === undefined ? undefined : decodeSegment(url.pathname);
  if (pathname === undefined) {
    badRequest(res);
    return true;
  }
  const candidate = resolve(join(base, normalize(pathname)));
  if (candidate !== base && !candidate.startsWith(base + sep)) return false;

  for (const path of [candidate, join(base, 'index.html')]) {
    const found = await readServable(path);
    if (found === undefined) continue;
    res.writeHead(200, {
      'content-type': TYPES[extname(found.file)] ?? 'application/octet-stream',
      'cache-control': found.file.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
      ...WEB_UI_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : found.body);
    return true;
  }
  return false;
}

/** A file, or a directory's index.html: read straight away, not checked first and read later. */
async function readServable(path: string): Promise<{ file: string; body: Buffer } | undefined> {
  try {
    return { file: path, body: await readFile(path) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EISDIR') return undefined;
  }
  const index = join(path, 'index.html');
  try {
    return { file: index, body: await readFile(index) };
  } catch {
    return undefined;
  }
}
