/**
 * A file handed from one page to a project's import page, which a `File` cannot reach through the address: the trace
 * view of a local file hands its trace to **Import into a project**. Held in memory only, taken once.
 */
let handed: File | null = null;

/** Hands a file to the import page the app opens next. */
export function handOverImport(file: File): void {
  handed = file;
}

/** The file handed to the import page, once: null when none was. */
export function takeHandedImport(): File | null {
  const file = handed;
  handed = null;
  return file;
}
