export class SseLineReader {
	private buffer = '';

	push(chunk: string): string[] {
		this.buffer += chunk;
		const lines: string[] = [];
		let start = 0;
		for (let end = this.buffer.indexOf('\n', start); end !== -1; end = this.buffer.indexOf('\n', start)) {
			const raw = this.buffer.slice(start, end);
			lines.push(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
			start = end + 1;
		}
		// A trailing `\r` stays in the buffer: its `\n` may arrive in the next chunk.
		this.buffer = this.buffer.slice(start);
		return lines;
	}

	end(): string[] {
		const rest = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
		this.buffer = '';
		return rest ? [rest] : [];
	}
}

export interface ChunkResult {
	readonly line: string | undefined;
	readonly usage?: unknown;
}

const DATA_PREFIX = 'data:';

export function rewriteDataLine(line: string, publicModel: string, keepUsageChunk: boolean): ChunkResult {
	if (!line.startsWith(DATA_PREFIX)) {
		return { line };
	}
	const payload = line.slice(DATA_PREFIX.length).trim();
	if (!payload || payload === '[DONE]') {
		return { line };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch {
		return { line };
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return { line };
	}
	const chunk = parsed as Record<string, unknown>;
	const usage = chunk.usage ?? undefined;
	const usageOnly = usage !== undefined && Array.isArray(chunk.choices) && chunk.choices.length === 0;
	if (usageOnly && !keepUsageChunk) {
		return { line: undefined, usage };
	}
	const rewritten = 'model' in chunk ? { ...chunk, model: publicModel } : chunk;
	const result = `${DATA_PREFIX} ${JSON.stringify(rewritten)}`;
	return usage === undefined ? { line: result } : { line: result, usage };
}

export function rewriteReply(reply: unknown, publicModel: string): { reply: unknown; usage?: unknown } {
	if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
		return { reply };
	}
	const body = reply as Record<string, unknown>;
	const rewritten = 'model' in body ? { ...body, model: publicModel } : body;
	const usage = body.usage ?? undefined;
	return usage === undefined ? { reply: rewritten } : { reply: rewritten, usage };
}
