import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    env: {
      NODE_ENV: 'test',
      // shared/iam reads these at start-up; tests never reach IAM.
      IAM_ISSUER: 'http://iam.test',
      IACMS_API_IDENTIFIER: 'https://api.iacms.test',
      IAM_CLIENT_ID: 'c_test',
      IAM_CLIENT_SECRET: 'test-secret',
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'tests/'],
    },
  },
});
