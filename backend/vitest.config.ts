import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // CI 環境変数が Docker 内に渡らず .only が許可されるため、常に禁止する（Issue #1086）。
    allowOnly: false,
    // oven/bun:1.4.0-alpine 上で istanbul 計装後に `import { z } from 'zod'` が
    // undefined になる Bun × Zod 4 の ESM 解決バグへの回避策。zod を vite 側で
    // インラインバンドルさせて Bun のネイティブ ESM 解決を経由させない。
    server: {
      deps: {
        inline: ['zod'],
      },
    },
    coverage: {
      provider: 'istanbul',
      reporter: [['text', { maxCols: 150 }], 'json-summary'],
      // include を明示し、テストから import されないファイルも分母に含める。
      include: ['src/**/*.ts'],
      exclude: [
        'node_modules/**',
        'dist/**',
        '**/*.d.ts',
        '**/*.config.*',
        '**/*.test.ts',
      ],
      // 実測 (stmts 71.05 / branches 65.91 / funcs 69.03 / lines 72.98) を下回る値。
      // 原則として下げず、テスト追加に合わせて引き上げる。下げるときは理由を PR に書く。
      thresholds: {
        lines: 71,
        functions: 65,
        branches: 64,
        statements: 69,
      },
    },
  },
});
