import { defineConfig } from 'vitest/config'

const conditions = { resolve: { conditions: ['development'] }, ssr: { resolve: { conditions: ['development'] } } }

export default defineConfig({
  test: {
    projects: [
      { ...conditions, test: { name: 'unit', include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'] } },
      {
        ...conditions,
        test: { name: 'db', include: ['apps/server/test/**/*.db.test.ts'], fileParallelism: false, testTimeout: 30_000 },
      },
    ],
  },
})
