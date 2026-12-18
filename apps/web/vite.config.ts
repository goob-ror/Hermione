import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineConfig } from 'vite';

// The dev server proxies /v1 and /health to the core and adds the token on the way, so the
// token never reaches the browser. It reads the same data folder the core uses.
function dataDir(): string {
  if (process.env.HERMIONE_DATA_DIR) return resolve(__dirname, '../core', process.env.HERMIONE_DATA_DIR);
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Hermione');
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'hermione');
}

function token(): string {
  try {
    return readFileSync(join(dataDir(), 'token'), 'utf8').trim();
  } catch {
    return ''; // core not started yet; the request will get a 401 and the page says so
  }
}

const core = `http://127.0.0.1:${process.env.HERMIONE_PORT ?? 7420}`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/health': { target: core, changeOrigin: true },
      '/v1': {
        target: core,
        changeOrigin: true,
        ws: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (req) => req.setHeader('authorization', `Bearer ${token()}`));
          proxy.on('proxyReqWs', (req) => req.setHeader('authorization', `Bearer ${token()}`));
        },
      },
    },
  },
});
