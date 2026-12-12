import { defineConfig } from 'vite';
import { builtinModules } from 'node:module';

export default defineConfig(({ mode }) => {
  const production = mode === 'production';
  return {
    publicDir: false,
    base: './',
    builder: {},
    environments: {
      extension: {
        consumer: 'server',
        resolve: { noExternal: true },
        build: {
          ssr: true,
          outDir: 'dist',
          emptyOutDir: false,
          target: 'node22',
          minify: production,
          sourcemap: !production,
          rolldownOptions: {
            input: 'src/extension.ts',
            external: ['vscode', ...builtinModules.flatMap((name) => [name, `node:${name}`])],
            output: { format: 'cjs', entryFileNames: 'extension.js', codeSplitting: false },
          },
        },
      },
      client: {
        build: {
          outDir: 'dist/webview',
          target: 'chrome120',
          minify: production,
          sourcemap: !production,
          rolldownOptions: {
            input: 'src/webview/main.ts',
            output: { entryFileNames: 'main.js', assetFileNames: '[name][extname]' },
          },
        },
      },
    },
  };
});
