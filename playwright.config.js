'use strict';
// E2E: сервер v5 + мок Anthropic. Запуск: npx playwright test
const { defineConfig } = require('@playwright/test');

const PORT = 3210;
module.exports = defineConfig({
  testDir: 'test/e2e',
  timeout: 90_000,
  retries: 0,
  workers: 1,
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: [
    { command: 'MOCK_PORT=4210 MOCK_DELAY_MS=8 node scripts/mock-anthropic.js', port: 4210, reuseExistingServer: false },
    {
      command: `rm -rf /tmp/e2e-data && ANTHROPIC_BASE_URL=http://127.0.0.1:4210 SETUP_TOKEN=e2e-setup-token DATA_DIR=/tmp/e2e-data PORT=${PORT} ORIGIN=http://localhost:${PORT} RP_ID=localhost node server/index.js`,
      port: PORT, reuseExistingServer: false,
    },
  ],
});
