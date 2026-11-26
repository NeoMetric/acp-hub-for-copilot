import { createHash } from 'node:crypto';
import { layerHeaders } from '../../core/provider';
import { validateHeader } from '../../core/providerRecords';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === 'string' && value ? value : undefined;
}

function textOfContent(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (!Array.isArray(content)) {
		return '';
	}
	return content
		.map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
		.join('');
}

function firstUserText(messages: unknown): string {
	if (!Array.isArray(messages)) {
		return '';
	}
	const first = messages.find(message => isRecord(message) && message.role === 'user');
	return isRecord(first) ? textOfContent(first.content) : '';
}

export function conversationIdOf(input: { header?: string; acp?: Record<string, unknown>; providerId: string; messages: unknown }): string {
	const given = nonEmptyString(input.header) ?? nonEmptyString(input.acp?.chatId) ?? nonEmptyString(input.acp?.sessionKey);
	if (given) {
		return given;
	}
	const digest = createHash('sha256').update(`${input.providerId}\n${firstUserText(input.messages)}`).digest('hex');
	return `acp-${digest.slice(0, 32)}`;
}

/** The system prompt the client sent in `acp`, or undefined when it sent none. An empty sections list counts as absent. */
function systemTextOf(acp: unknown): string | undefined {
	if (!isRecord(acp)) {
		return undefined;
	}
	const sections = isRecord(acp.systemPrompt) && Array.isArray(acp.systemPrompt.sections) ? acp.systemPrompt.sections : [];
	const texts = sections
		.map(section => (isRecord(section) ? nonEmptyString(section.text) : undefined))
		.filter((text): text is string => text !== undefined);
	if (texts.length > 0) {
		return texts.join('\n\n');
	}
	return nonEmptyString(acp.systemGuidance);
}

export function upstreamBodyOf(body: Record<string, unknown>, model: string): Record<string, unknown> {
	const { acp, ...rest } = body;
	const out: Record<string, unknown> = { ...rest, model };
	const system = systemTextOf(acp);
	if (system !== undefined && Array.isArray(out.messages)) {
		const others = out.messages.filter(message => !(isRecord(message) && message.role === 'system'));
		out.messages = [{ role: 'system', content: system }, ...others];
	}
	if (out.stream === true) {
		out.stream_options = { ...(isRecord(out.stream_options) ? out.stream_options : {}), include_usage: true };
	}
	return out;
}

export function upstreamHeadersOf(input: { key: string; stream: boolean; version: string; adapterHeaders: Record<string, string>; extra: Record<string, string> }): Record<string, string> {
	const hub: Record<string, string> = {
		Authorization: `Bearer ${input.key}`,
		'Content-Type': 'application/json',
		Accept: input.stream ? 'text/event-stream' : 'application/json',
		'User-Agent': `acp-hub/${input.version}`,
	};
	const allowed = Object.fromEntries(Object.entries(input.extra).filter(([name, value]) => validateHeader(name, value) === undefined));
	return layerHeaders(layerHeaders(hub, input.adapterHeaders), allowed);
}
/** The text with every occurrence of the key replaced, so a key never reaches a log or an error message. */
export function redactKey(text: string, key: string | undefined): string {
	return key ? text.split(key).join('***') : text;
}
