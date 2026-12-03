/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import type { AgentAdapter } from '../../core/adapter';
import { findEffortOption, findModelOption } from '../../core/models';
import { BUILT_IN_PRESETS, presetsOf } from '../../core/presets';
import { registryAgentOf } from '../../core/registry';
import { RUN_CLOSED_CODE, type RunClientToolWire, type RunContentBlockWire, type RunCreatedWire, type RunCreateWire, type RunEventWire, type RunLogWire, type RunOptionsWire, type RunPermissionOptionWire, type RunPromptWire, type RunReplyWire } from '../../hosts/http/wire';
import { AdapterNotInstalledError, type CreateSessionOptions, type PermissionAnswer, type PermissionAsk } from '../acp/agentClient';
import type { CancellationToken } from '../acp/emitter';
import type { AcpConfigOption, AcpContentBlock, AgentSession } from '../acp/protocol';
import { bridgeServer, openingPromptOf, type AgentApi, type BridgeEndpoint, type ToolBridge } from './agentApi';
import type { RunAgent } from './nativeAgents';
import type { Part, ToolDef, ToolResult } from '../model/chat';
import type { Log } from '../ports/host';
import { permissionDetailOf, permissionKindOf } from './permissionKind';
import { NUDGE_NOTICE, NUDGE_TEXT, shouldNudge, TASK_COMPLETE, TASK_COMPLETE_TOOL } from './autopilot';
import { DEFAULT_HANDOFF_OPTIONS, type HandoffOptions } from './handoffOptions';
import { agentToolNameOf, clientToolOf, isCatalogCall, isHubCall } from './clientToolCalls';
import { EditTracker, readEditable } from './editTracker';
import type { RunLogStore } from './runLog';
import { MAX_SUBAGENT_DEPTH, noticeOf, SubagentService, type ParentProfile } from './SubagentService';
import { HubToolGroups, type HubToolCall, type HubToolGroup } from './hubToolGroups';
import { SUBAGENT_TOOL_NAMES, subagentToolsOf, type SubagentModel } from './subagentTools';
import { DEFAULT_POLICY, type ApprovalLevel, type TurnPolicy } from './turnPolicy';

/** The agent a run is for, as the model id and account name it. */
export interface RunTarget {
	readonly agent: RunAgent;
	/** The model value the agent itself knows. */
	readonly agentModel: string;
	/** The key of the account the model belongs to. */
	readonly key: string;
}

export interface RunServiceDeps {
	resolve(model: string, account?: string): RunTarget | { readonly error: string };
	readonly bridge: ToolBridge;
	readonly store: RunLogStore;
	readonly log: Log;
	allTargets(): ReadonlyArray<{ readonly key: string; readonly displayName: string; readonly adapter: AgentAdapter }>;
	/** The clock the idle limit reads; tests replace it. */
	now?(): number;
	/** How long a run may go without a turn before it is closed; RUN_IDLE_MS when absent. */
	readonly idleMs?: number;
	/** The models a subagent may run on, for the description of the `task` tool. */
	models?(): ReadonlyArray<SubagentModel>;
	/** How much of an earlier conversation a chat hands to the agent it switches to; the defaults when absent. */
	handoffOptions?(): HandoffOptions;
	/** The ids of the hub tool groups an account switched off; none when absent. A required group is offered regardless. */
	hubGroupsOff?(accountKey: string): readonly string[];
}

/** How a run is opened beyond what a client sends: the run it is a child of, and what the child is told. */
export interface RunOpenOptions {
	readonly parentId?: string;
	readonly depth?: number;
	readonly reasoningEffort?: string;
	/** Local plugin folders the agent may load natively. */
	readonly plugins?: readonly string[];
	/** An agent session to continue; if the agent cannot resume it, a fresh one opens and `onFresh` is called. */
	readonly resume?: { readonly sessionId: string; readonly onFresh?: () => void };
}

/** A run with no turn for this long is closed. */
export const RUN_IDLE_MS = 30 * 60_000;

/** How often idle runs are looked for. */
const SWEEP_MS = 60_000;

/** A request the client can fix by changing it (400), name something that is not there (404), or retry later (409). */
export class RunError extends Error {

	constructor(message: string, readonly status: 400 | 404 | 409, readonly code?: typeof RUN_CLOSED_CODE) {
		super(message);
		this.name = 'RunError';
	}
}

const CLIENT_WENT_AWAY = 'The client went away.';
const RUN_CLOSED = 'This run is closed; continue in a new run.';

/** What a request that waits on the client is settled with when no answer will come. */
interface Abandoned {
	readonly abandoned: string;
}

interface PendingRequest {
	readonly kind: 'permission' | 'client_tool_call';
	settle(answer: RunReplyWire | Abandoned): void;
}

/** The token a turn is cancelled through. */
class TurnCancellation implements CancellationToken {

	private readonly listeners = new Set<() => unknown>();
	private requested = false;

	get isCancellationRequested(): boolean {
		return this.requested;
	}

	onCancellationRequested(listener: () => unknown): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => { this.listeners.delete(listener); } };
	}

	cancel(): void {
		if (!this.requested) {
			this.requested = true;
			for (const listener of [...this.listeners]) {
				listener();
			}
		}
	}
}

