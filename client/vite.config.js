import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiBaseUrl = env.VITE_API_BASE_URL || (mode === 'production' ? '' : '/api/v1');

  if (!apiBaseUrl) {
    throw new Error('Set VITE_API_BASE_URL to the deployed backend API URL before building the separate client.');
  }

  return {
    define: {
      __ROZGAAR_API_BASE_URL__: JSON.stringify(apiBaseUrl),
    },
    server: {
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:5000',
          changeOrigin: true,
        },
      },
    },
  };
});
