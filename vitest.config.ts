import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 30000,
    // Node 20.10+ has the global WebSocket only behind --experimental-websocket; Node 22 has it by default. The Home
    // Assistant WebSocket tests need it in every worker. Node 20.0 to 20.9 do not know the flag, so it is not passed there
    // and those tests fail with a readable error.
    execArgv:
      typeof WebSocket === 'undefined' && process.allowedNodeEnvironmentFlags.has('--experimental-websocket')
        ? ['--experimental-websocket']
        : [],
    // Test-only seams (for example the conditional-clear replacement hooks in
    // src/lib/mode-state-io.ts) run only when NODE_ENV is 'test'. Pin it so an
    // inherited NODE_ENV=production cannot silently disable them.
    // The team start check reads the host (root account, installed programs). Tests that need it set it themselves.
    // The agent CLI version check queries the network and starts agent programs. Tests that need it set it themselves.
    env: {
      NODE_ENV: 'test',
      OMC_TEAM_PREFLIGHT: '0',
      OMC_AGENT_CLI_UPDATE_CHECK: '0',
    },
    // Points HOME at a per-run directory so tests cannot write into the real
    // ~/.omc or ~/.claude (#5089).
    globalSetup: ['src/__tests__/helpers/home-isolation-global-setup.ts'],

    include: [
      'src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      'tests/**/*.bench.ts',
      'tests/**/*.{test,spec}.ts',
      'skills/project-session-manager/tests/**/*.{test,spec}.ts',
    ],
    exclude: [
      'node_modules', 'dist', '.omc',
      // Registered with node:test by test:native-fusion.
      'tests/native-fusion/host-routing.test.ts',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        'src/**/*.{test,spec}.{js,ts}',
        '**/*.d.ts',
        '**/*.config.{js,ts}',
        '**/index.ts',
      ],
    },
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
});
