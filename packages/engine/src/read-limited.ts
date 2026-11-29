/**
 * Files ocpp-mimic reads whole into memory, with a size limit so a huge or
 * wrong file is refused with a clear message instead of exhausting memory.
 */
import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';

/** Scenarios, personas, load plans, tariffs, import mappings, PEM files. */
export const CONFIG_FILE_LIMIT = 8 * 1024 * 1024;
/** Logs to import, replay or calibrate from. */
export const LOG_FILE_LIMIT = 256 * 1024 * 1024;

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 1024 * 1024 ? 2 : 0)} MiB`;

/** Callers name the file in their own messages, so this one does not. */
function check(size: number, limit: number): void {
  if (size > limit) {
    throw new Error(`too large: ${mib(size)}, at most ${mib(limit)} for this kind of file`);
  }
}

/** A text file, if it is at most `limit` bytes. */
export async function readTextLimited(path: string, limit: number): Promise<string> {
  check((await stat(path)).size, limit);
  return readFile(path, 'utf8');
}

/** A file's bytes, if it is at most `limit` bytes. */
export async function readBytesLimited(path: string, limit: number): Promise<Buffer> {
  check((await stat(path)).size, limit);
  return readFile(path);
}

/** A text file, if it is at most `limit` bytes, read synchronously. */
export function readTextLimitedSync(path: string, limit: number): string {
  check(statSync(path).size, limit);
  return readFileSync(path, 'utf8');
}
