import { describe, expect, it } from 'vitest';
import migration from '../../../../migrations/vscode/2026-11-09-shared-store';
import { fakeVscode } from './fakeContext';

describe('2026-11-09-shared-store', () => {
	it('copies the Memento keys into the store', async () => {
		const fake = fakeVscode({ legacy: {
			'acpHub.models.claude': ['claude-opus'],
			'signedIn.claude': true,
			'sidebar.visibleAgents': ['claude'],
		} });

		await migration.up(fake.vscodeContext);

		expect(fake.state.get('acpHub.models.claude')).toEqual(['claude-opus']);
		expect(fake.state.get('signedIn.claude')).toBe(true);
		expect(fake.state.get('sidebar.visibleAgents')).toEqual(['claude']);
		// The Memento keeps its values, so a downgrade still finds what it wrote.
		expect([...fake.legacy.keys()].sort()).toEqual(['acpHub.models.claude', 'sidebar.visibleAgents', 'signedIn.claude']);
	});

	it('is a no-op the second time', async () => {
		const fake = fakeVscode({ legacy: { 'acpHub.models.claude': ['claude-opus'], 'signedIn.claude': true } });
		await migration.up(fake.vscodeContext);
		fake.stateWrites.length = 0;

		await migration.up(fake.vscodeContext);

		expect(fake.stateWrites).toEqual([]);
	});

	it('never overwrites a key the store already has', async () => {
		const fake = fakeVscode({
			state: { 'signedIn.claude': false, 'acpHub.savedSessions.claude': ['from the gateway'] },
			legacy: {
				'signedIn.claude': true,
				'acpHub.savedSessions.claude': ['from the extension'],
				'acpHub.models.claude': ['claude-opus'],
				'not the extension\'s': 'left behind',
			},
		});

		await migration.up(fake.vscodeContext);

		expect(fake.state.get('signedIn.claude')).toBe(false);
		expect(fake.state.get('acpHub.savedSessions.claude')).toEqual(['from the gateway']);
		// A key the store lacks is still taken over.
		expect(fake.state.get('acpHub.models.claude')).toEqual(['claude-opus']);
		expect(fake.state.has('not the extension\'s')).toBe(false);
	});

	it('does nothing when the extension has no saved state', async () => {
		const fake = fakeVscode({ legacy: null });

		await migration.up(fake.vscodeContext);

		expect(fake.stateWrites).toEqual([]);
	});

	it('skips when its old marker is set', async () => {
		const fake = fakeVscode({ state: { 'acpHub.storeMigrated': true }, legacy: { 'signedIn.claude': true } });

		await migration.up(fake.vscodeContext);

		expect(fake.stateWrites).toEqual([]);
		expect(fake.state.has('signedIn.claude')).toBe(false);
	});
});
