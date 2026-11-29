/**
 * Trims a repeated character from the ends of a string without a regular
 * expression: `/\/+$/` takes time quadratic in a long run of the character
 * that is not at the end, and these strings can come from a CSMS or a file.
 */

/** `text` without `char` at its end: `trimEnd('ws://x///', '/')` is `ws://x`. */
export function trimEnd(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end -= 1;
  return text.slice(0, end);
}

/** `text` without `char` at either end. */
export function trimBoth(text: string, char: string): string {
  let start = 0;
  while (start < text.length && text[start] === char) start += 1;
  return trimEnd(text.slice(start), char);
}