interface Turn {
	readonly number: number;
	readonly runId: string;
	readonly emit: (event: RunEventWire) => void;
	readonly pending: Map<string, PendingRequest>;
	readonly cancellation: TurnCancellation;
	readonly policy: TurnPolicy;
	/** The client tool each tool call of the turn is for, by tool call id; `undefined` for the agent's own. */
	readonly clientTools: Map<string, string | undefined>;
	/** The hub tool each tool call of the turn is for, by tool call id; `undefined` for any other. */
	readonly hubTools: Map<string, string | undefined>;
	readonly edits: EditTracker;
	/** What the turn's tool calls have shown so far, by tool call id: the latest non-empty `kind`, `locations`, `rawInput` and `content`. */
	readonly calls: Map<string, Record<string, unknown>>;
	/** The name of the tool each tool call of the turn is for, by tool call id. */
	readonly toolNames: Map<string, string>;
	/** The tool calls a hub tool call of the turn was matched to. */
	readonly matched: Set<string>;
	/** The tool call each tool call of a native subagent belongs to, by tool call id. */
	readonly parents: Map<string, string>;
	/** What each tool call that starts a subagent is known to be, by tool call id. */
	readonly subagents: Map<string, { name?: string; model?: string; reasoningEffort?: string; task?: string }>;
	/** Whether the agent called `task_complete` in this turn. */
	completed: boolean;
	/** How many nudges Autopilot has sent in this turn. */
	nudges: number;
	/** How many tool calls the turn has sent on. */
	toolCalls: number;
	/** The tool calls whose updates were sent on; a later update of one is sent whatever the call turns out to be. */
	readonly shown: Set<string>;
}

interface Run {
	readonly id: string;
	readonly target: RunTarget;
	readonly account: string | undefined;
	readonly cwd: string;
	readonly agent: AgentApi;
	readonly session: AgentSession;
	readonly endpoint: BridgeEndpoint;
	readonly changes: { dispose(): void };
	/** Lets the agent process go idle; safe to call twice. */
	readonly release: () => void;
	/** What the run was opened with, which a child it starts inherits. */
	readonly preset: string;
	readonly clientTools: RunClientToolWire[];
	readonly instructions: RunCreateWire['instructions'];
	readonly depth: number;
	/** The run this one is a child of. */
	readonly parentId: string | undefined;
	/** The names of the client tools the run offers. */
	readonly clientToolNames: readonly string[];
	/** The group of each of the hub's own tools the run offers, by tool name; fixed when the run opens. */
	readonly hubGroupOf: ReadonlyMap<string, HubToolGroup>;
	/** The names of the hub's own tools the run offers. */
	readonly hubToolNames: readonly string[];
	/** How the agent names a tool of an MCP server, with `{server}` and `{tool}`. */
	readonly toolTemplate: string | undefined;
	/** The arguments the agent adds to the input it shows of an MCP tool call. */
	readonly toolInputExtras: readonly string[];
	/** The model id the client named, which a later prompt may change. */
	model: string;
	agentModel: string;
	/** The approval level the agent's session was last put in. */
	appliedApproval?: ApprovalLevel;
	turns: number;
	requests: number;
	turn: Turn | undefined;
	/** Set when the agent process changed under the run, which ends its session. */
	changed: boolean;
	/** Set once the run was closed, so every later prompt is refused. */
	closed: boolean;
	/** When the run was opened or last finished a turn. */
	lastActive: number;
}

/**
 * The agent runs use case: a session a client drives turn by turn. It forwards the session's
 * updates, permission requests and tool calls as neutral events, asks the client for what the
 * agent waits on, and stores what happened. It reads a client tool's category and nothing else
 * about it.
 */
export class RunService {

	private readonly runs = new Map<string, Run>();
	private readonly sweeper: NodeJS.Timeout;
	private readonly idleWaiters: Array<{ readonly agentKey: string; readonly resolve: () => void }> = [];
	private readonly titleListeners = new Set<(runId: string, title: string) => void>();
	/** The subagent tools of every run, served for the runs they belong to. */
	readonly subagents: SubagentService;
	/** The groups of hub tools every run offers; Autopilot and Subagents are here from the start. */
	readonly hubGroups = new HubToolGroups();

	constructor(private readonly deps: RunServiceDeps) {
		this.subagents = new SubagentService({ runs: this, now: () => this.now(), log: deps.log });
		this.hubGroups.register({
			id: 'autopilot', label: 'Autopilot', required: true,
			names: [TASK_COMPLETE],
			toolsFor: () => [TASK_COMPLETE_TOOL],
			call: (_name, _input, call) => {
				const turn = this.runs.get(call.runId)?.turn;
				if (turn) {
					turn.completed = true;
				}
				return Promise.resolve({ content: [{ type: 'text', text: 'Marked complete.' }] });
			},
		});
		this.hubGroups.register({
			id: 'subagents', label: 'Subagents', required: true,
			names: SUBAGENT_TOOL_NAMES,
			toolsFor: offer => offer.depth < MAX_SUBAGENT_DEPTH
				? subagentToolsOf(offer.models, offer.nativeSubagents ? offer.models.filter(model => model.agent === offer.agentKey).map(model => model.id) : [])
				: [],
			call: (name, input, call) => this.callSubagentTool(name, input, call),
		});
		this.sweeper = setInterval(() => { void this.sweep(); }, SWEEP_MS);
		this.sweeper.unref();
	}

