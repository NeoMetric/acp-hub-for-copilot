/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ActionEnvelope, Reducers, StateAction } from './protocol';

export type ChannelKind = 'root' | 'session' | 'chat' | 'terminal';

interface Channel {
	kind: ChannelKind;
	state: unknown;
}

type Origin = ActionEnvelope['origin'];

/** The state of every channel, with the numbered actions that changed it. */
export class ChannelStore {
	private readonly channels = new Map<string, Channel>();
	private readonly buffer: ActionEnvelope[] = [];
	private readonly listeners = new Set<(envelope: ActionEnvelope) => void>();
	private seq = 0;

	constructor(
		private readonly reducers: Reducers,
		private readonly replayLimit = 2000,
		private readonly log?: (message: string) => void
	) { }

	get serverSeq(): number {
		return this.seq;
	}

	create(uri: string, kind: ChannelKind, state: unknown): void {
		this.channels.set(uri, { kind, state });
	}

	delete(uri: string): void {
		this.channels.delete(uri);
	}

	has(uri: string): boolean {
		return this.channels.has(uri);
	}

	state<T>(uri: string): T | undefined {
		return this.channels.get(uri)?.state as T | undefined;
	}

	kindOf(uri: string): ChannelKind | undefined {
		return this.channels.get(uri)?.kind;
	}

	apply(uri: string, action: StateAction, origin?: Origin): ActionEnvelope {
		const channel = this.channels.get(uri);
		if (!channel) {
			throw new Error(`No channel ${uri}`);
		}
		const reduce = this.reducers[channel.kind] as (state: unknown, action: never, log?: (message: string) => void) => unknown;
		channel.state = reduce(channel.state, action as never, this.log);
		return this.record({ channel: uri, action, serverSeq: ++this.seq, origin });
	}

	/** Changes a channel's state without an action, for a field the protocol announces only on another channel. */
	update<T>(uri: string, change: (state: T) => T): void {
		const channel = this.channels.get(uri);
		if (channel) {
			channel.state = change(channel.state as T);
		}
	}

	reject(uri: string, action: StateAction, origin: Origin, reason: string): ActionEnvelope {
		return this.record({ channel: uri, action, serverSeq: ++this.seq, origin, rejectionReason: reason });
	}

	/** The envelopes after `seq` on the given channels; `undefined` when `seq` predates the buffer. */
	actionsAfter(seq: number, channels: ReadonlySet<string>): ActionEnvelope[] | undefined {
		const oldest = this.buffer.length > 0 ? this.buffer[0].serverSeq : this.seq + 1;
		if (seq < oldest - 1) {
			return undefined;
		}
		return this.buffer.filter(envelope => envelope.serverSeq > seq && channels.has(envelope.channel));
	}

	snapshot(uri: string): { resource: string; state: unknown; fromSeq: number } {
		return { resource: uri, state: this.state(uri), fromSeq: this.seq };
	}

	onEnvelope(listener: (envelope: ActionEnvelope) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private record(envelope: ActionEnvelope): ActionEnvelope {
		this.buffer.push(envelope);
		if (this.buffer.length > this.replayLimit) {
			this.buffer.splice(0, this.buffer.length - this.replayLimit);
		}
		for (const listener of this.listeners) {
			listener(envelope);
		}
		return envelope;
	}
}
