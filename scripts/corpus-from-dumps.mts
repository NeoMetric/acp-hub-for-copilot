// Turns the request dumps and the server log of a capture into a fixture of the corpus test
// (test/unit/engine/equivalence/corpus.test.ts). Every text, input, result and path becomes a
// placeholder: equal values get the same one, so the server matches the chats as it did live.
//
// Run: npm run corpus -- --name <fixture> --since <ISO time> --until <ISO time>
//      [--agent claude] [--dumps <folder>] [--log <server.log>]
// Capture first with the agent's `dumpRequests` setting on; the dumps land in
// ~/.acp-hub/accounts/<agent>/requests and the log in ~/.acp-hub/server.log.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { decisionOf } from '../test/unit/engine/equivalence/corpus.ts';
import type { Corpus, CorpusEntry, CorpusMessage, CorpusPart, CorpusReply, CorpusRequest } from '../test/unit/engine/equivalence/corpus.ts';

interface RawPart { type: string; text?: string; callId?: string; name?: string; content?: unknown; isError?: boolean; mimeType?: string; data?: unknown }
interface RawMessage { role: CorpusMessage['role']; parts: RawPart[] }
interface RawRequest { chatId: string; cwd: string; messages: RawMessage[]; tools: Array<{ name: string }>; model?: string; effort?: string; systemPrompt?: Array<{ id: string; text: string; label?: string; kind?: 'fixed' | 'chat' }>; instructions?: string; transientTail?: number }

const KNOWN_FIELDS = new Set(['chatId', 'cwd', 'messages', 'tools', 'model', 'effort', 'systemPrompt', 'instructions', 'transientTail']);
const HUB_CALL = /^acp-hub-/;

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
	args.set(process.argv[index].replace(/^--/, ''), process.argv[index + 1]);
}
const name = args.get('name');
const since = Date.parse(args.get('since') ?? '');
const until = Date.parse(args.get('until') ?? '');
if (!name || Number.isNaN(since) || Number.isNaN(until)) {
	console.error('Usage: npm run corpus -- --name <fixture> --since <ISO time> --until <ISO time> [--agent claude] [--dumps <folder>] [--log <file>]');
	process.exit(1);
}
const agent = args.get('agent') ?? 'claude';
const hub = join(homedir(), '.acp-hub');
const dumps = args.get('dumps') ?? join(hub, 'accounts', agent, 'requests');
const logs = args.get('log') ? [args.get('log')!] : [join(hub, 'server.log.old'), join(hub, 'server.log')].filter(existsSync);

/** `2026-11-30T06-08-15-676Z-...json` is the time the server wrote the dump. */
function timeOf(file: string): number {
	const match = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/.exec(file);
	return match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : Number.NaN;
}

const files = readdirSync(dumps).filter(file => file.endsWith('.json') && timeOf(file) >= since && timeOf(file) < until).sort();
const requests = files.map(file => {
	const request = JSON.parse(readFileSync(join(dumps, file), 'utf8')) as RawRequest;
	const unknown = Object.keys(request).filter(key => !KNOWN_FIELDS.has(key));
	if (unknown.length > 0) {
		throw new Error(`${file} has field(s) this script does not anonymise yet: ${unknown.join(', ')}`);
	}
	return { file, request };
});

