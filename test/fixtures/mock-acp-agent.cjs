/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* global fetch */

// A tiny ACP agent for tests: newline-delimited JSON-RPC on stdio.
// MOCK_ACP_MODE picks how it behaves:
//   normal             initialize, session/new, session/prompt streams "hello" and ends the turn
//   auth-required      session/new fails with error code -32000
//   crash-mid-request  exits while a prompt is running
//   garbage            writes a line that is not JSON before every message
//   slow               a prompt only ends once session/cancel arrives
//   usage              like normal; also answers account/rateLimits/read with fixed numbers
//   fork               like normal; advertises session forking and deletion, and session/fork answers a new session id
//   fork-empty         advertises forking, but session/fork answers {}
//   no-resume          like normal, but session/resume fails
//   fork-same          advertises forking, but session/fork answers the id of the session it was asked to copy
// Prompt text with a special meaning:
//   meta         replies with the _meta of the last session/fork request, as JSON
//   deleted      replies with the ids removed by session/delete, as JSON
//   env:<NAME>   replies with the value of that environment variable
//   count        replies with the number of session/new requests received
//   permission   asks the client for permission first, then replies with the outcome
//   toolcard     sends a tool call and its completion as updates, then replies with "done"
//   emit:<json>  sends each update of the JSON array in turn; an item {"write":{"path","text"}} writes that file instead, {"call":{"name","arguments"}} shows a call of the MCP tool mcp__hub__<name>, makes it and shows its result, and {"permission":<toolCall>} asks for permission and ends the steps; then replies with "done"
//   late-<text>  waits 200 ms, then handles the prompt <text> (late-permission asks for permission late)
//   title-after:<title>  replies with "done", ends the turn, then 50 ms later sends <title> as a session_info_update
//   think        thinks first, then replies with "hello"
//   turn         replies with the number of prompts the session has had, this one included
//   tools        replies with the name and description of every MCP tool it was offered, as JSON
//   tool         calls the MCP tool "do_a_thing", then replies with what it returned
//   tool2        calls it twice in a row, then replies with what the second call returned
//   forget       fails as if the session no longer existed
// MOCK_ACP_FAIL_FILE: while that file exists the process exits at start.
// MOCK_ACP_NEW_DELAY_MS: answers session/new only after that many milliseconds.

const fs = require('node:fs');
const readline = require('node:readline');

const mode = process.env.MOCK_ACP_MODE || 'normal';

if (process.env.MOCK_ACP_FAIL_FILE && fs.existsSync(process.env.MOCK_ACP_FAIL_FILE)) {
	process.exit(1);
}

let authenticated = false;
let sessions = 0;
let newRequests = 0;
let permissionRequests = 0;
let toolRequests = 0;
let hubCalls = 0;
const promptCounts = new Map();
const awaitingPermission = new Map();
const knownSessions = new Set();
const slowPrompts = new Map();
const sessionMcpServers = new Map();
const deletedSessions = [];
let lastForkMeta;

function send(message) {
	if (mode === 'garbage') {
		process.stdout.write('this is not json\n');
	}
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
	send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
	send({ jsonrpc: '2.0', id, error: { code, message } });
}

function text(sessionId, value) {
	send({
		jsonrpc: '2.0',
		method: 'session/update',
		params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } } },
	});
}

function thought(sessionId, value) {
	send({
		jsonrpc: '2.0',
		method: 'session/update',
		params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } } },
	});
}

/**
 * Calls the MCP tool the host listed for the session, the way an agent does.
 * The call waits until the client that owns it returns its result.
 */
async function callTool(sessionId, answer = 42) {
	const servers = sessionMcpServers.get(sessionId) || [];
	const endpoint = servers[0];
	if (!endpoint) {
		throw new Error('The session was offered no MCP server');
	}
	const headers = { 'content-type': 'application/json' };
	for (const header of endpoint.headers || []) {
		headers[header.name.toLowerCase()] = header.value;
	}
	const params = mode === 'catalog' || mode === 'catalog-recover'
		? { name: 'call_tool', arguments: { name: 'do_a_thing', argumentsJson: JSON.stringify({ answer }) } }
		: { name: 'do_a_thing', arguments: { answer } };
	const response = await fetch(endpoint.url, {
		method: 'POST',
		headers,
		body: JSON.stringify({ jsonrpc: '2.0', id: ++toolRequests, method: 'tools/call', params }),
	});
	const body = await response.json();
	if (body.error) {
		throw new Error(body.error.message);
	}
	const result = body.result || {};
	const content = Array.isArray(result.content) ? result.content : [];
	return { text: content.map(item => item.text || '').join(''), isError: result.isError === true };
}

