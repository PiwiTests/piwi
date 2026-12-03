/**
 * The pure part of *incidental catch* (`server/utils/incidental-catch.ts`): which files a fixing change names as the
 * cause, and whether a catching test's identity is about one of them. No imports, so the demo seed generator reads the
 * same rule under plain Node.
 */

/** A fixing change touching more files than this names no single cause. */
const MAX_CAUSE_FILES = 3;

/** File names too common to say what a file is about. */
const GENERIC_WORDS = new Set([
  'index',
  'main',
  'util',
  'utils',
  'helper',
  'helpers',
  'common',
  'shared',
  'types',
  'service',
  'services',
  'component',
  'components',
  'source',
  'app',
  'lib',
]);

/** True when two repo paths name one file: equal, or one a path suffix of the other (a monorepo prefix). */
export function samePath(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** True when a path belongs to a test suite: a spec or test file, or a file under a tests folder. */
export function isTestFilePath(path: string): boolean {
  return (
    /\.(spec|test|e2e)\.[cm]?[jt]sx?$/i.test(path) ||
    /(^|\/)(tests?|e2e|__tests__|specs?)\//i.test(path) ||
    /(^|\/)[^/]+\.Tests?\//.test(path)
  );
}

/** The lower-case words of a text, camelCase and PascalCase split. */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The words a file's name is about: its base name's, else its folder's when the name is generic. */
export function causeWords(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  const base = (parts.at(-1) ?? '').replace(/\.[^.]+$/, '').replace(/\.(post|get|put|patch|delete)$/i, '');
  const own = words(base).filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w));
  if (own.length > 0) return own;
  return words(parts.at(-2) ?? '').filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w));
}

/** True when a test's identity text names one of the words: the same word, or one sharing its first five letters. */
export function identityNames(identity: string, causeTerms: readonly string[]): boolean {
  const tokens = words(identity);
  return causeTerms.some((w) =>
    tokens.some((t) => t === w || (w.length >= 5 && t.length >= 5 && t.slice(0, 5) === w.slice(0, 5))),
  );
}

/**
 * The cause files of a fixing change: the diagnosed patch's files it touched, else every file it touched. None when
 * it touched no file, touched a test file, or touched too many files to name one cause.
 */
export function incidentalCatchCauses(changedFiles: readonly string[], diagnosedFiles: readonly string[]): string[] {
  if (changedFiles.length === 0 || changedFiles.some(isTestFilePath)) return [];
  const diagnosed = changedFiles.filter((file) => diagnosedFiles.some((d) => samePath(file, d)));
  const causes = diagnosed.length > 0 ? diagnosed : [...changedFiles];
  return causes.length > MAX_CAUSE_FILES ? [] : causes;
}

/** A test's identity text: its title, suite, tags, feature and file. */
export function testIdentity(test: {
  title: string;
  suitePath: string;
  tags: unknown;
  feature: string | null;
  filePath: string;
}): string {
  return [
    test.title,
    test.suitePath.replace(/\x1f/g, ' '),
    ...(Array.isArray(test.tags) ? (test.tags as string[]) : []),
    test.feature ?? '',
    test.filePath,
  ].join(' ');
}

/** True when one of the identities names one of the cause files. */
export function causeNamedByTests(causes: readonly string[], identities: readonly string[]): boolean {
  return causes.some((file) => {
    const terms = causeWords(file);
    return terms.length > 0 && identities.some((identity) => identityNames(identity, terms));
  });
}
