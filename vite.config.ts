import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'firebase-firestore',
              test: /node_modules[\\/].*(?:@firebase\+firestore|firebase[\\/]firestore)/,
              priority: 20,
            },
            {
              name: 'firebase-sdk',
              test: /node_modules[\\/].*(?:@firebase\+(?:auth|storage|functions|remote-config|app-check|app|component|logger|util|installations)|firebase[\\/](?:auth|storage|functions|remote-config|app-check|app))/,
              priority: 15,
            },
            {
              name: 'react-vendor',
              test: /node_modules[\\/](?:react|react-dom|scheduler)/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    exclude:
      process.env.VITEST_EMULATORS === '1'
        ? [...configDefaults.exclude]
        : [...configDefaults.exclude, 'tests/emulators/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/__tests__/**',
        'src/types/**',
        'src/vite-env.d.ts',
        'src/main.tsx',
      ],
      thresholds: {
        branches: 58,
        'src/services/plainErrors.ts': {
          branches: 95,
        },
      },
    },
  },
});
