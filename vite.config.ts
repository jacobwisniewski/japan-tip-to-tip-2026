import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

function syncMapLibreWorker() {
  const candidates = [
    resolve('node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs'),
    resolve('node_modules/maplibre-gl/dist/maplibre-gl-worker.js'),
  ];
  const source = candidates.find((candidate) => existsSync(candidate));
  if (!source) return;
  const destination = resolve('public/maplibre-gl-worker.js');
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

function copyMapLibreWorker(): Plugin {
  return {
    name: 'copy-maplibre-worker',
    buildStart() {
      syncMapLibreWorker();
    },
    configureServer() {
      syncMapLibreWorker();
    },
  };
}

export default defineConfig({
  plugins: [copyMapLibreWorker()],
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
