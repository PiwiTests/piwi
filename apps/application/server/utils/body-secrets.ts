/**
 * The credentials a request's or a WebSocket message's body holds, hidden before a request list shows it: what
 * `hideSecretsInText` finds (a JSON field, a query's field, a credential's shape), and the shapes a body adds: a form's
 * fields on any line, a multipart part, a GraphQL query's string argument, a JSON field escaped inside a JSON string,
 * and a credential's value left open where the body was cut. Node-free, so the server and the demo hide them alike.
 */
import { HIDDEN_VALUE, hideSecretsInText, isSecretName } from '@piwitests/core/mask';

/** A line break of any convention, kept by `split` as its own part. */
const LINE_BREAK_RE = /(\r\n|\r|\n)/;

/** A line that reads as a form's fields: `name=value` pairs joined by `&`, nothing else. */
const FORM_FIELDS_RE = /^[^=&\s]{1,256}=[^&\s]*(?:&[^=&\s]{1,256}=[^&\s]*)*$/;

/** A multipart body's boundary, as its content type names it. */
const BOUNDARY_RE = /\bboundary=(?:"([^"\r\n]{1,200})"|([^;\s]{1,200}))/i;

/** A part's `Content-Disposition` header, whatever its spacing, and its parameters (`; name="…"`). */
const DISPOSITION_RE = /^\s*content-disposition\s*:([\s\S]*)$/i;
const PARAMETER_RE = /;\s*([^\s=;]{1,64})\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^;]*)/g;

/** The most header lines a part is read for. */
const MAX_PART_HEADERS = 64;

/**
 * The text of a string inside a JSON string, its quotes escaped (`\"…\"`): a quote of its own written `\\\"`, a
 * backslash `\\\\`.
 */
const ESCAPED_TEXT = String.raw`(?:\\\\\\"|\\\\|\\[^"\\]|[^"\\])*`;

/** A GraphQL argument's name, then a string: a block string (`"""…"""`), or a string, as written and escaped. */
const NAME = String.raw`\b([A-Za-z_]\w{0,255})`;
const GRAPHQL_BLOCK_RE = new RegExp(String.raw`${NAME}(\s*:\s*""")[\s\S]*?"""`, 'g');
const ESCAPED_GRAPHQL_BLOCK_RE = new RegExp(String.raw`${NAME}(\s*:\s*\\"\\"\\")[\s\S]*?\\"\\"\\"`, 'g');
const GRAPHQL_STRING_RE = new RegExp(String.raw`${NAME}(\s*:\s*")(?!"")(?:[^"\\\n]|\\.)*"`, 'g');
const ESCAPED_GRAPHQL_STRING_RE = new RegExp(String.raw`${NAME}(\s*:\s*\\")(?!\\"\\")${ESCAPED_TEXT}\\"`, 'g');

/** A JSON field inside a JSON string, its quotes escaped: `\"password\":\"…\"`. */
const ESCAPED_JSON_FIELD_RE = new RegExp(String.raw`\\"([\w-]{1,256})\\"(\s*:\s*)\\"${ESCAPED_TEXT}\\"`, 'g');

/** A field's name and the quote that opens its string value, on one line: JSON, escaped JSON, GraphQL. */
const OPEN_FIELD_RE = /(?:\\?")?([A-Za-z_][\w.[\]-]{0,255})(?:\\?")?\s*:\s*(\\"|")/g;

/** A GraphQL argument's name before a block string's opening quotes. */
const BLOCK_NAME_RE = /\b([A-Za-z_]\w{0,255})\s*:\s*$/;

function decodeSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * `text` with the credentials a body holds written as `HIDDEN_VALUE`: those `hideSecretsInText` finds, read as a form's
 * fields when `mimeType` is `application/x-www-form-urlencoded`, and the shapes this module adds. Pure.
 */
export function hideBodySecrets(text: string, mimeType?: string): string {
  let out = hideMultipartFields(text, mimeType);
  out = hideGraphqlArguments(out);
  out = hideEscapedJsonFields(out, isSecretName);
  out = hideFormLines(out);
  out = /x-www-form-urlencoded/i.test(mimeType ?? '') ? hideSecretsInText(`&${out}`).slice(1) : hideSecretsInText(out);
  return hideOpenValue(out);
}

/** Each line that reads as a form's fields, a field named like a credential hidden, whatever the body's content type. */
function hideFormLines(text: string): string {
  if (!text.includes('=')) return text;
  return text
    .split(LINE_BREAK_RE)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      const fields = part.trim();
      if (!FORM_FIELDS_RE.test(fields)) return part;
      const start = part.indexOf(fields);
      return `${part.slice(0, start)}${hideSecretsInText(`&${fields}`).slice(1)}${part.slice(start + fields.length)}`;
    })
    .join('');
}

/**
 * Each line of the value of a multipart part named like a credential, hidden. The parts are split on the boundary the
 * content type names, else on the body's first line; a part's name is read from its `Content-Disposition` parameters
 * (`name`, quoted or not, or `name*`), its headers folded and any line ending read.
 */
