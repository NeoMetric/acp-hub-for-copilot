// A stand-in for `codex app-server`: newline-delimited JSON-RPC on stdio, answering by FAKE_MODE.
const readline = require('node:readline');
const { setInterval } = require('node:timers');

const mode = process.env.FAKE_MODE || 'ok';

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function tool(server, name, connectorId, connectorName) {
	return { name: `${server}.${name}`, title: name, _meta: { connector_id: connectorId, connector_name: connectorName } };
}

function toolsOf(entries) {
	return Object.fromEntries(entries.map(entry => [entry.name, entry]));
}

const okStatus = {
	data: [
		{
			name: 'codex_apps',
			tools: toolsOf([
				tool('github', 'open_pr', 'connector_gh', 'GitHub'),
				tool('github', 'list_issues', 'connector_gh', 'GitHub'),
				tool('github', 'comment', 'connector_gh', 'GitHub'),
				tool('pets', 'feed', 'connector_pets', 'Pets'),
			]),
		},
		{ name: 'user_server', tools: toolsOf([tool('user', 'ping', 'connector_other', 'Other'), tool('user', 'pong', 'connector_other', 'Other')]) },
	],
	nextCursor: null,
};

const installed = { apps: [{ id: 'connector_gh', runtimeName: 'github', enabled: true, callable: true }] };

if (mode === 'stubborn') {
	// Ignores a polite stop and never answers; only SIGKILL ends it.
	process.on('SIGTERM', () => undefined);
	process.stdin.resume();
	setInterval(() => undefined, 1000);
}

readline.createInterface({ input: process.stdin }).on('line', line => {
	if (!line.trim()) {
		return;
	}
	const message = JSON.parse(line);
	if (message.id === undefined || mode === 'hang' || mode === 'stubborn') {
		return;
	}
	if (message.method === 'initialize') {
		send({ id: message.id, result: { userAgent: 'fake-codex' } });
		if (mode === 'crash') {
			process.exit(1);
		}
	} else if (message.method === 'app/installed') {
		send({ id: message.id, result: installed });
	} else if (message.method === 'mcpServerStatus/list') {
		if (mode === 'error') {
			send({ id: message.id, error: { code: -32603, message: 'status failed' } });
		} else {
			send({ id: message.id, result: mode === 'noauth' ? { data: [], nextCursor: null } : okStatus });
		}
	} else {
		send({ id: message.id, error: { code: -32601, message: `no such method ${message.method}` } });
	}
});