// The lines the agent's scope logged between writing one dump and the next.
const segments = new Map<string, string[]>();
let current: string[] | undefined;
for (const log of logs) {
	for (const line of readFileSync(log, 'utf8').split(/\r?\n/)) {
		if (!line.includes(`[${agent}]`)) {
			continue;
		}
		const written = /Request written to (.+\.json)$/.exec(line);
		if (written) {
			current = [];
			segments.set(basename(written[1]), current);
		} else {
			current?.push(line);
		}
	}
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The first later request that kept what the agent answered request `index` with; a resend of the same request ends the search. */
function replyMessageOf(index: number): RawMessage | undefined {
	const { messages } = requests[index].request;
	for (const later of requests.slice(index + 1)) {
		const next = later.request.messages;
		if (same(next, messages)) {
			return undefined;
		}
		const agrees = next.length > messages.length && messages.every((message, at) => message.role === 'system' ? next[at].role === 'system' : same(next[at], message));
		if (agrees && next[messages.length].role === 'assistant') {
			const reply = next[messages.length];
			// A call of the client's own is not a reply of the server's.
			return reply.parts.every(part => part.type !== 'tool-call' || HUB_CALL.test(part.callId ?? '')) ? reply : undefined;
		}
	}
	return undefined;
}

const replies = requests.map((_, index) => replyMessageOf(index));

// A chat whose first request holds replies from before the capture cannot be replayed.
const kept = new Set<string>();
const dropped = new Set<string>();
requests.forEach(({ request }, index) => {
	if (kept.has(request.chatId) || dropped.has(request.chatId)) {
		return;
	}
	const known = new Set(replies.slice(0, index).flatMap(reply => reply ? [JSON.stringify(reply)] : []));
	const replayable = request.messages.every(message => message.role !== 'assistant' || known.has(JSON.stringify(message)));
	(replayable ? kept : dropped).add(request.chatId);
});

const placeholders = new Map<string, Map<string, string>>();
function placeholder(kind: string, value: string): string {
	let map = placeholders.get(kind);
	if (!map) {
		map = new Map();
		placeholders.set(kind, map);
	}
	let found = map.get(value);
	if (!found) {
		found = `${kind}-${map.size + 1}`;
		map.set(value, found);
	}
	return found;
}

function textOf(role: CorpusMessage['role'], text: string): string {
	if (text === '') {
		return '';
	}
	// The server knows a reply by its text without white space.
	return role === 'assistant' ? placeholder('reply', text.replace(/\s+/g, '')) : placeholder(role, text);
}

function partOf(role: CorpusMessage['role'], part: RawPart): CorpusPart {
	switch (part.type) {
		case 'text':
			return { type: 'text', text: textOf(role, part.text ?? '') };
		case 'image':
			return { type: 'image', mimeType: part.mimeType ?? '', data: placeholder('image', JSON.stringify(part.data)) };
		case 'tool-call':
			return { type: 'tool-call', callId: part.callId!, name: part.name! };
		case 'tool-result':
			return { type: 'tool-result', callId: part.callId!, content: placeholder('result', JSON.stringify(part.content)), ...(part.isError ? { isError: true } : {}) };
		default:
			throw new Error(`a part of type ${part.type} is not anonymised yet`);
	}
}

function requestOf(request: RawRequest): CorpusRequest {
	return {
		chatId: placeholder('chat', request.chatId),
		cwd: request.cwd ? '/work' : '',
		messages: request.messages.map(message => ({ role: message.role, parts: message.parts.map(part => partOf(message.role, part)) })),
		tools: request.tools.map(tool => tool.name),
		...(request.model === undefined ? {} : { model: request.model }),
		...(request.effort === undefined ? {} : { effort: request.effort }),
		...(request.systemPrompt === undefined ? {} : {
			systemPrompt: request.systemPrompt.map(section => ({
				id: section.id,
				text: placeholder('section', section.text),
				...(section.label === undefined ? {} : { label: placeholder('label', section.label) }),
				...(section.kind === undefined ? {} : { kind: section.kind }),
			})),
		}),
		...(request.instructions === undefined ? {} : { instructions: placeholder('instructions', request.instructions) }),
		...(request.transientTail === undefined ? {} : { transientTail: request.transientTail }),
	};
}

function replyOf(message: RawMessage | undefined): CorpusReply | null {
	if (!message) {
		return null;
	}
	const text = message.parts.flatMap(part => part.type === 'text' ? [part.text ?? ''] : []).join('');
	const calls = message.parts.flatMap(part => part.type === 'tool-call' ? [{ callId: part.callId!, name: part.name! }] : []);
	return { ...(text ? { text: textOf('assistant', text) } : {}), ...(calls.length > 0 ? { calls } : {}) };
}

const entries: CorpusEntry[] = [];
requests.forEach(({ file, request }, index) => {
	if (!kept.has(request.chatId)) {
		return;
	}
	const lines = segments.get(file);
	if (!lines) {
		throw new Error(`the log has no lines for ${file}; pass the log of the capture with --log`);
	}
	entries.push({ at: file.slice(11, 23), request: requestOf(request), reply: replyOf(replies[index]), decision: decisionOf(lines) });
});

const corpus: Corpus = { agent, entries };
const folder = join('test', 'fixtures', 'corpus');
mkdirSync(folder, { recursive: true });
const target = join(folder, `${name}.json`);
// One entry per line keeps the file small and its diffs readable.
writeFileSync(target, `{\n\t"agent": ${JSON.stringify(corpus.agent)},\n\t"entries": [\n${entries.map(entry => `\t\t${JSON.stringify(entry)}`).join(',\n')}\n\t]\n}\n`);

for (const entry of entries) {
	const reply = entry.reply === null ? 'dropped' : entry.reply.calls ? `${entry.reply.calls.length} call(s)` : 'text';
	console.log(`${entry.at}  ${entry.request.chatId.padEnd(7)}  ${String(entry.request.messages.length).padStart(3)} message(s)  ${entry.decision.padEnd(9)}  reply: ${reply}`);
}
if (dropped.size > 0) {
	console.log(`Left out ${dropped.size} chat(s) that started before the capture.`);
}
console.log(`Wrote ${entries.length} request(s) to ${target}.`);
