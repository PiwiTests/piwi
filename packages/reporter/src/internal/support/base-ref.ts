/**
 * A `--base` value as git is given it: a ref, never an option, which git would read a value starting with `-` as.
 * Throws on one.
 */
export function readBaseRef(value: string): string {
  if (value.startsWith('-')) throw new Error(`--base must name a git ref, and "${value}" starts with a dash`);
  return value;
}
