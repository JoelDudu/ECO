import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  target: 'node20',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  splitting: false,
  bundle: true,
  minify: false,
  banner: {
    js: "import { createRequire as __ecoCreateRequire } from 'module'; const require = __ecoCreateRequire(import.meta.url);",
  },
  external: [
    // Native bindings e pacotes ESM — não fazer bundle
    'better-sqlite3',
    'sharp',
    '@prisma/client',
    '@whiskeysockets/baileys',
  ],
  esbuildOptions(options) {
    options.platform = 'node';
  },
});
