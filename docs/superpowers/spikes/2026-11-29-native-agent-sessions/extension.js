const vscode = require('vscode');
const fs = require('fs');
const LOG = process.env.SPIKE_LOG;
const log = msg => fs.appendFileSync(LOG, `${new Date().toISOString().slice(11, 19)} ${msg}\n`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TYPE = 'acp-hub';
const PARTICIPANT = TYPE;

exports.activate = async function (context) {
  log(`activate ${vscode.version}`);
  setTimeout(() => { const tools = vscode.lm.tools; log(`lm.tools (${tools.length}): ` + tools.map(t => t.name + (t.tags?.length ? '[' + t.tags.join('|') + ']' : '')).join(', ')); }, 12000);
  const store = context.globalState;
  const sessions = () => store.get('sessions', {});
  const save = s => store.update('sessions', s);
  const allowedForSession = new Set();

  try {
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('acp-hub-spike', {
      provideLanguageModelChatInformation: async (opts) => { log('models requested ' + JSON.stringify(opts ?? {})); return [
        { id: 'claude/opus', name: 'Claude Opus · Agent', family: 'claude', version: '1', maxInputTokens: 200000, maxOutputTokens: 32000, isUserSelectable: true, isDefault: true, targetChatSessionType: TYPE, capabilities: { toolCalling: true } },
        { id: 'codex/terra', name: 'Codex 6.1 Terra · Agent', family: 'codex', version: '1', maxInputTokens: 200000, maxOutputTokens: 32000, isUserSelectable: true, targetChatSessionType: TYPE, capabilities: { toolCalling: true } },
      ]; },
      provideLanguageModelChatResponse: async (m, msgs, o, progress) => { progress.report(new vscode.LanguageModelTextPart('(spike model)')); },
      provideTokenCount: async () => 1,
    }));
    log('models registered');
    setTimeout(async () => { try { const ms = await vscode.lm.selectChatModels({ vendor: 'acp-hub-spike' }); log('selectChatModels: ' + ms.map(m => m.id + '@' + (m.targetChatSessionType ?? '-')).join(', ')); } catch (e) { log('selectChatModels ERROR ' + e.message); } }, 2000);
  } catch (e) { log('models ERROR ' + e.message); }

  const handler = async (request, ctx, stream, token) => {
    const sc = ctx.chatSessionContext;
    const resource = sc?.chatSessionItem?.resource ?? request.sessionResource;
    const sid = resource?.toString() ?? 'unknown';
    const sel = Object.fromEntries((sc?.inputState?.groups ?? []).map(g => [g.id, g.selected?.id]));
    log(`request sid=${sid} model=${request.model?.id} vendor=${request.model?.vendor} groups=${JSON.stringify(sel)} permissionLevel=${request.permissionLevel} prompt=${JSON.stringify(request.prompt)}`);
    if (request.prompt.startsWith('probe:')) {
      return require('./probe').handle(request, ctx, stream, token);
    }
    stream.markdown(`**Fake agent** on \`${request.model?.name ?? request.model?.id}\` · tools: \`${sel.tools ?? '?'}\` · approvals: \`${sel.permissions ?? '?'}\` · permission level: \`${request.permissionLevel ?? 'default'}\`\n\n`);

    stream.beginToolInvocation('read-1', 'agent_read', { partialInput: { path: 'math.js' } });
    await sleep(600);
    const read = new vscode.ChatToolInvocationPart('agent_read', 'read-1');
    read.invocationMessage = 'Reading math.js'; read.pastTenseMessage = 'Read math.js'; read.isConfirmed = true; read.isComplete = true;
    stream.push(read);

    let run = true;
    try {
      const result = await vscode.lm.invokeTool('vscode_get_terminal_confirmation', {
        input: { explanation: 'The fake agent requests permission; no command is executed.', command: 'npm test', goal: 'Check native approvals', mode: 'sync' },
        toolInvocationToken: request.toolInvocationToken,
      }, token);
      const first = result.content[0];
      const text = first instanceof vscode.LanguageModelTextPart ? first.value : JSON.stringify(first);
      log('terminal confirmation answer ' + JSON.stringify(text));
      run = typeof text === 'string' && text.toLowerCase() === 'yes';
    } catch (e) { log('terminal confirmation ERROR ' + e.message); run = false; }
    if (run) {
      const lines = ['> npm test', 'running 3 tests', '  ok adds numbers', '  ok handles negatives', '  ok handles zero', '3 passing'];
      let text = '';
      for (let i = 0; i < lines.length; i++) {
        text += lines[i] + '\r\n';
        const t = new vscode.ChatToolInvocationPart('agent_shell', 'shell-' + request.id);
        t.invocationMessage = 'Running npm test'; t.pastTenseMessage = 'Ran npm test'; t.isConfirmed = true;
        t.enablePartialUpdate = true; t.isComplete = i === lines.length - 1;
        t.toolSpecificData = { commandLine: { original: 'npm test' }, language: 'sh', output: { text }, ...(t.isComplete ? { state: { exitCode: 0, duration: 4200 } } : {}) };
        stream.push(t);
        await sleep(700);
      }
    } else {
      stream.markdown('Command denied; the agent skipped it.\n\n');
    }

    const ws = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (ws) {
      const target = vscode.Uri.joinPath(ws, 'math.js');
      await stream.externalEdit(target, async () => {
        fs.appendFileSync(target.fsPath, `\nexport function sub${Date.now() % 1000}(a, b) {\n\treturn a - b;\n}\n`);
        await sleep(400);
      });
      const edit = new vscode.ChatToolInvocationPart('agent_edit', 'edit-' + request.id);
      edit.invocationMessage = 'Editing math.js'; edit.pastTenseMessage = 'Edited math.js'; edit.isConfirmed = true; edit.isComplete = true;
      stream.push(edit);
    }
    stream.markdown('Done: the fake agent read a file, ran a command and edited `math.js` on disk itself.');

    const s = sessions();
    const entry = s[sid] ?? { label: request.prompt.slice(0, 40), turns: [] };
    entry.turns.push({ prompt: request.prompt, modelId: request.model?.id, ran: run });
    s[sid] = entry; await save(s);
    log('request done');
    return {};
  };

  const participant = vscode.chat.createChatParticipant(PARTICIPANT, handler);
  context.subscriptions.push(participant);

  let controller;
  try {
    controller = vscode.chat.createChatSessionItemController(TYPE, async () => {
      const s = sessions();
      controller.items.replace(Object.entries(s).map(([id, v]) => {
        const item = controller.createChatSessionItem(vscode.Uri.parse(id), v.label);
        item.status = vscode.ChatSessionStatus.Completed;
        return item;
      }));
      log(`refresh: ${Object.keys(s).length} item(s)`);
    });
    controller.newChatSessionItemHandler = async c => {
      const id = `${TYPE}:/session-${Date.now()}`;
      const item = controller.createChatSessionItem(vscode.Uri.parse(id), c.request.prompt.slice(0, 40) || 'New session');
      controller.items.add(item);
      const s = sessions(); s[id] = s[id] ?? { label: item.label, turns: [] }; await save(s);
      log('new item ' + id);
      return item;
    };
    const tools = [{ id: 'agent', name: 'Agent tools', default: true }, { id: 'agent+vscode', name: 'Agent + VS Code tools' }];
    const perms = [{ id: 'ask', name: 'Ask before commands', default: true }, { id: 'all', name: 'Allow everything' }];
    const groups = () => [
      { id: 'tools', name: 'Tools', description: 'Which tools the agent may use', icon: new vscode.ThemeIcon('tools'), items: tools, selected: tools[0] },
      { id: 'permissions', name: 'Approvals', kind: 'permissions', items: perms, selected: perms[0] },
    ];
    controller.getChatSessionInputState = (resource, c) => {
      log('input state for ' + (resource?.toString() ?? 'new session'));
      return c.previousInputState ?? controller.createChatSessionInputState(groups());
    };
    context.subscriptions.push(controller);
    log('controller ok');
  } catch (e) { log('controller ERROR ' + e.message); }

  try {
    context.subscriptions.push(vscode.chat.registerChatSessionContentProvider(TYPE, {
      provideChatSessionContent: async resource => {
        const entry = sessions()[resource.toString()];
        log(`content for ${resource} (${entry?.turns.length ?? 0} turn(s))`);
        const history = [];
        for (const [i, t] of (entry?.turns ?? []).entries()) {
          history.push(new vscode.ChatRequestTurn2(t.prompt, undefined, [], PARTICIPANT, [], [], undefined, undefined, undefined));
          const card = new vscode.ChatToolInvocationPart('agent_shell', `hist-${i}`);
          card.invocationMessage = 'Running npm test'; card.pastTenseMessage = 'Ran npm test'; card.isConfirmed = true; card.isComplete = true;
          card.toolSpecificData = { commandLine: { original: 'npm test' }, language: 'sh', output: { text: '3 passing\r\n' }, state: { exitCode: 0 } };
          history.push(new vscode.ChatResponseTurn2([new vscode.ChatResponseMarkdownPart(new vscode.MarkdownString(`(restored from the agent's history) Answered with \`${t.modelId}\`.`)), card], {}, PARTICIPANT));
        }
        return { history, requestHandler: handler };
      },
    }, participant));
    log('content provider ok');
  } catch (e) { log('content provider ERROR ' + e.message); }
  if (process.env.PROBE_AUTORUN === '1') {
    setTimeout(async () => {
      try { await require('./probe').run(); }
      catch (error) { fs.writeFileSync(require('node:path').join(require('node:path').dirname(process.env.PROBE_RESULTS), 'failure.txt'), error.stack); }
      finally { await vscode.commands.executeCommand('workbench.action.quit'); }
    }, 12000);
  }
};





