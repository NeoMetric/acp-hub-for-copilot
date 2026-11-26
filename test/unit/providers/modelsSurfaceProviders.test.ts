import { describe, expect, it } from 'vitest';
import type { AgentAdapter } from '../../../src/core/adapter';
import type { ModelEntry } from '../../../src/core/modelInfo';
import { ModelNames } from '../../../src/engine/models/modelNames';
import type { StateStore } from '../../../src/engine/ports/state';
import { createModelsSurface, SAVED_NOTICE, type ModelsSurfaceDeps } from '../../../src/hosts/http/modelsSurface';

function memoryState(): StateStore {
	const values: Record<string, unknown> = {};
	return { get: <T>(key: string) => values[key] as T | undefined, update: async (key, value) => { values[key] = value; }, keys: () => Object.keys(values) };
}

function entry(value: string, name: string): ModelEntry {
	return { value, info: { name, family: 'f', version: '1', maxInputTokens: 1, maxOutputTokens: 1, toolCalling: true, imageInput: false, efforts: [] } };
}

const agent = { id: 'claude', displayName: 'Claude Agent' } as AgentAdapter;

function setup(options: { enabled?: string[]; failing?: string[]; withProviders?: boolean } = {}) {
	const names = new ModelNames(memoryState());
	const enabled = options.enabled ?? ['opencode-work', 'openrouter-main'];
	const saved: Record<string, ModelEntry[]> = {
		'opencode-work': [entry('glm', 'GLM 5'), entry('kimi', 'Kimi')],
		'openrouter-main': [entry('x', 'X')],
		'opencode-off': [entry('y', 'Y')],
	};
	const providers: ModelsSurfaceDeps['providers'] = {
		list: () => [{ id: 'opencode-work', displayName: 'OpenCode Work' }, { id: 'openrouter-main', displayName: 'OpenRouter Main' }, { id: 'opencode-off', displayName: 'OpenCode Off' }],
		isEnabled: id => enabled.includes(id),
		savedOf: id => saved[id] ?? [],
		refresh: async id => {
			if (options.failing?.includes(id)) {
				throw new Error('down');
			}
			return saved[id] ?? [];
		},
	};
	const surface = createModelsSurface({
		adapters: [agent],
		usable: async () => true,
		names,
		source: { savedOf: () => [entry('sonnet', 'Sonnet')], refresh: async () => [] },
		...(options.withProviders === false ? {} : { providers }),
	});
	return { surface, names };
}

describe('the models surface with providers', () => {
	it('lists enabled providers after the agents, with their display names as defaults', async () => {
		const { surface } = setup();

		const view = await surface.view();

		expect(view.agents.map(item => item.agentId)).toEqual(['claude', 'opencode-work', 'openrouter-main']);
		expect(view.agents[1]).toEqual({
			agentId: 'opencode-work',
			provider: { name: 'OpenCode Work', default: 'OpenCode Work' },
			models: [{ value: 'glm', name: 'GLM 5', default: 'GLM 5' }, { value: 'kimi', name: 'Kimi', default: 'Kimi' }],
		});
	});

	it('looks the same as before when there are no providers', async () => {
		const { surface } = setup({ withProviders: false });

		expect((await surface.view()).agents.map(item => item.agentId)).toEqual(['claude']);
		expect(await surface.setModelName('opencode-work', 'glm', 'GLM')).toBe('There is no agent called opencode-work.');
	});

	it('renames a provider model through the shared names', async () => {
		const { surface, names } = setup();

		expect(await surface.setModelName('opencode-work', 'glm', 'GLM')).toBe(SAVED_NOTICE);

		expect(names.modelName('opencode-work', 'glm', 'GLM 5')).toBe('GLM');
		expect((await surface.view()).agents[1].models[0].name).toBe('GLM');
	});

	it('renames a provider and refuses a name another provider shows', async () => {
		const { surface } = setup();

		expect(await surface.setProviderName('opencode-work', 'Work')).toBe(SAVED_NOTICE);
		expect((await surface.view()).agents[1].provider.name).toBe('Work');
		expect(await surface.setProviderName('opencode-work', 'OpenRouter Main')).toContain('must be different');
	});

	it('does not offer a disabled provider', async () => {
		const { surface } = setup();

		expect(await surface.setModelName('opencode-off', 'y', 'Why')).toBe('There is no agent called opencode-off.');
	});

	it('names the refreshed providers and survives one that fails', async () => {
		const { surface } = setup({ failing: ['opencode-work'] });

		expect(await surface.refresh()).toBe('Refreshed openrouter-main.');
	});
});
