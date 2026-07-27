import fs from 'fs';
import path from 'path';
import * as esbuild from 'esbuild';

const bridgeSourcePlugin = {
  name: 'bridge-source-plugin',
  setup(build) {
    build.onResolve({ filter: /^@agent-harbor\/core\/src\// }, (args) => {
      const relativePath = args.path.replace(/^@agent-harbor\/core\//, '');
      const candidate = path.join(process.cwd(), 'node_modules', '@agent-harbor/core', relativePath);
      const tsCandidate = candidate.replace(/\.js$/, '.ts');

      if (fs.existsSync(tsCandidate)) {
        return { path: tsCandidate };
      }

      if (fs.existsSync(candidate)) {
        return { path: candidate };
      }

      return null;
    });
  },
};

await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/daemon.mjs',
  external: [
    // SDK must stay external — it spawns a CLI subprocess and resolves
    // dist/cli.js relative to its own package location. Bundling it
    // breaks that path resolution.
    '@anthropic-ai/claude-agent-sdk',
    '@openai/codex-sdk',
    // discord.js optional native deps
    'bufferutil', 'utf-8-validate', 'zlib-sync', 'erlpack',
    // Node.js built-ins
    'fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'tls',
    'stream', 'events', 'url', 'util', 'child_process', 'worker_threads',
    'node:*',
  ],
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  plugins: [bridgeSourcePlugin],
});

console.log('Built dist/daemon.mjs');