/** Calls an MCP tool of the session by name with the arguments given, and waits for its result. */
async function callMcp(sessionId, name, args) {
	const endpoint = (sessionMcpServers.get(sessionId) || [])[0];
	if (!endpoint) {
		throw new Error('The session was offered no MCP server');
	}
	const headers = { 'content-type': 'application/json' };
	for (const header of endpoint.headers || []) {
		headers[header.name.toLowerCase()] = header.value;
	}
	const response = await fetch(endpoint.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++toolRequests, method: 'tools/call', params: { name, arguments: args } }) });
	const body = await response.json();
	if (body.error) {
		return { text: body.error.message, isError: true };
	}
	const result = body.result || {};
	const content = Array.isArray(result.content) ? result.content : [];
	return { text: content.map(item => item.text || '').join(''), isError: result.isError === true };
}
/** The name and description of each MCP tool the host listed for the session. */
async function listTools(sessionId) {
	const endpoint = (sessionMcpServers.get(sessionId) || [])[0];
	if (!endpoint) {
		throw new Error('The session was offered no MCP server');
	}
	const headers = { 'content-type': 'application/json' };
	for (const header of endpoint.headers || []) {
		headers[header.name.toLowerCase()] = header.value;
	}
	const response = await fetch(endpoint.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++toolRequests, method: 'tools/list' }) });
	const body = await response.json();
	return ((body.result || {}).tools || []).map(tool => ({ name: tool.name, description: tool.description }));
}

const configOptions = [
	{
		id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'mock-1',
		options: [{ value: 'mock-1', name: 'Mock 1' }, { value: 'mock-2', name: 'Mock 2' }],
	},
	{
		id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium',
		options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
	},
];

