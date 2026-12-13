import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Los archivos comparten la misma base de datos de pruebas: se ejecutan en serie.
    fileParallelism: false,
  },
});