	async create(input: RunCreateWire, options: RunOpenOptions = {}): Promise<RunCreatedWire> {
		const target = this.deps.resolve(input.model, input.account);
		if ('error' in target) {
			throw new RunError(target.error, 404);
		}
		const { agent: runAgent } = target;
		if (!runAgent.enabled) {
			throw new RunError(`The agent of model "${input.model}" is turned off or has no account; turn it on or add an account to use it.`, 404);
		}
		const adapter = runAgent.adapter;
		const depth = options.depth ?? 0;
		const models = this.deps.models?.() ?? [];
		const off = this.deps.hubGroupsOff?.(target.key) ?? [];
		const offer = { depth, agentKey: target.key, nativeSubagents: adapter.nativeSubagents === true, models };
		const hubTools: ToolDef[] = [];
		const hubGroupOf = new Map<string, HubToolGroup>();
		for (const group of this.hubGroups.list()) {
			if (group.required || !off.includes(group.id)) {
				for (const tool of group.toolsFor(offer)) {
					hubTools.push(tool);
					hubGroupOf.set(tool.name, group);
				}
			}
		}
		// A hub tool wins over a client tool of the same name.
		const clientDefs = input.clientTools.map(toolDefOf).filter(tool => !hubTools.some(hub => hub.name === tool.name));
		const tools = [...hubTools, ...clientDefs];

		// Held before the process starts, which is when its idle timer is armed.
		const release = runAgent.retain();
		let agent: AgentApi;
		let endpoint: BridgeEndpoint;
		const id = randomUUID();
		let run: Run | undefined;
		try {
			agent = await runAgent.client();
			endpoint = await this.deps.bridge.registerSession(tools, (name, toolInput, signal) => {
				const group = run?.hubGroupOf.get(name);
				return run && group ? this.callHubTool(run, group, name, toolInput, signal) : this.callClientTool(run, name, toolInput, signal);
			}, {
				maxResultChars: adapter.maxToolResultChars,
				toolPresentation: adapter.toolPresentation?.(runAgent.settings ?? {}),
			});
		} catch (error) {
			release();
			throw error instanceof AdapterNotInstalledError ? new RunError(error.message, 404) : error;
		}
		let changes: { dispose(): void } | undefined;
		let opened: AgentSession | undefined;
		try {
			const sessionOptions: CreateSessionOptions = {
				cwd: input.cwd,
				mcpServers: [bridgeServer(endpoint)],
				model: target.agentModel,
				builtInTools: undefined,
				replaceSystemPrompt: false,
				systemPromptAppend: openingPromptOf(input.instructions),
				plugins: options.plugins,
			};
			let session: AgentSession | undefined;
			if (options.resume) {
				try {
					session = await agent.resumeSession(options.resume.sessionId, sessionOptions);
				} catch (error) {
					this.deps.log(`Could not resume agent session ${options.resume.sessionId} (${error instanceof Error ? error.message : String(error)}); opening a fresh one.`, 'debug');
				}
			}
			if (!session) {
				session = await agent.createSession(sessionOptions);
				options.resume?.onFresh?.();
			}
			opened = session;
			// A child names its model itself, so a model the agent does not offer is refused rather than left to the session's own.
			const offered = options.parentId === undefined ? undefined : findModelOption(session.configOptions);
			if (offered && choiceValuesOf(offered).length > 0 && !choiceValuesOf(offered).includes(target.agentModel)) {
				throw new RunError(`The agent offers no model "${input.model}".`, 400);
			}
			await this.applyModel(agent, session, target.agentModel);
			if (options.reasoningEffort !== undefined) {
				await this.applyEffort(agent, session, adapter, options.reasoningEffort);
			}
			const created: Run = {
				id, target, account: input.account, cwd: input.cwd, agent, session, endpoint,
				changes: { dispose: () => changes?.dispose() },
				release,
				preset: input.preset, clientTools: input.clientTools, instructions: input.instructions, depth, parentId: options.parentId,
				clientToolNames: clientDefs.map(tool => tool.name),
				hubGroupOf,
				hubToolNames: hubTools.map(tool => tool.name),
				toolTemplate: registryAgentOf(target.key)?.mcpToolName,
				toolInputExtras: registryAgentOf(target.key)?.mcpToolInputExtras ?? [],
				model: input.model, agentModel: target.agentModel,
				turns: 0, requests: 0, turn: undefined, changed: false, closed: false, lastActive: this.now(),
			};
			const changed = agent.onDidChange(() => { created.changed = true; });
			const sessionId = session.sessionId;
			const titled = agent.onTitle?.((titledSession, title) => {
				if (titledSession === sessionId) {
					for (const listener of [...this.titleListeners]) {
						listener(id, title);
					}
				}
			});
			changes = { dispose: () => { changed.dispose(); titled?.(); } };
			run = created;
			this.deps.store.start({ runId: id, agent: target.key, model: input.model, preset: input.preset });
			this.runs.set(id, created);
			this.deps.log(`Run ${id} opened on ${target.key}, preset ${input.preset}, ${tools.length} client tool(s).`);
			return { runId: id, agent: target.key, model: input.model, preset: input.preset };
		} catch (error) {
			changes?.dispose();
			this.deps.bridge.unregisterSession(endpoint.token);
			release();
			if (opened) {
				await agent.closeSession(opened.sessionId).catch(() => undefined);
			}
			throw error;
		}
	}

	/** Reports every title the agent gives a run's session, whether or not a turn is running. */
	onTitle(listener: (runId: string, title: string) => void): () => void {
		this.titleListeners.add(listener);
		return () => { this.titleListeners.delete(listener); };
	}

	/** Starts one turn and streams its events to `emit`; settles when the turn has ended. */
	prompt(runId: string, input: RunPromptWire, emit: (event: RunEventWire) => void, signal: AbortSignal, policy?: TurnPolicy): Promise<void> {
		return this.begin(runId, input, emit, signal, policy)();
	}

