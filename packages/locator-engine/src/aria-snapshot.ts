/**
 * An element's accessibility tree as Playwright's `locator.ariaSnapshot()` writes it (its default mode): one YAML line
 * per node with a role (`- button "Pay now" [disabled]`, `- textbox "Email" [required]`), text as `- text: …`, a
 * link's address as `- /url: …` and a text box's placeholder as `- /placeholder: …`, nested under the node that holds
 * them. Elements with no role, or `none` / `presentation`, give their children to their parent; nodes hidden from
 * assistive technology are left out.
 * The roles, names and states come from `DomModel`, which follows Playwright's own rules; the tree, its text and its
 * quoting follow Playwright's `generateAriaTree` and `renderAriaSnapshotAsYaml`.
 */
import {
  ARIA_CHECKED_ROLES,
  ARIA_DISABLED_ROLES,
  ARIA_EXPANDED_ROLES,
  ARIA_LEVEL_ROLES,
  ARIA_PRESSED_ROLES,
  ARIA_SELECTED_ROLES,
  isElementNode,
  isTextNodeNotRendered,
  normalizeWhiteSpace,
  tagNameOf,
  type DomModel,
} from './engine-aria.js';

interface AriaNode {
  role: string;
  name: string;
  children: Array<AriaNode | string>;
  url?: string;
  placeholder?: string;
  checked?: boolean | 'mixed';
  disabled?: boolean;
  expanded?: boolean;
  invalid?: boolean | 'grammar' | 'spelling';
  level?: number;
  pressed?: boolean | 'mixed';
  required?: boolean;
  selected?: boolean;
  ariaHidden?: boolean;
}

const TEXT_NODE = 3;
/** Past this length a name stays out of the key, as Playwright keeps a YAML key under 1,024 characters. */
const MAX_NAME_IN_KEY = 900;

/** The roles whose `aria-invalid` state a snapshot writes, as Playwright lists them. */
const ARIA_INVALID_ROLES = [
  'application',
  'checkbox',
  'columnheader',
  'combobox',
  'gridcell',
  'listbox',
  'radiogroup',
  'rowheader',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'textbox',
  'tree',
];

/** The roles whose required state a snapshot writes, as Playwright lists them. */
const ARIA_REQUIRED_ROLES = [
  'checkbox',
  'combobox',
  'gridcell',
  'listbox',
  'radiogroup',
  'spinbutton',
  'textbox',
  'tree',
  'columnheader',
  'rowheader',
  'searchbox',
  'switch',
  'treegrid',
];

/** Whether a control is required: a native `required` on an input, text area or select, else `aria-required`. */
function ariaRequired(element: Element): boolean {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tagNameOf(element)) && element.hasAttribute('required')) return true;
  return element.getAttribute('aria-required')?.toLowerCase() === 'true';
}

function ariaInvalid(element: Element): boolean | 'grammar' | 'spelling' {
  const value = element.getAttribute('aria-invalid')?.toLowerCase();
  if (!value || value.trim() === '' || value === 'false') return false;
  return value === 'grammar' || value === 'spelling' ? value : true;
}

/** Whether an element lays out inline, as Playwright's box of a snapshot node reads it. */
function isInline(model: DomModel, element: Element): boolean {
  const style = model.style(element);
  if (!style) return false;
  if (style.display !== 'contents') return style.display === 'inline';
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (isElementNode(child) && model.isVisible(child)) return false;
    if (child.nodeType === TEXT_NODE && (child.nodeValue ?? '').trim()) return true;
  }
  return false;
}

