/**
 * A file handed from one page to a project's import page, which a `File` cannot reach through the address: the trace
 * view of a local file hands its trace to **Import into a project**. Held in memory only, taken once.
 */
let handed: { file: File; projectId: string } | null = null;

/** Hands a file to the import page of the project `projectId`, which the app opens next. */
export function handOverImport(file: File, projectId: number | string): void {
  handed = { file, projectId: String(projectId) };
}

/**
 * The file handed to the import page of the project `projectId`, once: null when none was. A file handed to another
 * project's page is let go, so it never lands in a project it was not meant for.
 */
export function takeHandedImport(projectId: number | string): File | null {
  const taken = handed;
  handed = null;
  return taken?.projectId === String(projectId) ? taken.file : null;
}
