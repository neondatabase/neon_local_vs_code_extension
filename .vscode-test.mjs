import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  tests: [
    {
      files: 'out/test/**/*.test.js',
      workspaceFolder: 'test/fixtures/workspace',
      launchArgs: [
        '--disable-extensions',
        '--disable-workspace-trust',
        `--user-data-dir=${mkdtempSync(join(tmpdir(), 'neon-vscode-test-'))}`,
      ],
      mocha: { ui: 'tdd', timeout: 20_000 },
    },
  ],
  coverage: {
    include: ['**/dist/extension.js', '**/src/**'],
    exclude: ['**/src/webview/**', '**/node_modules/**'],
    reporter: ['text', 'html'],
  },
});
