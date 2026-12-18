import {defineConfig, globalIgnores} from 'eslint/config';
import js from '@eslint/js';
import globals from 'globals';

export default defineConfig(
    globalIgnores([
        'coverage/',
        'benchmark/',
        'dist/',
        'playground/'
    ]),

    {
        files: ['**/*.{js,mjs}'],
        extends: [js.configs.recommended],
        rules: {
            'no-unused-vars': ['error', {
                args: 'none',
                caughtErrors: 'none',
                varsIgnorePattern: '^_',
                ignoreRestSiblings: true
            }]
        }
    },

    {
        files: ['*.js', 'src/cli/**', 'test/**/*.js'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: globals.node
        }
    },
    {
        files: ['**/*.mjs'],
        languageOptions: {
            sourceType: 'module',
            globals: globals.nodeBuiltin
        }
    },

    {
        files: ['src/**/*.js'],
        ignores: ['src/cli/**'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: {
                ...globals.browser,
                process: 'readonly'
            }
        }
    },
    {
        files: ['src/extension-support/extension-worker.js'],
        languageOptions: {
            globals: globals.worker
        }
    }
);
