/**
 * Staff dashboard build and development server (spec §4.1). In development the API is reached
 * through the `/v1` proxy, so the browser talks to one origin and the API needs no CORS setup.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { connectPolicy } from './scripts/connect-policy.mjs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};
const apiOrigin = process.env.SPORTSPARK_API_ORIGIN ?? 'http://localhost:3000';
const proxy = { '/v1': { target: apiOrigin, changeOrigin: false } };
// The development port; `pnpm demo` moves it with DEMO_PORT_OFFSET so two checkouts can run at once.
const devPort = Number(process.env.SPORTSPARK_STAFF_PORT ?? 5173);

/**
 * Source maps turn a stack trace from a browser back into source lines, so a release keeps them;
 * they also hold the whole source, so they are never served. They are moved out of the folder a
 * web server publishes (`dist`, or `--outDir`), into `dist-maps` beside it, and the bundles do not name them (`hidden`).
 */
function keepSourceMapsPrivate(): Plugin {
  let outDir = 'dist';
  return {
    name: 'keep-source-maps-private',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const mapsDir = `${outDir}-maps`;
      rmSync(mapsDir, { recursive: true, force: true });
      const entries = readdirSync(outDir, { recursive: true, encoding: 'utf8' });
      for (const file of entries.filter((f) => f.endsWith('.map'))) {
        const target = path.join(mapsDir, file);
        mkdirSync(path.dirname(target), { recursive: true });
        renameSync(path.join(outDir, file), target);
      }
    },
  };
}

/** Names in the page the only places it may send data to (scripts/connect-policy.mjs, §4.14). */
function namePlacesToConnect(): Plugin {
  let policy: string | null = null;
  return {
    name: 'name-places-to-connect',
    apply: 'build',
    configResolved(config) {
      policy = connectPolicy(config.env as Record<string, string | undefined>);
    },
    transformIndexHtml: () =>
      policy
        ? [
            {
              tag: 'meta',
              attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
              injectTo: 'head-prepend',
            },
          ]
        : [],
  };
}

/**
 * Names in the page the files of the staff site, which the page loads by itself (`src/main.tsx` picks
 * between it and the sign-in page of the app). Without the list the stored page (`public/sw.js`,
 * §4.15) would not know them, and a refresh without a connection would open an empty page.
 */
function nameFilesOfTheSite(): Plugin {
  return {
    name: 'name-files-of-the-site',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(_html, { bundle = {} }) {
        const site = Object.values(bundle).find(
          (file) => file.type === 'chunk' && file.facadeModuleId?.endsWith('/src/staff-site.tsx'),
        );
        if (site?.type !== 'chunk') throw new Error('The build has no src/staff-site.tsx to name');
        const files = new Set<string>();
        const add = (fileName: string): void => {
          const chunk = bundle[fileName];
          if (files.has(fileName) || chunk?.type !== 'chunk') return;
          files.add(fileName);
          chunk.viteMetadata?.importedCss.forEach((css) => files.add(css));
          chunk.imports.forEach(add);
        };
        add(site.fileName);
        return [
          {
            tag: 'meta',
            attrs: { name: 'site-files', content: [...files].map((f) => `/${f}`).join(' ') },
            injectTo: 'head',
          },
        ];
      },
    },
  };
}

// `--mode demo` builds the demo mode (src/demo): role picker, sample-data banner, guided tours.
// Every other mode is the real dashboard, and the demo code is dropped from its bundle.
export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    ...(mode === 'demo'
      ? []
      : [keepSourceMapsPrivate(), namePlacesToConnect(), nameFilesOfTheSite()]),
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // A literal at transform time, so a real build drops the demo imports before chunking.
    __DEMO__: JSON.stringify(mode === 'demo'),
  },
  server: { port: devPort, strictPort: true, proxy },
  preview: { port: 4173, strictPort: true, proxy },
  build:
    mode === 'demo'
      ? { outDir: 'dist-demo', sourcemap: true }
      : { outDir: 'dist', sourcemap: 'hidden' },
}));
