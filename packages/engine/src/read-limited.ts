/**
 * Files ocpp-mimic reads whole into memory, with a size limit so a huge or
 * wrong file is refused with a clear message instead of exhausting memory.
 */
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';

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

/** A file's bytes, if it is at most `limit` bytes; sized and read through one handle. */
export async function readBytesLimited(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    check((await handle.stat()).size, limit);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** A text file, if it is at most `limit` bytes. */
export async function readTextLimited(path: string, limit: number): Promise<string> {
  return (await readBytesLimited(path, limit)).toString('utf8');
}

/** A text file, if it is at most `limit` bytes, read synchronously through one descriptor. */
export function readTextLimitedSync(path: string, limit: number): string {
  const fd = openSync(path, 'r');
  try {
    check(fstatSync(fd).size, limit);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
