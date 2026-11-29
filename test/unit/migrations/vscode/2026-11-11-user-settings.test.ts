import { describe, expect, it } from 'vitest';
import migration from '../../../../migrations/vscode/2026-11-11-user-settings';
import { fakeVscode } from './fakeContext';

const agentSettingKeys = {
	claude: ['idleTimeoutSeconds', 'toolSearch'],
	codex: ['idleTimeoutSeconds'],
};

describe('2026-11-11-user-settings', () => {
	it('copies what the user saved into an empty config, switched-off agents included', async () => {
		const fake = fakeVscode({
			agentSettingKeys,
			saved: {
				'agents.codex.enabled': false,
				'agents.claude.toolSearch': 'off',
				'agents.claude.idleTimeoutSeconds': 600,
				'resume.transcriptDetail': 'brief',
			},
		});

		await migration.up(fake.vscodeContext);

		expect(fake.config.get('agents.codex.enabled')).toBe(false);
		expect(fake.config.get('agents.claude.toolSearch')).toBe('off');
		expect(fake.config.get('agents.claude.idleTimeoutSeconds')).toBe(600);
		expect(fake.config.get('resume.transcriptDetail')).toBe('brief');
		expect(fake.config.has('agents.codex.idleTimeoutSeconds')).toBe(false);
	});

	it('keeps a value the config already has, and ignores a setting the released extension never had', async () => {
		const fake = fakeVscode({
			agentSettingKeys,
			config: { 'agents.claude.toolSearch': 'on' },
			saved: { 'agents.claude.toolSearch': 'off', 'agents.claude.maxChatSessions': 3, 'agents.google.command': 'agy' },
		});

		await migration.up(fake.vscodeContext);

		expect(fake.config.get('agents.claude.toolSearch')).toBe('on');
		expect(fake.config.has('agents.claude.maxChatSessions')).toBe(false);
		expect(fake.config.has('agents.google.command')).toBe(false);
	});

	it('throws when a write fails, so the next activation tries again', async () => {
		const fake = fakeVscode({ agentSettingKeys, saved: { 'agents.codex.enabled': false } });
		const context = {
			...fake.vscodeContext,
			config: {
				get: () => undefined,
				set: async (): Promise<void> => { throw new Error('the disk is full'); },
			},
		};

		await expect(migration.up(context)).rejects.toThrow();

		expect(fake.logs.map(entry => entry.message).join('\n')).toContain('the disk is full');
	});

	it('names the settings left in settings.json, which the hub reads from its own store now', async () => {
		const fake = fakeVscode({
			agentSettingKeys,
			// google.command is not a section the migration reads, so it is left to the manifest's deprecation message.
			saved: { 'agents.claude.toolSearch': 'off', 'resume.transcriptDetail': 'brief', 'agents.google.command': 'agy' },
		});

		await migration.up(fake.vscodeContext);

		const line = fake.logs.map(entry => entry.message).find(text => text.includes('settings.json still sets'));
		expect(line).toBeDefined();
		expect(line).toContain('2 ACP Hub settings');
		expect(line).toContain('acpHub.agents.claude.toolSearch');
		expect(line).toContain('acpHub.resume.transcriptDetail');
		expect(line).toContain('ACP Hub sidebar');
		expect(line).not.toContain('acpHub.agents.google.command');
	});

	it('names five settings and counts the rest', async () => {
		const fake = fakeVscode({
			agentSettingKeys,
			saved: {
				'agents.claude.enabled': true,
				'agents.claude.idleTimeoutSeconds': 60,
				'agents.claude.toolSearch': 'off',
				'agents.codex.enabled': true,
				'agents.codex.idleTimeoutSeconds': 60,
				'resume.transcriptDetail': 'brief',
			},
		});

		await migration.up(fake.vscodeContext);

		const line = fake.logs.map(entry => entry.message).find(text => text.includes('settings.json still sets'));
		expect(line).toContain('6 ACP Hub settings');
		expect(line).toContain('and 1 more');
	});

	it('names the settings in settings.json even when a copy fails', async () => {
		const fake = fakeVscode({ agentSettingKeys, saved: { 'agents.codex.enabled': false } });
		const context = {
			...fake.vscodeContext,
			config: {
				get: () => undefined,
				set: async (): Promise<void> => { throw new Error('the disk is full'); },
			},
		};

		await expect(migration.up(context)).rejects.toThrow();

		expect(fake.logs.map(entry => entry.message).join('\n')).toContain('settings.json still sets 1 ACP Hub setting');
	});

	it('says nothing and writes nothing when the user saved nothing', async () => {
		const fake = fakeVscode({ agentSettingKeys });

		await migration.up(fake.vscodeContext);

		expect(fake.logs).toEqual([]);
		expect(fake.configWrites).toEqual([]);
	});

	it('skips when its old marker is set', async () => {
		const fake = fakeVscode({ agentSettingKeys, state: { 'acpHub.settingsMigrated': true }, saved: { 'agents.codex.enabled': false } });

		await migration.up(fake.vscodeContext);

		expect(fake.configWrites).toEqual([]);
		expect(fake.logs).toEqual([]);
	});
});
