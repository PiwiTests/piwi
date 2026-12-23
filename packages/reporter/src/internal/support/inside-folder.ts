import * as fs from 'node:fs';
import * as path from 'node:path';

/** `target` with every link of its longest existing part followed, the rest as written. */
function realPath(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  try {
    return path.join(fs.realpathSync(existing), ...rest);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Whether `file`, links followed, is inside `folder` (and is not the folder itself). A file need not exist yet: the
 * links of its longest existing part are followed.
 */
export function isInsideFolder(folder: string, file: string): boolean {
  const rel = path.relative(realPath(folder), realPath(file));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** `folder`, once it is one; throws naming the `option` it was given with when it is not. */
export function existingFolder(folder: string, option: string): string {
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${option} names ${folder}, which is not a folder`);
  }
  return folder;
}
