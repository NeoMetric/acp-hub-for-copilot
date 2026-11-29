import { describe, expect, it } from 'vitest';
import migration from '../../../../migrations/store/2026-11-08-saved-sessions-v2';
import { fakeStore } from './fakeContext';

const entry = { key: 'k', sessionId: 's-k', cwd: '/work', history: [], toolsHash: 't', guidanceHash: 'g', promptHash: 'p', savedAt: 1 };

describe('2026-11-08-saved-sessions-v2', () => {
	it('upgrades an entry saved before checkpoints existed, in every agent\'s list', async () => {
		const store = fakeStore({ state: { 'acpHub.savedSessions.claude': [entry], 'acpHub.savedSessions.codex': [entry] } });

		await migration.up(store.context);

		expect(store.state.get('acpHub.savedSessions.claude')).toEqual([{ ...entry, version: 2, checkpoints: [] }]);
		expect(store.state.get('acpHub.savedSessions.codex')).toEqual([{ ...entry, version: 2, checkpoints: [] }]);
	});

	it('drops checkpoints that are malformed', async () => {
		const good = { messages: 3, messageId: 'm', fingerprint: 'sha256:x', occurrence: 1 };
		const store = fakeStore({ state: { 'acpHub.savedSessions.claude': [{ ...entry, checkpoints: [good, { messages: 'x' }, null] }] } });

		await migration.up(store.context);

		expect((store.state.get('acpHub.savedSessions.claude') as Array<{ checkpoints: unknown }>)[0].checkpoints).toEqual([good]);
	});

	it('leaves an entry already in the new layout, the deletion queues and other keys alone', async () => {
		const upgraded = { ...entry, version: 2, checkpoints: [] };
		const store = fakeStore({ state: { 'acpHub.savedSessions.claude': [upgraded], 'acpHub.savedSessions.claude.deletions': ['x'], 'acpHub.other': [entry] } });

		await migration.up(store.context);

		expect(store.stateWrites).toEqual([]);
	});
});
