import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

const rules = {
  'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
  'no-console': ['warn', { allow: ['warn', 'error'] }],
  'prefer-const': 'error',
  'no-var': 'error',
  'arrow-body-style': ['error', 'as-needed'],
  'prefer-arrow-callback': 'error',
  'object-shorthand': 'error',
  'prefer-template': 'error',
  'no-param-reassign': 'error',
  'consistent-return': 'error',
  'no-shadow': 'error',
  eqeqeq: ['error', 'always'],
  curly: ['error', 'all'],
};

export default [
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  prettier,
  {
    files: ['extensions/llm_scraper/src/**/*.js', 'extensions/llm_scraper/tests/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        chrome: 'readonly',
        Readability: 'readonly',
      },
    },
    rules,
  },
  {
    files: ['extensions/llm_scraper/src/lib/readability.js'],
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      'no-param-reassign': 'off',
      eqeqeq: 'off',
      'no-useless-escape': 'off',
      'no-var': 'off',
      'prefer-const': 'off',
      'no-constant-condition': 'off',
      'no-unused-vars': 'off',
      'no-useless-assignment': 'off',
      'prefer-arrow-callback': 'off',
      'prefer-template': 'off',
      'arrow-body-style': 'off',
    },
  },
  {
    files: ['extensions/llm_scraper/tests/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['extensions/full_page_screenshot/**/*.{js,mjs}'],
    languageOptions: {
      ecmaVersion: 2025,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        chrome: 'readonly',
      },
    },
    rules,
  },
  {
    // Tests run in Node; callbacks passed to page or worker evaluate() run in the browser.
    files: ['extensions/full_page_screenshot/test/**/*.{js,mjs}'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['tools/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      ...rules,
      'no-console': 'off',
    },
  },
];
