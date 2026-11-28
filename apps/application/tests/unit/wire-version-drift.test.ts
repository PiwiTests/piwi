import { describe, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WIRE_HEADER, WIRE_VERSION } from '@piwitests/core/wire-version';

/**
 * One wire version for every tool: the tools written in TypeScript import it from `@piwitests/core/wire-version`, and
 * the two that cannot, the JetBrains plugin (Kotlin) and the desktop shell (Rust), keep a copy this test holds to it.
 */

const repo = path.resolve(__dirname, '../../../..');
const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');

describe('the wire version outside TypeScript', () => {
  test('the JetBrains plugin names the same version and header', () => {
    const glue = read('apps/jetbrains/src/main/kotlin/dev/piwitests/jetbrains/Glue.kt');
    expect(/const val WIRE_VERSION = (\d+)/.exec(glue)?.[1]).toBe(String(WIRE_VERSION));
    expect(/const val WIRE_HEADER = "([^"]+)"/.exec(glue)?.[1]).toBe(WIRE_HEADER);
    expect(read('apps/jetbrains/src/main/kotlin/dev/piwitests/jetbrains/PiwiConnect.kt')).toContain(
      'request.header(Glue.WIRE_HEADER, Glue.WIRE_VERSION.toString())',
    );
  });

  test('the desktop shell names the same version and header on its requests to a team instance', () => {
    const shell = read('apps/desktop/src-tauri/src/environments.rs');
    expect(/const WIRE_VERSION: u32 = (\d+);/.exec(shell)?.[1]).toBe(String(WIRE_VERSION));
    expect(shell).toContain(`.header("${WIRE_HEADER}", WIRE_VERSION.to_string())`);
  });
});
