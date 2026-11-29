/**
 * Requests are untrusted input. A request target that `new URL` cannot parse,
 * or a path segment that is not valid percent-encoding, must get an answer and
 * never end the process. These helpers parse and decode safely, and wrap
 * request and upgrade handlers so that nothing a client sends escapes them.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

/** The request's URL, or undefined when its target cannot be parsed. */
export function requestUrl(req: IncomingMessage): URL | undefined {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return undefined;
  }
}

/** A percent-decoded path segment, or undefined when its encoding is invalid. */
export function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

const json = { 'content-type': 'application/json; charset=utf-8' };

/** Answers 400 for a request whose path cannot be parsed or decoded. */
export function badRequest(res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(400, json).end(JSON.stringify({ error: 'bad request: the path cannot be parsed' }));
}

/** Refuses a WebSocket upgrade with an HTTP status line, then closes the socket. */
export function refuseUpgrade(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`);
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A request handler that cannot throw out: a throw or a rejection is reported
 * to `onError` and answers 500 (or ends a response already started).
 */
export function guardRequest(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  onError: (message: string) => void,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const fail = (error: unknown) => {
      onError(`${req.method ?? 'GET'} request failed: ${describe(error)}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(500, json).end(JSON.stringify({ error: 'internal error' }));
    };
    try {
      const result = handler(req, res);
      if (result instanceof Promise) result.catch(fail);
    } catch (error) {
      fail(error);
    }
  };
}

/** An upgrade handler that cannot throw out: a throw is reported and the socket destroyed. */
export function guardUpgrade(
  handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
  onError: (message: string) => void,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, socket, head) => {
    try {
      handler(req, socket, head);
    } catch (error) {
      onError(`WebSocket upgrade failed: ${describe(error)}`);
      socket.destroy();
    }
  };
}
