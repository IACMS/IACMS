import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    clearMocks: true,
    include: ['tests/**/*.test.js'],
    testTimeout: 15000,
    // The server reads IAM settings at start-up (shared/iam); tests never reach IAM.
    env: { IAM_ISSUER: 'http://iam.test', IACMS_API_IDENTIFIER: 'https://api.iacms.test' },
  },
});