/** Plays the steps of an `emit:` prompt in order, then replies with "done". */
async function runSteps(message, sessionId, steps) {
	for (const step of steps) {
		if (step.write) {
			// Written aside and renamed over the file, so a reader never sees it half written.
			const aside = `${step.write.path}.mock-${process.pid}`;
			fs.writeFileSync(aside, step.write.text);
			// Windows refuses the rename while a reader has the file open; the reader lets go at once.
			for (let attempt = 0; ; attempt++) {
				try {
					fs.renameSync(aside, step.write.path);
					break;
				} catch (error) {
					if (attempt >= 50 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
						throw error;
					}
					await new Promise(resolve => setTimeout(resolve, 10));
				}
			}
		} else if (step.call) {
			// The agent calls a hub tool: the tool call is shown first, then the MCP call is made, then it completes.
			const toolCallId = `hub-${++hubCalls}`;
			const { name, arguments: args, structured } = step.call;
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, ...(structured ? { title: `mcp.hub.${name}`, kind: 'execute', rawInput: { server: 'hub', tool: name, arguments: args }, _meta: { is_mcp_tool_call: true } } : { name: `mcp__hub__${name}`, title: `Run ${name}`, kind: 'other', rawInput: args }), status: 'in_progress' } },
			});
			const result = await callMcp(sessionId, name, args);
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: result.isError ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text: result.text } }] } },
			});
		} else if (step.notification) {
			send({ jsonrpc: '2.0', method: 'session/update', params: step.notification });
		} else if (step.permission) {
			// Ends the steps: the turn goes on as a `permission` prompt does, once the client answers.
			const requestId = `perm-${++permissionRequests}`;
			awaitingPermission.set(requestId, { promptId: message.id, sessionId });
			send({
				jsonrpc: '2.0',
				id: requestId,
				method: 'session/request_permission',
				params: {
					sessionId,
					toolCall: step.permission,
					options: [
						{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
						{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
					],
				},
			});
			return;
		} else {
			send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: step } });
		}
	}
	text(sessionId, 'done');
	reply(message.id, { stopReason: 'end_turn' });
}
function handlePrompt(message) {
	const sessionId = message.params.sessionId;
	const prompt = message.params.prompt[0].text;

	if (!knownSessions.has(sessionId) || prompt === 'forget') {
		fail(message.id, -32602, `Session ${sessionId} does not exist`);
		return;
	}
	promptCounts.set(sessionId, (promptCounts.get(sessionId) || 0) + 1);
	if (prompt.startsWith('late-')) {
		const rest = { ...message, params: { ...message.params, prompt: [{ type: 'text', text: prompt.slice('late-'.length) }] } };
		setTimeout(() => handlePrompt(rest), 200);
		return;
	}
	if (mode === 'crash-mid-request') {
		process.exit(2);
	}
	if (mode === 'slow') {
		text(sessionId, 'working');
		slowPrompts.set(sessionId, message.id);
		return;
	}
	if (prompt === 'permission') {
		const requestId = `perm-${++permissionRequests}`;
		awaitingPermission.set(requestId, { promptId: message.id, sessionId });
		send({
			jsonrpc: '2.0',
			id: requestId,
			method: 'session/request_permission',
			params: {
				sessionId,
				toolCall: { toolCallId: 'call-1', kind: 'edit', title: 'Write a.txt' },
				options: [
					{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
					{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
				],
			},
		});
		return;
	}
	if (prompt === 'tool' || prompt === 'tool2') {
		send({
			jsonrpc: '2.0',
			method: 'session/update',
			params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Run do_a_thing', kind: 'other', status: 'pending' } },
		});
		const firstCall = mode === 'catalog-recover'
			? callTool(sessionId, 'invalid').then(result => {
				if (!result.isError || !result.text.includes('number')) {
					throw new Error('Expected a recoverable argument validation error');
				}
				return callTool(sessionId);
			})
			: callTool(sessionId);
		firstCall.then(async first => {
			// `tool2` calls the tool a second time, so one turn has two calls in a row.
			const result = prompt === 'tool2' ? await callTool(sessionId) : first;
			text(sessionId, `tool:${result.isError ? 'error:' : ''}${result.text}`);
			reply(message.id, { stopReason: 'end_turn', _meta: { quota: { token_count: { inputTokens: 3, outputTokens: 2 } } } });
		}, error => {
			text(sessionId, `tool failed: ${error.message}`);
			reply(message.id, { stopReason: 'end_turn' });
		});
		return;
	}
	if (prompt === 'turn') {
		text(sessionId, `turn:${promptCounts.get(sessionId)}`);
		reply(message.id, { stopReason: 'end_turn' });
		return;
	}
	if (prompt === 'tools') {
		listTools(sessionId).then(tools => {
			text(sessionId, JSON.stringify(tools));
			reply(message.id, { stopReason: 'end_turn' });
		}, error => {
			text(sessionId, `tools failed: ${error.message}`);
			reply(message.id, { stopReason: 'end_turn' });
		});
		return;
	}
	if (prompt === 'toolcard') {
		for (const update of [
			{ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read fixture', kind: 'read', status: 'pending' },
			{ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' },
		]) {
			send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
		}
		text(sessionId, 'done');
		reply(message.id, { stopReason: 'end_turn' });
		return;
	}
	if (prompt.startsWith('emit:')) {
		void runSteps(message, sessionId, JSON.parse(prompt.slice('emit:'.length)));
		return;
	}
	if (prompt.startsWith('title-after:')) {
		text(sessionId, 'done');
		reply(message.id, { stopReason: 'end_turn' });
		const title = prompt.slice('title-after:'.length);
		setTimeout(() => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'session_info_update', title } } }), 50);
		return;
	}
	if (prompt === 'think') {
		thought(sessionId, 'pondering');
		text(sessionId, 'hello');
		reply(message.id, { stopReason: 'end_turn', _meta: { quota: { token_count: { inputTokens: 3, outputTokens: 2, reasoningOutputTokens: 7 } } } });
		return;
	}
	if (prompt.startsWith('env:')) {
		text(sessionId, process.env[prompt.slice(4)] ?? 'unset');
	} else if (prompt === 'count') {
		text(sessionId, `new:${newRequests}`);
	} else if (prompt === 'meta') {
		text(sessionId, JSON.stringify(lastForkMeta ?? null));
	} else if (prompt === 'deleted') {
		text(sessionId, JSON.stringify(deletedSessions));
	} else {
		text(sessionId, 'hello');
	}
	reply(message.id, {
		stopReason: 'end_turn',
		_meta: { quota: { token_count: { inputTokens: 3, outputTokens: 2 } } },
	});
}