function hideMultipartFields(text: string, mimeType: string | undefined): string {
  const lines = text.split(LINE_BREAK_RE);
  const named = BOUNDARY_RE.exec(mimeType ?? '');
  const first = lines[0]!.trimEnd();
  const boundary = named ? (named[1] ?? named[2])! : first.length > 2 && first.startsWith('--') ? first.slice(2) : null;
  if (!boundary || !/content-disposition/i.test(text)) return text;
  const delimiter = `--${boundary}`;
  let state: 'outside' | 'headers' | 'value' = 'outside';
  let headers: string[] = [];
  let secret = false;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i]!;
    const bare = line.trimEnd();
    if (bare === delimiter || bare === `${delimiter}--`) {
      state = bare === delimiter ? 'headers' : 'outside';
      headers = [];
      continue;
    }
    if (state === 'headers') {
      if (!line.trim()) {
        secret = headers.some(dispositionNamesSecret);
        state = 'value';
      } else if (/^[ \t]/.test(line) && headers.length > 0) {
        headers[headers.length - 1] += ` ${line.trim()}`;
      } else if (headers.length < MAX_PART_HEADERS) {
        headers.push(line);
      }
    } else if (state === 'value' && secret && line) {
      lines[i] = HIDDEN_VALUE;
    }
  }
  return lines.join('');
}

/** Whether a part's header is its `Content-Disposition` and names the part like a credential. */
function dispositionNamesSecret(header: string): boolean {
  const disposition = DISPOSITION_RE.exec(header);
  if (!disposition) return false;
  for (const [, key, raw] of disposition[1]!.matchAll(PARAMETER_RE)) {
    const parameter = key!.toLowerCase();
    if (parameter !== 'name' && parameter !== 'name*') continue;
    let value = raw!.trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    // `name*=UTF-8''password`: a charset, a language, then the percent-encoded name.
    if (parameter === 'name*') value = decodeSafe(value.replace(/^[^']*'[^']*'/, ''));
    if (isSecretName(value)) return true;
  }
  return false;
}

/** Each string argument of a GraphQL query named like a credential, hidden: a block string, a string, escaped or not. */
function hideGraphqlArguments(text: string): string {
  const hide = (close: string) => (all: string, name: string, open: string) =>
    isSecretName(name) ? `${name}${open}${HIDDEN_VALUE}${close}` : all;
  return text
    .replace(GRAPHQL_BLOCK_RE, hide('"""'))
    .replace(ESCAPED_GRAPHQL_BLOCK_RE, hide('\\"\\"\\"'))
    .replace(GRAPHQL_STRING_RE, hide('"'))
    .replace(ESCAPED_GRAPHQL_STRING_RE, hide('\\"'));
}

/** Each JSON field escaped inside a JSON string (`{"payload":"{\"password\":\"…\"}"}`) that `isSecret` names, hidden. */
export function hideEscapedJsonFields(text: string, isSecret: (name: string) => boolean): string {
  return text.replace(ESCAPED_JSON_FIELD_RE, (field, name: string, colon: string) =>
    isSecret(name) ? `\\"${name}\\"${colon}\\"${HIDDEN_VALUE}\\"` : field,
  );
}

/**
 * The value of a field named like a credential whose string the text ends inside, hidden to the end: a JSON field, an
 * escaped one, a GraphQL argument (`"password":"correct…` where a body was cut), and a block string left open.
 */
function hideOpenValue(text: string): string {
  const lineStart = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
  const line = text.slice(lineStart);
  OPEN_FIELD_RE.lastIndex = 0;
  for (let field = OPEN_FIELD_RE.exec(line); field; field = OPEN_FIELD_RE.exec(line)) {
    const valueStart = field.index + field[0].length;
    if (!isSecretName(field[1]!) || closesString(line, valueStart, field[2]!)) continue;
    return `${text.slice(0, lineStart + valueStart)}${HIDDEN_VALUE}`;
  }
  for (const quotes of ['"""', '\\"\\"\\"']) {
    const opened = text.split(quotes).length - 1;
    if (opened % 2 === 0) continue;
    const at = text.lastIndexOf(quotes);
    const name = BLOCK_NAME_RE.exec(text.slice(Math.max(0, at - 300), at));
    if (name && isSecretName(name[1]!)) return `${text.slice(0, at + quotes.length)}${HIDDEN_VALUE}`;
  }
  return text;
}

/** Whether the string opened by `quote` before `from` closes on the line: a quote its own escape does not cover. */
function closesString(line: string, from: number, quote: string): boolean {
  for (let i = from; i < line.length; i++) {
    if (quote === '"') {
      if (line[i] === '\\') i++;
      else if (line[i] === '"') return true;
    } else if (line.startsWith('\\\\\\"', i)) {
      i += 3;
    } else if (line.startsWith('\\"', i)) {
      return true;
    } else if (line[i] === '\\') {
      i++;
    }
  }
  return false;
}