	/**
	 * Reserves the run for a turn, which refuses a request that cannot run at once (an unknown run,
	 * a turn already running, a run that is lost, a model of another agent) before anything is sent.
	 * The returned function runs the turn; the caller must call it.
	 */
	begin(runId: string, input: RunPromptWire, emit: (event: RunEventWire) => void, signal: AbortSignal, policy?: TurnPolicy): () => Promise<void> {
		const run = this.runs.get(runId);
		if (!run) {
			throw new RunError('Unknown run.', 404);
		}
		if (run.turn) {
			throw new RunError('A turn is already running in this run.', 409);
		}
		if (run.closed || run.changed) {
			if (!run.closed) {
				void this.close(runId);
			}
			throw new RunError(RUN_CLOSED, 409, RUN_CLOSED_CODE);
		}
		if (input.model !== undefined && input.model !== run.model) {
			const target = this.deps.resolve(input.model, run.account);
			if ('error' in target) {
				throw new RunError(target.error, 400);
			}
			if (target.key !== run.target.key) {
				throw new RunError('Switching agents within a run comes later.', 400);
			}
		}
		const turn: Turn = { number: ++run.turns, runId: run.id, emit, pending: new Map(), cancellation: new TurnCancellation(), policy: policy ?? this.defaultPolicyOf(run), clientTools: new Map(), hubTools: new Map(), edits: new EditTracker(run.cwd, readEditable), calls: new Map(), toolNames: new Map(), matched: new Set(), parents: new Map(), subagents: new Map(), completed: false, nudges: 0, toolCalls: 0, shown: new Set() };
		run.turn = turn;
		return () => this.runTurn(run, turn, input, signal);
	}

	/** A child follows the approval level of its parent's running turn and never runs on its own; any other run asks. */
	private defaultPolicyOf(run: Run): TurnPolicy {
		const parentId = run.parentId;
		return parentId === undefined
			? DEFAULT_POLICY
			: { approval: () => this.runs.get(parentId)?.turn?.policy.approval() ?? 'manual', mode: () => 'interactive' };
	}

	/** Answers a request of the running turn; false when no such request is waiting. */
	reply(runId: string, reply: RunReplyWire): boolean {
		const pending = this.runs.get(runId)?.turn?.pending.get(reply.id);
		if (!pending || pending.kind !== ('permission' in reply ? 'permission' : 'client_tool_call')) {
			return false;
		}
		pending.settle(reply);
		return true;
	}

	/** Stops the running turn, if there is one; false for an unknown run. */
	cancel(runId: string): boolean {
		const run = this.runs.get(runId);
		if (!run) {
			return false;
		}
		if (run.turn) {
			this.stopTurn(run.turn, 'The turn was cancelled.');
		}
		return true;
	}

	/**
	 * Ends the running turn as a cancel does, lets go of the run's session and tools, and keeps
	 * its log; false for an unknown or an already closed run.
	 */
	async close(runId: string): Promise<boolean> {
		const run = this.runs.get(runId);
		if (!run || run.closed) {
			return false;
		}
		run.closed = true;
		if (run.turn) {
			this.stopTurn(run.turn, 'The run was closed.');
		}
		await this.subagents.closeChildren(runId);
		run.changes.dispose();
		this.deps.bridge.unregisterSession(run.endpoint.token);
		run.release();
		this.deps.log(`Run ${runId} closed.`);
		try {
			await run.agent.closeSession(run.session.sessionId);
		} catch (error) {
			this.deps.log(`Could not close the session of run ${runId}: ${error instanceof Error ? error.message : String(error)}`, 'debug');
		}
		return true;
	}

	/** Closes every run that has had no turn for the idle limit; a run with a turn in progress stays. */
	async sweep(): Promise<void> {
		const limit = this.deps.idleMs ?? RUN_IDLE_MS;
		const now = this.now();
		const idle = [...this.runs.values()].filter(run => !run.closed && !run.parentId && !run.turn && now - run.lastActive >= limit);
		await Promise.all(idle.map(run => this.close(run.id)));
	}

	read(runId: string): RunLogWire | undefined {
		return this.deps.store.read(runId);
	}

	options(): RunOptionsWire {
		return {
			presets: BUILT_IN_PRESETS.map(preset => ({ id: preset.id, name: preset.name })),
			agents: this.deps.allTargets().map(target => ({ key: target.key, displayName: target.displayName, presets: presetsOf(target.adapter) })),
		};
	}

	/** The saved models a run may use, by the id a run is created with. */
	models(): ReadonlyArray<SubagentModel> {
		return this.deps.models?.() ?? [];
	}

	handoffOptions(): HandoffOptions {
		return this.deps.handoffOptions?.() ?? DEFAULT_HANDOFF_OPTIONS;
	}

	/** The key of the agent a model belongs to, or `undefined` when no agent can be found for it. */
	agentKeyOf(model: string, account?: string): string | undefined {
		const target = this.deps.resolve(model, account);
		return 'error' in target ? undefined : target.key;
	}

	/** Resolves at once when no run of the agent has a turn in progress, else when the last such turn ends. */
	whenAgentIdle(agentKey: string): Promise<void> {
		if (!this.isBusy(agentKey)) {
			return Promise.resolve();
		}
		return new Promise(resolve => {
			this.idleWaiters.push({ agentKey, resolve });
		});
	}

	/** Whether a run of the agent has a turn in progress right now. */
	isAgentBusy(agentKey: string): boolean {
		return this.isBusy(agentKey);
	}

	private isBusy(agentKey: string): boolean {
		return [...this.runs.values()].some(run => run.turn !== undefined && run.target.key === agentKey);
	}