/** Answers a new session, with the model and effort options every session reports. */
function openSession(message) {
	newRequests++;
	if (mode === 'auth-required' || (mode === 'key-auth' && !authenticated)) {
		fail(message.id, -32000, 'Authentication required');
		return;
	}
	const sessionId = `s${++sessions}`;
	knownSessions.add(sessionId);
	sessionMcpServers.set(sessionId, message.params.mcpServers || []);
	reply(message.id, { sessionId, configOptions });
}

readline.createInterface({ input: process.stdin }).on('line', line => {
	const message = JSON.parse(line);

	if (message.method === 'initialize') {
		reply(message.id, {
			protocolVersion: 1,
			authMethods: [{ id: 'mock-login', name: 'Mock login' }],
			agentInfo: { name: 'mock-acp-agent', title: 'Mock agent', version: '0.0.0' },
			...(mode.startsWith('fork') ? { agentCapabilities: { sessionCapabilities: { fork: {}, delete: {} } } } : {}),
		});
	} else if (message.method === 'authenticate') {
		if (message.params.methodId === 'mock-login' && (mode !== 'key-auth' || process.env.MOCK_API_KEY === 'fixture-key')) { authenticated = true; reply(message.id, {}); }
		else { fail(message.id, -32602, 'Unknown authentication method'); }
	} else if (message.method === 'session/new') {
		// A test can hold a new session open, as an agent that is slow to start does.
		setTimeout(() => openSession(message), Number(process.env.MOCK_ACP_NEW_DELAY_MS || 0));
	} else if (message.method === 'session/resume') {
		if (mode === 'no-resume') {
			fail(message.id, -32602, `Session ${message.params.sessionId} cannot be resumed`);
			return;
		}
		knownSessions.add(message.params.sessionId);
		reply(message.id, { configOptions });
	} else if (message.method === 'session/fork') {
		lastForkMeta = message.params._meta;
		if (mode === 'fork-empty') {
			reply(message.id, {});
		} else if (mode === 'fork-same') {
			reply(message.id, { sessionId: message.params.sessionId, configOptions });
		} else {
			const sessionId = `f${++sessions}`;
			knownSessions.add(sessionId);
			reply(message.id, { sessionId, configOptions });
		}
	} else if (message.method === 'session/delete') {
		deletedSessions.push(message.params.sessionId);
		reply(message.id, {});
	} else if (message.method === 'session/set_config_option') {
		reply(message.id, { configOptions });
	} else if (message.method === 'session/close') {
		knownSessions.delete(message.params.sessionId);
		reply(message.id, {});
	} else if (message.method === 'session/prompt') {
		handlePrompt(message);
	} else if (message.method === 'session/cancel') {
		const promptId = slowPrompts.get(message.params.sessionId);
		if (promptId !== undefined) {
			slowPrompts.delete(message.params.sessionId);
			reply(promptId, { stopReason: 'cancelled' });
		}
	} else if (message.method === 'account/rateLimits/read' && mode === 'usage') {
		reply(message.id, {
			primary: { usedPercent: 42, windowMinutes: 300, resetsAt: 1_800_000_000 },
			secondary: { usedPercent: 7, windowMinutes: 10080, resetsAt: 1_800_500_000 },
		});
	} else if (message.id !== undefined && awaitingPermission.has(message.id)) {
		const waiting = awaitingPermission.get(message.id);
		awaitingPermission.delete(message.id);
		text(waiting.sessionId, `permission:${JSON.stringify(message.result.outcome)}`);
		reply(waiting.promptId, { stopReason: 'end_turn' });
	} else if (message.id !== undefined && message.method) {
		fail(message.id, -32601, `Method not found: ${message.method}`);
	}
});
