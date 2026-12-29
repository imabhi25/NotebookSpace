/// <reference types="vitest" />
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Opens the API connection (DNS + TLS) while the bundle downloads, when the API origin is known at build time. */
function preconnectApi(apiBase: string | undefined): Plugin {
  return {
    name: 'preconnect-api-origin',
    transformIndexHtml() {
      if (!apiBase) return [];
      try {
        const origin = new URL(apiBase).origin;
        return [{ tag: 'link', attrs: { rel: 'preconnect', href: origin, crossorigin: '' }, injectTo: 'head-prepend' as const }];
      } catch { return []; }
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react(), preconnectApi(process.env.VITE_API_BASE_URL || env.VITE_API_BASE_URL)],
    // A production build uses same-origin /api routes. Mirror the hosted
    // rewrite in local preview so it talks to the developer's FastAPI server.
    preview: {
      // A bundle built with a remote API override must never send walkthrough
      // traffic to that API. Keep ordinary previews configurable.
      headers: process.env.NOTEBOOKSPACE_BROWSER_CHECKS === '1'
        ? { 'Content-Security-Policy': "connect-src 'self'" }
        : undefined,
      proxy: {
        '^/api(?:/|$)': {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: './src/setupTests.ts',
    },
  };
});
