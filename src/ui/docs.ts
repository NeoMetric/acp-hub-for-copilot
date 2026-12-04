/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { icon } from './icons';
import { SERVER_COMMAND, SERVER_SCRIPT_POSIX } from './serverCommand';

function section(title: string, body: string): string {
	return `<details class="disclosure"><summary>${title}${icon('chevron')}</summary><div class="docs-body">${body}</div></details>`;
}

const SERVER = section('Server', `
<p>ACP Hub is one local server on <code>127.0.0.1</code>. It runs the agents, serves this dashboard and exposes an OpenAI-compatible API (<code>/v1/models</code>, <code>/v1/chat/completions</code>). All VS Code windows and clients on this machine share it.</p>
<p>Requests need the bearer token in <code>server.token</code> in the ACP Hub store folder. The link at the top of this page includes it.</p>
<p>The VS Code sidebar shows this same page, with <strong>Start server</strong> when the server is down.</p>
<p>A window starts the server when it opens. After <strong>ACP Hub: Stop Server</strong>, a chat or the sidebar starts it again. A detached server closes itself after <code>acpHub.server.idleTimeoutMinutes</code> unused. With <code>acpHub.server.autoStart</code> off, a window only attaches to a running server and starts one on a chat message or <strong>Start server</strong>.</p>
<p>To run it without a window, in a terminal:</p>
<pre><code>${SERVER_COMMAND}</code></pre>
<p>That is PowerShell; on macOS or Linux use <code>${SERVER_SCRIPT_POSIX}</code>. It shares VS Code's token, settings and agents, prints this page's address, and runs until Ctrl+C (or <code>ACP_HUB_IDLE_MINUTES</code>). If a server already answers on the port, it exits.</p>
<p>Settings come in three places. <strong>Settings → Chat completions</strong> holds each agent's settings for chat completions only. <strong>Settings → Agent host</strong> holds the agent-host tools; there each agent runs on its own CLI's defaults. <strong>Settings → Server</strong> holds what applies to the server and to both paths.</p>
<p>The server's settings:</p>
<ul>
<li><strong>Port</strong> (Settings → Server): applied after a restart. <code>ACP_HUB_PORT</code> overrides it on a hand-started server.</li>
<li><code>acpHub.server.idleTimeoutMinutes</code>: idle minutes before the server closes (default 30; <code>0</code> never).</li>
<li><code>acpHub.server.detached</code>: run outside VS Code so it survives closing a window (default on).</li>
<li><code>acpHub.server.autoStart</code>: start when a window loads (default on).</li>
<li><strong>Restored chats</strong> (Settings → Server): how much of an earlier conversation is carried forward, on chat completions when a saved chat restarts its session, and on the agent host when a chat switches to another agent. Does not apply to API Key providers.</li>
<li><strong>Keep history for</strong> (Usage tab): days of token usage kept.</li>
</ul>
<p>The idle limit and <strong>Detached</strong> apply to the next server that starts; run <strong>ACP Hub: Stop Server</strong> to apply them.</p>`);

const AGENT_HOST = section('Agent host', `
<p><strong>Settings → Agent host</strong> lists the tools of each agent that runs chats through the agent host, with a switch for every group the hub can turn off. Chat completions never carries agent tools. The agent host reads none of the chat-completions settings: each agent runs on its own CLI's defaults.</p>
<p>Tools a group marks <strong>Required</strong> stay on. An agent whose tools can't be switched off yet is listed without switches. Tools your client sends are chosen in the client.</p>
<p>The arrow beside a group lists its tools by name. Claude and Codex report their own tools, with no model call, when the hub starts and on <strong>Look again</strong>; a tool that fits no group is listed under <strong>Other</strong>, and each of Claude's own MCP servers has a group of its own. Antigravity can't report its tools, so its names are the hub's own list.</p>
<p>Apps from an account, such as the ones a ChatGPT account has, are found when the hub starts; <strong>Look again</strong> reads them again. An app the hub has not seen before is marked <strong>New</strong>; it starts on, and opening Settings → Agent host marks it seen.</p>
<p>A change applies from each chat's next message: the agent restarts once no turn is running, and an open chat reloads its session once, which starts its cache over.</p>`);

const VSCODE = section('VS Code Copilot client', `
<p>Each agent appears as a provider in the Copilot Chat model picker.</p>
<p>VS Code only holds <code>acpHub.server.idleTimeoutMinutes</code>, <code>acpHub.server.detached</code> and <code>acpHub.server.autoStart</code>; everything else is set in this dashboard.</p>
<p>Run <strong>ACP Hub: Sync Models</strong> from the Command Palette to update Copilot with the agents' models and the names set in Settings → Chat completions. Reload the window after renaming a provider.</p>`);

const CLI = section('Copilot CLI', `
<ol>
<li>Run <strong>ACP Hub: Sync Models</strong> in VS Code. It writes the models, with this server's address and token, to <code>~/.copilot/providers.json</code> (or the file in <code>COPILOT_PROVIDERS_CONFIG</code>), keeping your own entries.</li>
<li>Restart the CLI and pick a model beside the GitHub ones.</li>
</ol>
<p>Sync again and restart the CLI after changing the port, renaming a model or signing in to another agent.</p>`);

/** The Docs view: what the server is, and how the two Copilot clients reach it, as collapsed sections. */
export function renderDocsView(): string {
	return `<div class="page-head"><div><h1>Docs</h1><p class="subtitle">How the server and the Copilot clients fit together</p></div></div>`
		+ `<div class="docs-view">${SERVER}${AGENT_HOST}${VSCODE}${CLI}</div>`;
}
