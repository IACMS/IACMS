import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    env: {
      NODE_ENV: 'test',
      // shared/iam reads these at start-up; tests never reach IAM.
      IAM_ISSUER: 'http://iam.test',
      IACMS_API_IDENTIFIER: 'https://api.iacms.test',
    },
    include: ['tests/**/*.test.js'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.js'],
      exclude: ['src/generated/**', 'src/server.js'],
    },
  },
});
