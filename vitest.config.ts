import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        include: ['src/**/*.test.ts'],
        testTimeout: 30000,
        // each file makes its own schema and runs every migration in it, which takes longer while the others do the same
        hookTimeout: 60000
    }
});
