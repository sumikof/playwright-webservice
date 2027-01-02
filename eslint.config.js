import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['apps/web/public/trace/**', '**/dist/**', '**/node_modules/**', 'spikes/**', 'playwright-report/**', 'test-results/**'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      // 添字の範囲を直前で確認している箇所で使う。noUncheckedIndexedAccess と併用する
      '@typescript-eslint/no-non-null-assertion': 'off',
      // 日本語の文言では全角空白を使う
      'no-irregular-whitespace': ['error', { skipStrings: true, skipTemplates: true, skipJSXText: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }],
    },
  },
  { files: ['deploy/**/*.mjs'], languageOptions: { globals: { fetch: "readonly", Buffer: "readonly", process: 'readonly', console: 'readonly' } } },
  { files: ['apps/web/**/*.{ts,tsx}'], ...reactHooks.configs.flat.recommended },
)