function toAriaNode(model: DomModel, element: Element): AriaNode | null {
  if (element.nodeName === 'IFRAME' || element.nodeName === 'FRAME') return { role: 'iframe', name: '', children: [] };
  const role = model.role(element);
  if (!role || role === 'presentation' || role === 'none') return null;
  const only = element.childNodes.length === 1 ? element.childNodes[0] : null;
  if (role === 'generic' && only?.nodeType === TEXT_NODE && isInline(model, element)) return null;
  const node: AriaNode = { role, name: normalizeWhiteSpace(model.accessibleName(element, false)), children: [] };
  if (ARIA_CHECKED_ROLES.includes(role)) node.checked = model.checked(element);
  if (ARIA_DISABLED_ROLES.has(role)) node.disabled = model.disabled(element);
  if (ARIA_EXPANDED_ROLES.includes(role)) node.expanded = model.expanded(element);
  if (ARIA_INVALID_ROLES.includes(role)) node.invalid = ariaInvalid(element);
  if (ARIA_LEVEL_ROLES.includes(role)) node.level = model.level(element);
  if (ARIA_PRESSED_ROLES.includes(role)) node.pressed = model.pressed(element);
  if (ARIA_REQUIRED_ROLES.includes(role)) node.required = ariaRequired(element);
  if (ARIA_SELECTED_ROLES.includes(role)) node.selected = model.selected(element);
  if (element.getAttribute('aria-hidden')?.toLowerCase() === 'true') node.ariaHidden = true;
  if (element.nodeName === 'INPUT' || element.nodeName === 'TEXTAREA') {
    const type = (element as HTMLInputElement).type;
    if (type !== 'checkbox' && type !== 'radio' && type !== 'file') {
      node.children = [String((element as HTMLInputElement).value ?? '')];
    }
  }
  return node;
}

/** A `data:` address cut after its comma, as Playwright shows it. */
function truncateDataUrl(url: string): string {
  if (!url.startsWith('data:')) return url;
  const comma = url.indexOf(',');
  return comma === -1 ? url : `${url.slice(0, comma + 1)}…`;
}

function buildTree(model: DomModel, root: Element): AriaNode {
  const visited = new Set<Node>();
  const fragment: AriaNode = { role: 'fragment', name: '', children: [] };

  const visit = (parent: AriaNode, node: Node): void => {
    if (visited.has(node)) return;
    visited.add(node);
    if (node.nodeType === TEXT_NODE) {
      if (node.nodeValue && !isTextNodeNotRendered(node as Text) && parent.role !== 'textbox')
        parent.children.push(node.nodeValue);
      return;
    }
    if (!isElementNode(node) || model.isHiddenForAria(node)) return;
    const own = toAriaNode(model, node);
    if (own) parent.children.push(own);
    processElement(own ?? parent, node);
  };

  const processElement = (node: AriaNode, element: Element): void => {
    const display = model.style(element)?.display || 'inline';
    const block = display !== 'inline' || element.nodeName === 'BR' ? ' ' : '';
    if (block) node.children.push(block);
    node.children.push(model.cssContent(element, '::before') || '');
    const assigned = element.nodeName === 'SLOT' ? (element as HTMLSlotElement).assignedNodes() : [];
    if (assigned.length) {
      for (const child of assigned) visit(node, child);
    } else {
      for (let child = element.firstChild; child; child = child.nextSibling) {
        if (!(child as Element | Text).assignedSlot) visit(node, child);
      }
      if (element.shadowRoot) {
        for (let child = element.shadowRoot.firstChild; child; child = child.nextSibling) visit(node, child);
      }
    }
    for (const id of (element.getAttribute('aria-owns') ?? '').split(/\s+/)) {
      const owned = id ? element.ownerDocument.getElementById(id) : null;
      if (owned) visit(node, owned);
    }
    node.children.push(model.cssContent(element, '::after') || '');
    if (block) node.children.push(block);
    if (node.children.length === 1 && node.name === node.children[0]) node.children = [];
    if (node.role === 'link' && element.hasAttribute('href')) node.url = truncateDataUrl(element.getAttribute('href')!);
    const placeholder = element.getAttribute('placeholder');
    if (node.role === 'textbox' && placeholder !== null && placeholder !== node.name) node.placeholder = placeholder;
  };

  visit(fragment, root);
  return fragment;
}

/** Each node's runs of text joined and collapsed into one string between two child nodes. */
function joinText(node: AriaNode): void {
  const children: Array<AriaNode | string> = [];
  let buffer: string[] = [];
  const flush = () => {
    const text = normalizeWhiteSpace(buffer.join(''));
    if (text) children.push(text);
    buffer = [];
  };
  for (const child of node.children) {
    if (typeof child === 'string') {
      buffer.push(child);
    } else {
      joinText(child);
      // An empty generic node with no name says nothing: Playwright leaves it out, and joins the text around it.
      if (child.role === 'generic' && !child.name && !child.children.length) continue;
      flush();
      children.push(child);
    }
  }
  flush();
  node.children = children.length === 1 && children[0] === node.name ? [] : children;
}

