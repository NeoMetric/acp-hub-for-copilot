import { describe, expect, it } from 'vitest';
import { defaultEffortOf, effortWiresOf, openAiUsageOf } from '../../../src/core/provider';
import { PROVIDER_ADAPTERS } from '../../../src/core/providers';

describe('provider contract', () => {
	it('maps OpenAI usage, taking cached and cache-write tokens out of input', () => {
		expect(openAiUsageOf({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 5 } }))
			.toEqual({ inputTokens: 60, cachedReadTokens: 30, cachedWriteTokens: 10, outputTokens: 20, totalTokens: 120, reasoningOutputTokens: 5 });
	});

	it('never gives negative input', () => {
		expect(openAiUsageOf({ prompt_tokens: 5, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 9 } })?.inputTokens).toBe(0);
	});

	it('answers undefined for a reply without usage numbers', () => {
		expect(openAiUsageOf(undefined)).toBeUndefined();
		expect(openAiUsageOf({})).toBeUndefined();
	});

	it('labels efforts by their capitalised value', () => {
		expect(effortWiresOf(['low', 'xhigh'])).toEqual([{ value: 'low', label: 'Low', description: '' }, { value: 'xhigh', label: 'Xhigh', description: '' }]);
	});

	it('defaults to medium when offered, else the first', () => {
		expect(defaultEffortOf(['low', 'medium'])).toBe('medium');
		expect(defaultEffortOf(['high'])).toBe('high');
		expect(defaultEffortOf([])).toBeUndefined();
	});

	it('pairs every registry entry with an adapter and has unique types and prefixes', () => {
		expect(PROVIDER_ADAPTERS.map(a => a.type).sort()).toEqual(['opencode-go', 'openrouter']);
		expect(new Set(PROVIDER_ADAPTERS.map(a => a.idPrefix)).size).toBe(PROVIDER_ADAPTERS.length);
	});
});