	private releaseIdleWaiters(): void {
		const waiting = this.idleWaiters.splice(0);
		for (const waiter of waiting) {
			if (this.isBusy(waiter.agentKey)) {
				this.idleWaiters.push(waiter);
			} else {
				waiter.resolve();
			}
		}
	}

	dispose(): void {
		clearInterval(this.sweeper);
		for (const run of this.runs.values()) {
			if (run.turn) {
				this.stopTurn(run.turn, CLIENT_WENT_AWAY);
			}
			if (!run.closed) {
				run.changes.dispose();
				this.deps.bridge.unregisterSession(run.endpoint.token);
				run.release();
			}
		}
		this.runs.clear();
		this.releaseIdleWaiters();
	}

	private async runTurn(run: Run, turn: Turn, input: RunPromptWire, signal: AbortSignal): Promise<void> {
		// The client leaving mid-turn ends the turn and answers what it left unanswered.
		const onAbort = (): void => this.stopTurn(turn, CLIENT_WENT_AWAY);
		signal.addEventListener('abort', onAbort, { once: true });
		try {
			this.record(run, turn, { type: 'prompt', prompt: input.prompt, ...(input.requestId === undefined ? {} : { requestId: input.requestId }) });
			if (signal.aborted) {
				return;
			}
			if (input.model !== undefined && input.model !== run.model) {
				await this.switchModel(run, input.model);
			}
			if (input.reasoningEffort !== undefined) {
				await this.applyEffort(run.agent, run.session, run.target.agent.adapter, input.reasoningEffort);
			}
			if (turn.cancellation.isCancellationRequested) {
				this.push(run, turn, { type: 'end', stopReason: 'cancelled' });
				return;
			}
			await this.applyApproval(run, turn.policy.approval());
			const callbacks = {
				onText: () => undefined,
				onUpdate: (update: unknown) => this.pushUpdate(run, turn, update as Record<string, unknown>),
				onPermission: (ask: PermissionAsk) => this.askPermission(run, turn, ask),
				token: turn.cancellation,
			};
			let { stopReason } = await run.agent.prompt(run.session.sessionId, input.prompt.map(blockOf), callbacks);
			// The turn stays open while a background child runs: the agent is told as each one finishes.
			const stopped = new AbortController();
			turn.cancellation.onCancellationRequested(() => stopped.abort());
			if (turn.cancellation.isCancellationRequested) {
				stopped.abort();
			}
			let callsAtFollowUp = turn.toolCalls;
			while (stopReason !== 'cancelled' && !stopped.signal.aborted) {
				const finished = await this.subagents.nextNotice(run.id, stopped.signal);
				let followUp: RunContentBlockWire[];
				if (finished) {
					followUp = [{ type: 'text', text: noticeOf(finished) }];
				} else if (!stopped.signal.aborted && shouldNudge({ mode: turn.policy.mode(), isChild: run.parentId !== undefined, completed: turn.completed, stopReason, nudges: turn.nudges, toolCallsSinceNudge: turn.toolCalls - callsAtFollowUp })) {
					this.push(run, turn, { type: 'notice', text: NUDGE_NOTICE });
					followUp = [{ type: 'text', text: NUDGE_TEXT }];
					turn.nudges++;
				} else {
					break;
				}
				callsAtFollowUp = turn.toolCalls;
				this.record(run, turn, { type: 'prompt', prompt: followUp });
				stopReason = (await run.agent.prompt(run.session.sessionId, followUp.map(blockOf), callbacks)).stopReason;
			}
			if (stopped.signal.aborted) {
				stopReason = 'cancelled';
			}
			// A child's last events come before the end of the turn.
			await this.subagents.stopChildren(run.id);
			this.push(run, turn, { type: 'end', stopReason });
		} catch (error) {
			this.push(run, turn, { type: 'error', message: error instanceof Error ? error.message : String(error) });
		} finally {
			signal.removeEventListener('abort', onAbort);
			await this.subagents.stopChildren(run.id);
			this.settleAll(turn, CLIENT_WENT_AWAY);
			run.turn = undefined;
			run.lastActive = this.now();
			this.releaseIdleWaiters();
		}
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** Cancels the agent's turn and answers every request it still waits on. */
	private stopTurn(turn: Turn, reason: string): void {
		turn.cancellation.cancel();
		void this.subagents.stopChildren(turn.runId);
		this.settleAll(turn, reason);
	}

	private settleAll(turn: Turn, reason: string): void {
		for (const pending of [...turn.pending.values()]) {
			pending.settle({ abandoned: reason });
		}
	}

	/** Sends a session update, labelled with the client tool its tool call is for, after the edits its completion reveals. */
	private pushUpdate(run: Run, turn: Turn, update: Record<string, unknown>): void {
		const clientTool = this.clientToolOfCall(run, turn, update);
		const hubTool = this.hubToolOfCall(run, turn, update);
		this.noteCall(run, turn, update);
		const callId = update.toolCallId;
		if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && typeof callId === 'string') {
			// The agent's call to finish is the hub's business; but a card already shown must be able to complete.
			if (hubTool === TASK_COMPLETE && !turn.shown.has(callId)) {
				return;
			}
			turn.shown.add(callId);
			if (update.sessionUpdate === 'tool_call') {
				turn.toolCalls++;
			}
		}
		try {
			for (const edit of turn.edits.observe(update)) {
				this.push(run, turn, { type: 'edit', edit });
			}
		} catch (error) {
			this.deps.log(`Could not read the edits of run ${run.id}: ${error instanceof Error ? error.message : String(error)}`, 'debug');
		}
		const { parentToolCallId, subagent } = this.nativeSubagentOfCall(run, turn, update);
		const toolName = typeof callId === 'string' ? turn.toolNames.get(callId) : undefined;
		this.push(run, turn, { type: 'update', update, ...(toolName === undefined ? {} : { toolName }), ...(clientTool === undefined ? {} : { clientTool }), ...(hubTool === undefined ? {} : { hubTool }), ...(parentToolCallId === undefined ? {} : { parentToolCallId }), ...(subagent === undefined ? {} : { subagent }) });
	}

