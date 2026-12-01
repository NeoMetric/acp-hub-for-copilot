// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/** Only the composition roots run migrations; the rest of src/ must not reach into them. */
const NO_MIGRATIONS = {
	group: ['**/migrations/**'],
	message: 'Only src/extension.ts, src/hosts/http/host.ts and src/composition/headless.ts import migrations/.',
};

export default tseslint.config(
	{
		// Spikes are throwaway probes kept as evidence, not product code.
		ignores: ['dist/**', 'out/**', 'node_modules/**', '.vscode-test/**', 'adapter/**', '*.vsix', 'docs/superpowers/spikes/**',
			// Typings vendored unchanged from microsoft/vscode; they are never edited by hand.
			'src/hosts/vscode/agentRuns/proposed/**', 'src/hosts/vscode/proposed/**'],
	},
	js.configs.recommended,
	...tseslint.configs.recommended,
	{
		files: ['src/**/*.ts', 'migrations/**/*.ts', 'test/**/*.ts'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			curly: ['error', 'all'],
			eqeqeq: ['error', 'always'],
			'no-throw-literal': 'error',
			'@typescript-eslint/no-floating-promises': 'error',
			'@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: false } }],
			'@typescript-eslint/await-thenable': 'error',
			'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
			'@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports', prefer: 'type-imports' }],
		},
	},
	{
		files: ['test/**/*.ts'],
		rules: {
			// Tests poke at JSON bodies and private state.
			'@typescript-eslint/no-explicit-any': 'off',
		},
	},
	{
		files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
		...tseslint.configs.disableTypeChecked,
		languageOptions: {
			globals: { require: 'readonly', process: 'readonly', console: 'readonly', module: 'readonly', __dirname: 'readonly', setTimeout: 'readonly' },
		},
		rules: {
			...tseslint.configs.disableTypeChecked.rules,
			'@typescript-eslint/no-require-imports': 'off',
		},
	},
	{
		// A migration is frozen: only Node built-ins, the runner's types, its own scope and shared/.
		files: ['migrations/**/*.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							regex: '(^|/)src/(?!core/migrations$)',
							message: 'A migration never imports from src/, so source changes cannot alter it. Copy what it needs into the file; only src/core/migrations (types) is allowed.',
						},
					],
				},
			],
		},
	},
	{
		files: ['src/**/*.ts'],
		ignores: ['src/extension.ts', 'src/hosts/http/host.ts', 'src/composition/headless.ts'],
		rules: {
			'no-restricted-imports': ['error', { patterns: [NO_MIGRATIONS] }],
		},
	},
	{
		// Repeats the migrations pattern: flat config blocks for one rule replace each other, they do not merge.
		files: ['src/adapters/**/*.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [
						{ name: '../core/sessionStore', message: 'Use sessionFingerprint instead' },
						{ name: '../core/processes', message: 'Use processHost instead' },
						{ name: '../core/rpc', message: 'Use protocol instead' },
					],
					patterns: [NO_MIGRATIONS],
				},
			],
		},
	},
);
