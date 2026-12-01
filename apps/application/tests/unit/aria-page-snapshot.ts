/**
 * A page as Playwright's `mode: 'ai'` snapshot of `:root` shows it: one `document` holding the app's root, a long side
 * navigation, a table in `main`, then the menu and dialog a UI library renders at the end of `<body>`.
 */
export function pageSnapshot(navItems = 120, rows = 30): string {
  const lines = [
    '- document [ref=e1]:',
    '  - generic [ref=e2]:',
    '    - generic [ref=e3]:',
    '      - banner [ref=e4]:',
    '        - link "Home" [ref=e5] [cursor=pointer]:',
    '          - /url: /',
    '        - button "Search" [ref=e6]',
    '      - generic [ref=e7]:',
    '        - navigation "Main" [ref=e8]:',
    '          - list [ref=e9]:',
  ];
  for (let i = 0; i < navItems; i++) {
    lines.push(`            - listitem [ref=n${i}]:`);
    lines.push(`              - link "Component page ${i}" [ref=l${i}] [cursor=pointer]:`);
    lines.push(`                - /url: /p${i}`);
  }
  lines.push(
    '        - main [ref=m1]:',
    '          - heading "Orders" [level=1] [ref=m2]',
    '          - table [ref=m3]:',
  );
  for (let i = 0; i < rows; i++) {
    lines.push(`            - row [ref=r${i}]:`);
    lines.push(`              - cell "Row ${i}" [ref=c${i}]`);
    lines.push(`              - cell "Value ${i}" [ref=v${i}]`);
  }
  lines.push(
    '    - menu "Dashboard" [ref=e350]:',
    '      - menuitem "Profile" [ref=e351]',
    '      - menuitem "My account" [ref=e352]',
    '      - menuitem "Logout" [ref=e353]',
  );
  return lines.join('\n');
}

/** The error of an assertion on a menu item the open menu does not hold. */
export const MENU_ERROR = [
  'Error: expect(locator).toBeVisible() failed',
  '',
  "Locator: getByRole('menuitem', { name: 'Settings' })",
  'Expected: visible',
  'Timeout: 3000ms',
  'Error: element(s) not found',
].join('\n');