	/**
	 * What the agent's own subagents add to a tool call: the call a child's tool call belongs to, and
	 * what a call that starts a subagent is. The first parent seen for a tool call id is kept, and what
	 * later updates say of the subagent is merged into what is known.
	 */
	private nativeSubagentOfCall(run: Run, turn: Turn, update: Record<string, unknown>): { parentToolCallId?: string; subagent?: { name?: string; model?: string; reasoningEffort?: string; task?: string } } {
		const parentToolCallId = typeof update.parentToolCallId === 'string' ? update.parentToolCallId : undefined;
		const id = update.toolCallId;
		if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') || typeof id !== 'string') {
			return { parentToolCallId };
		}
		const adapter = run.target.agent.adapter;
		if (!turn.parents.has(id)) {
			const parent = parentToolCallId ?? adapter.parentToolCallOf?.(update);
			if (parent !== undefined) {
				turn.parents.set(id, parent);
			}
		}
		const reported = update.subagent;
		const own = typeof reported === 'object' && reported !== null
			? {
				...('name' in reported && typeof reported.name === 'string' ? { name: reported.name } : {}),
				...('model' in reported && typeof reported.model === 'string' ? { model: reported.model } : {}),
				...('reasoningEffort' in reported && typeof reported.reasoningEffort === 'string' ? { reasoningEffort: reported.reasoningEffort } : {}),
				...('task' in reported && typeof reported.task === 'string' ? { task: reported.task } : {}),
			}
			: adapter.subagentOf?.(update, turn.toolNames.get(id));
		if (own) {
			turn.subagents.set(id, { ...turn.subagents.get(id), ...own });
		}
		return { parentToolCallId: turn.parents.get(id), subagent: turn.subagents.get(id) };
	}
	/** The tool call a permission request names, with each field it lacks taken from what the turn showed of it. */
	private withSeen(turn: Turn, toolCall: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
		const seen = typeof toolCall?.toolCallId === 'string' ? turn.calls.get(toolCall.toolCallId) : undefined;
		if (!toolCall || !seen) {
			return toolCall;
		}
		const merged = { ...toolCall };
		for (const field of SEEN_FIELDS) {
			if (isEmpty(merged[field]) && seen[field] !== undefined) {
				merged[field] = seen[field];
			}
		}
		return merged;
	}

	private noteCall(run: Run, turn: Turn, update: Record<string, unknown>): void {
		const id = update.toolCallId;
		if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') || typeof id !== 'string') {
			return;
		}
		const toolName = agentToolNameOf(run.target.agent.adapter, update);
		if (toolName !== undefined && !turn.toolNames.has(id)) {
			turn.toolNames.set(id, toolName);
		}
		const seen = turn.calls.get(id) ?? {};
		for (const field of SEEN_FIELDS) {
			if (!isEmpty(update[field])) {
				seen[field] = update[field];
			}
		}
		turn.calls.set(id, seen);
	}

	/** The first update of a tool call decides which client tool it is for; later ones reuse the answer. */
	private clientToolOfCall(run: Run, turn: Turn, update: Record<string, unknown>): string | undefined {
		const id = update.toolCallId;
		if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') || typeof id !== 'string') {
			return undefined;
		}
		if (!turn.clientTools.has(id)) {
			const toolName = agentToolNameOf(run.target.agent.adapter, update);
			const clientTool = clientToolOf(toolName, run.toolTemplate, run.clientToolNames, update.rawInput);
			// A catalog call names its tool in its input, which may arrive after the call: wait for it.
			if (clientTool !== undefined || update.rawInput !== undefined || !isCatalogCall(toolName, run.toolTemplate)) {
				turn.clientTools.set(id, clientTool);
			}
			return clientTool;
		}
		return turn.clientTools.get(id);
	}

	/** The first update of a tool call decides which of the hub's own tools it is for; later ones reuse the answer. */
	private hubToolOfCall(run: Run, turn: Turn, update: Record<string, unknown>): string | undefined {
		const id = update.toolCallId;
		if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') || typeof id !== 'string') {
			return undefined;
		}
		if (!turn.hubTools.has(id)) {
			const toolName = agentToolNameOf(run.target.agent.adapter, update);
			const hubTool = clientToolOf(toolName, run.toolTemplate, run.hubToolNames, update.rawInput);
			// A catalog call names its tool in its input, which may arrive after the call: wait for it.
			if (hubTool !== undefined || update.rawInput !== undefined || !isCatalogCall(toolName, run.toolTemplate)) {
				turn.hubTools.set(id, hubTool);
			}
			return hubTool;
		}
		return turn.hubTools.get(id);
	}

	/** Sends one event to the client and stores it. */
	private push(run: Run, turn: Turn, event: RunEventWire): void {
		this.record(run, turn, event);
		try {
			turn.emit(event);
		} catch (error) {
			this.deps.log(`Could not send an event of run ${run.id}: ${error instanceof Error ? error.message : String(error)}`, 'debug');
		}
	}

	private record(run: Run, turn: Turn, entry: { type: 'prompt'; prompt: RunContentBlockWire[]; requestId?: string } | RunEventWire): void {
		try {
			this.deps.store.append(run.id, { at: Date.now(), turn: turn.number, ...entry });
		} catch (error) {
			this.deps.log(`Could not store an event of run ${run.id}: ${error instanceof Error ? error.message : String(error)}`, 'warn');
		}
	}

	/** Waits for the client to answer a request the stream carries. */
	private ask(run: Run, turn: Turn, kind: PendingRequest['kind'], request: (id: string) => RunEventWire & { type: 'request' }, signal?: AbortSignal): Promise<RunReplyWire | Abandoned> {
		// A request that arrives once the turn was stopped has no client to answer it.
		if (turn.cancellation.isCancellationRequested) {
			return Promise.resolve({ abandoned: CLIENT_WENT_AWAY });
		}
		const id = `${run.id}:${++run.requests}`;
		return new Promise(resolve => {
			const abandon = (): void => turn.pending.get(id)?.settle({ abandoned: CLIENT_WENT_AWAY });
			turn.pending.set(id, {
				kind,
				settle: answer => {
					turn.pending.delete(id);
					signal?.removeEventListener('abort', abandon);
					resolve(answer);
				},
			});
			signal?.addEventListener('abort', abandon, { once: true });
			this.push(run, turn, request(id));
		});
	}

	private async askPermission(run: Run, turn: Turn, ask: PermissionAsk): Promise<PermissionAnswer> {
		const title = ask.toolCall?.title;
		const toolCallId = ask.toolCall?.toolCallId;
		// The agent may name the tool call only by its id, so what it showed earlier fills in the rest.
		const call = this.withSeen(turn, ask.toolCall);
		// The hub answers Allow all, and its own hidden completion tool at any level. allow_once comes first: allow_always
		// would be remembered by agents with no allow-all mode, so Manual would not ask again.
		// Without an allow option there is nothing to approve with, so the user decides as under Manual.
		const hubTool = typeof toolCallId === 'string' ? turn.hubTools.get(toolCallId) : undefined;
		const hidden = hubTool !== undefined && (hubTool === TASK_COMPLETE || run.hubGroupOf.get(hubTool)?.confirms?.includes(hubTool) === true);
		const allow = turn.policy.approval() === 'allowAll' || hidden
			? ask.options.find(option => option.kind === 'allow_once') ?? ask.options.find(option => option.kind === 'allow_always')
			: undefined;
		if (allow) {
			return { optionId: allow.optionId };
		}
		const answer = await this.ask(run, turn, 'permission', id => ({
			type: 'request',
			request: {
				kind: 'permission',
				id,
				title: typeof title === 'string' && title.length > 0 ? title : 'Permission',
				permissionKind: permissionKindOf(call),
				detail: permissionDetailOf(call),
				toolCallId: typeof toolCallId === 'string' ? toolCallId : undefined,
				options: ask.options.map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind as RunPermissionOptionWire['kind'] })),
			},
		}));
		return 'permission' in answer && 'optionId' in answer.permission ? { optionId: answer.permission.optionId } : { cancelled: true };
	}

	/** The executor of the run's client tools on the bridge: the call goes to the client, which runs it. */
	private async callClientTool(run: Run | undefined, name: string, input: unknown, signal: AbortSignal): Promise<ToolResult> {
		const turn = run?.turn;
		if (!run || !turn) {
			return errorResult('No turn is running.');
		}
		if (signal.aborted) {
			return errorResult(CLIENT_WENT_AWAY);
		}
		const toolCallId = await this.matchCall(run, turn, name, input);
		const answer = await this.ask(run, turn, 'client_tool_call', id => ({ type: 'request', request: { kind: 'client_tool_call', id, name, input, toolCallId } }), signal);
		if ('abandoned' in answer) {
			return errorResult(answer.abandoned);
		}
		if (!('toolResult' in answer)) {
			return errorResult('The client answered with something other than a tool result.');
		}
		return { content: answer.toolResult.content.map(partOf), isError: answer.toolResult.isError };
	}

	/** Puts the model the run's agent should run on its session, as a chat does; a refusal leaves the model in place. */
	private async applyModel(agent: AgentApi, session: AgentSession, agentModel: string): Promise<void> {
		const option = findModelOption(session.configOptions);
		if (!option || String(option.currentValue) === agentModel) {
			return;
		}
		try {
			const configOptions = await agent.setConfigOption(session.sessionId, option.id, agentModel);
			if (configOptions) {
				session.configOptions = configOptions;
			}
		} catch (error) {
			this.deps.log(`Could not set the model "${agentModel}" on a run (${error instanceof Error ? error.message : String(error)}); the session keeps its own.`, 'warn');
		}
	}

	/** Puts the agent's own session in the mode the registry names for the approval level, once per change; an option or value the session does not offer is skipped. */
	private async applyApproval(run: Run, level: ApprovalLevel): Promise<void> {
		if (run.appliedApproval === level) {
			return;
		}
		for (const [id, value] of Object.entries(registryAgentOf(run.target.key)?.sessionModes?.[level] ?? {})) {
			const option = run.session.configOptions.find(candidate => candidate.id === id);
			if (!option || !choiceValuesOf(option).includes(value)) {
				this.deps.log(`Run ${run.id} cannot set "${id}" to "${value}" for ${level}; the agent does not offer it.`, 'debug');
				continue;
			}
			try {
				const configOptions = await run.agent.setConfigOption(run.session.sessionId, id, value);
				if (configOptions) {
					run.session.configOptions = configOptions;
				}
			} catch (error) {
				this.deps.log(`Could not set "${id}" to "${value}" on run ${run.id} (${error instanceof Error ? error.message : String(error)}).`, 'warn');
			}
		}
		run.appliedApproval = level;
	}

	/** Sets the requested effort through the agent's own option; a value the option does not offer is ignored. */
	private async applyEffort(agent: AgentApi, session: AgentSession, adapter: AgentAdapter, effort: string): Promise<void> {
		const option = findEffortOption(adapter.modelPolicy, session.configOptions);
		if (!option || String(option.currentValue) === effort || !choiceValuesOf(option).includes(effort)) {
			return;
		}
		try {
			const configOptions = await agent.setConfigOption(session.sessionId, option.id, effort);
			if (configOptions) {
				session.configOptions = configOptions;
			}
		} catch (error) {
			this.deps.log(`Could not set the effort "${effort}" on a run (${error instanceof Error ? error.message : String(error)}); the session keeps its own.`, 'warn');
		}
	}

	/** The agent's session id of an open run. */
	sessionIdOf(runId: string): string | undefined {
		return this.runs.get(runId)?.session.sessionId;
	}

	/** The facts of a run a child it starts is opened from. */
	profileOf(runId: string): ParentProfile | undefined {
		const run = this.runs.get(runId);
		return run && !run.closed ? { model: run.model, account: run.account, cwd: run.cwd, preset: run.preset, clientTools: run.clientTools, instructions: run.instructions, depth: run.depth } : undefined;
	}

	/** The executor of a hub group's tools on the bridge: the call goes to the group, within the turn that is running. */
	private async callHubTool(run: Run, group: HubToolGroup, name: string, input: unknown, signal: AbortSignal): Promise<ToolResult> {
		const turn = run.turn;
		if (!turn) {
			return errorResult('No turn is running.');
		}
		const toolCallId = await this.matchCall(run, turn, name, input);
		const call: HubToolCall = {
			runId: run.id, model: run.model, depth: run.depth, toolCallId, signal,
			confirm: async (title, detail) => {
				const answer = await this.ask(run, turn, 'permission', id => ({
					type: 'request',
					request: {
						kind: 'permission', id, title, permissionKind: 'other', detail, toolCallId,
						options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Deny', kind: 'reject_once' }],
					},
				}), signal);
				return 'permission' in answer && 'optionId' in answer.permission && answer.permission.optionId === 'allow';
			},
		};
		return group.call(name, input, call);
	}

	/** The subagent tools, served for the run the call belongs to. */
	private async callSubagentTool(name: string, input: unknown, call: HubToolCall): Promise<ToolResult> {
		const run = this.runs.get(call.runId);
		const turn = run?.turn;
		if (!run || !turn) {
			return errorResult('No turn is running.');
		}
		if (name === 'task' && call.toolCallId !== undefined) {
			const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
			turn.subagents.set(call.toolCallId, {
				name: typeof args.name === 'string' ? args.name : undefined,
				model: typeof args.model === 'string' && args.model !== '' ? args.model : run.model,
			});
		}
		return this.subagents.call(run.id, name, input, call.signal, { toolCallId: call.toolCallId });
	}

	/**
	 * The tool call of the agent that a call on the bridge is, found by the name the agent gives the
	 * tool and an equal input, among the calls of this turn not matched yet, earliest first. The
	 * bridge hands over no tool call id.
	 */
	private async matchCall(run: Run, turn: Turn, name: string, input: unknown): Promise<string | undefined> {
		for (let attempt = 0; attempt < 4; attempt++) {
			const found = [...turn.calls].find(([id, seen]) => !turn.matched.has(id) && isHubCall(turn.toolNames.get(id), run.toolTemplate, name, seen.rawInput, input, run.toolInputExtras));
			if (found) {
				turn.matched.add(found[0]);
				return found[0];
			}
			// The call's input may still be on its way from the agent.
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		return undefined;
	}

	/** Sends an event of a child run on the parent's turn, if the parent has one. */
	relay(parentId: string, event: RunEventWire): void {
		const run = this.runs.get(parentId);
		if (run?.turn) {
			this.push(run, run.turn, event);
		}
	}

	private async switchModel(run: Run, model: string): Promise<void> {
		const target = this.deps.resolve(model, run.account);
		if ('error' in target) {
			throw new Error(target.error);
		}
		await this.applyModel(run.agent, run.session, target.agentModel);
		run.model = model;
		run.agentModel = target.agentModel;
	}
}

/** The fields of a tool call a permission request may leave out. */
const SEEN_FIELDS = ['kind', 'locations', 'rawInput', 'content'] as const;

/** The values a select option offers, groups flattened. */
function choiceValuesOf(option: AcpConfigOption): string[] {
	return (option.options ?? []).flatMap(entry => 'group' in entry ? entry.options.map(choice => choice.value) : [entry.value]);
}

function isEmpty(value: unknown): boolean {
	return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

function toolDefOf(tool: RunClientToolWire): ToolDef {
	return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

function errorResult(text: string): ToolResult {
	return { content: [{ type: 'text', text }], isError: true };
}

function partOf(content: { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }): Part {
	return content.type === 'text'
		? { type: 'text', text: content.text }
		: { type: 'image', data: Buffer.from(content.data, 'base64'), mimeType: content.mimeType };
}

/** A prompt block as ACP carries it; a link or a resource reaches the agent as text. */
function blockOf(block: RunContentBlockWire): AcpContentBlock {
	switch (block.type) {
		case 'text':
		case 'image':
			return block;
		case 'resource_link':
			return { type: 'text', text: `${block.name}: ${block.uri}` };
		case 'resource':
			return { type: 'text', text: `${block.resource.uri}\n${block.resource.text}` };
	}
}