/** Whether YAML needs a string quoted to read it back as the same string, as Playwright decides. */
function needsQuotes(text: string): boolean {
  if (text.length === 0) return true;
  if (/^\s|\s$/.test(text)) return true;
  // oxlint-disable-next-line no-control-regex -- YAML quotes control characters.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) return true;
  if (text.startsWith('-')) return true;
  if (/[\n:](\s|$)/.test(text)) return true;
  if (/\s#/.test(text)) return true;
  if (/[\n\r]/.test(text)) return true;
  if (/^[&*\],?!>|@"'#%]/.test(text)) return true;
  if (/[{}`]/.test(text)) return true;
  if (text.startsWith('[')) return true;
  const words = ['y', 'n', 'yes', 'no', 'true', 'false', 'on', 'off', 'null', '~'];
  if (!Number.isNaN(Number(text)) || words.includes(text.toLowerCase())) return true;
  return /^[-+]?\.(inf|nan)$/i.test(text);
}

const ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '"': '\\"',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

function yamlValue(text: string): string {
  if (!needsQuotes(text)) return text;
  // oxlint-disable-next-line no-control-regex -- YAML escapes control characters.
  const escaped = text.replace(/[\\"\x00-\x1f\x7f-\x9f]/g, (c) => {
    return ESCAPES[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
  return `"${escaped}"`;
}

const yamlKey = (text: string): string => (needsQuotes(text) ? `'${text.replace(/'/g, "''")}'` : text);

function nodeKey(node: AriaNode): string {
  let key = node.role;
  if (node.name && node.name.length <= MAX_NAME_IN_KEY) key += ` ${JSON.stringify(node.name)}`;
  if (node.checked === 'mixed') key += ' [checked=mixed]';
  if (node.checked === true) key += ' [checked]';
  if (node.disabled) key += ' [disabled]';
  if (node.expanded) key += ' [expanded]';
  if (node.invalid === 'grammar' || node.invalid === 'spelling') key += ` [invalid=${node.invalid}]`;
  if (node.invalid === true) key += ' [invalid]';
  if (node.level) key += ` [level=${node.level}]`;
  if (node.pressed === 'mixed') key += ' [pressed=mixed]';
  if (node.pressed === true) key += ' [pressed]';
  if (node.required) key += ' [required]';
  if (node.selected === true) key += ' [selected]';
  if (node.ariaHidden) key += ' [aria-hidden]';
  return key;
}

function render(node: AriaNode | string, indent: string, lines: string[]): void {
  if (typeof node === 'string') {
    lines.push(`${indent}- text: ${yamlValue(node)}`);
    return;
  }
  const key = `${indent}- ${yamlKey(nodeKey(node))}`;
  const props: Array<[string, string]> = [];
  if (node.url !== undefined) props.push(['url', node.url]);
  if (node.placeholder !== undefined) props.push(['placeholder', node.placeholder]);
  const text = node.children.length === 1 && typeof node.children[0] === 'string' ? node.children[0] : undefined;
  if (text === undefined && !props.length && !node.children.length) {
    lines.push(key);
  } else if (text !== undefined && !props.length) {
    lines.push(`${key}: ${yamlValue(text)}`);
  } else {
    lines.push(`${key}:`);
    for (const [name, value] of props) lines.push(`${indent}  - /${name}: ${yamlValue(value)}`);
    for (const child of node.children) render(child, `${indent}  `, lines);
  }
}

/**
 * The accessibility tree of `root` and what it holds, as Playwright's `ariaSnapshot()` writes it: empty when nothing
 * of it is exposed to assistive technology.
 */
export function ariaSnapshotOf(model: DomModel, root: Element): string {
  const fragment = buildTree(model, root);
  joinText(fragment);
  const lines: string[] = [];
  for (const child of fragment.children) render(child, '', lines);
  return lines.join('\n');
}
