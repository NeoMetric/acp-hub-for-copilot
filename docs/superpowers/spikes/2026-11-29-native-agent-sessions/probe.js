const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const records = [];
const write = () => fs.writeFileSync(process.env.PROBE_RESULTS, JSON.stringify(records, null, 2));

exports.handle = async (request, context, stream, token) => {
  const record = {
    prompt: request.prompt,
    session: request.sessionResource.toString(),
    native: !!context.chatSessionContext,
    tools: [...request.tools].map(([tool, enabled]) => ({ name: tool.name, enabled })),
    updates: [],
  };
  records.push(record);
  write();
  try {
    if (request.prompt === 'probe:approvals') {
      record.approvals = [];
      // Card 1 enables auto-approve, card 2 grants the session, card 3 shows whether the grant is reused.
      for (let index = 0; index < 3; index++) {
        const started = Date.now();
        const result = await vscode.lm.invokeTool('vscode_get_terminal_confirmation', {
          input: { command: 'node -e "console.log(\'native-session-probe\')"', explanation: 'Approval-only check: the spike does not execute this command.', goal: 'Verify native approval and session reuse', mode: 'sync' },
          toolInvocationToken: request.toolInvocationToken,
        }, token);
        record.approvals.push({ elapsed: Date.now() - started, content: result.content.map(part => part.value) });
        write();
      }
      record.done = true;
      return {};
    }
    if (request.prompt === 'probe:terminal') {
      const tool = vscode.lm.tools.find(t => t.name === 'run_in_terminal');
      record.runInTerminalSchema = tool?.inputSchema;
      const started = Date.now();
      try {
        const result = await vscode.lm.invokeTool('run_in_terminal', {
          input: { command: 'node ticker.js', explanation: 'Prints four ticks, one every 1.5 s.', goal: 'Verify live terminal output in a native session', mode: 'sync', isBackground: false },
          toolInvocationToken: request.toolInvocationToken,
        }, token);
        record.terminal = { elapsed: Date.now() - started, content: result.content.map(part => part.value) };
      } catch (error) {
        record.terminal = { elapsed: Date.now() - started, error: error.message };
      }
      record.done = true;
      return {};
    }
    if (request.prompt === 'probe:cancel') {
      await new Promise(resolve => {
        if (token.isCancellationRequested) { resolve(); return; }
        const listener = token.onCancellationRequested(() => { listener.dispose(); resolve(); });
      });
      record.cancelled = token.isCancellationRequested;
      return {};
    }
    const target = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'probe.js');
    record.invocations = [];
    for (const [name, input] of [
      ['vscode_listCodeUsages', { symbol: 'value', uri: target.toString(), lineContent: 'const value = 1;' }],
      ['copilot_getErrors', { filePaths: [target.fsPath] }],
      ['manage_todo_list', { todoList: [{ id: 1, title: 'Synthetic native-session probe', status: 'completed' }] }],
    ]) {
      if (![...request.tools].some(([tool, enabled]) => tool.name === name && enabled)) { continue; }
      try {
        const result = await vscode.lm.invokeTool(name, { input, toolInvocationToken: request.toolInvocationToken }, token);
        record.invocations.push({ name, content: result.content.map(part => part.value) });
      } catch (error) {
        record.invocations.push({ name, error: error.message });
      }
      write();
    }
    const childId = `child-${request.id}`;
    for (let index = 0; index < 3; index++) {
      const part = new vscode.ChatToolInvocationPart('probe_shell', `shell-${request.id}`);
      part.isConfirmed = true;
      part.isComplete = index === 2;
      part.enablePartialUpdate = true;
      part.invocationMessage = 'Synthetic streaming probe';
      part.pastTenseMessage = 'Completed synthetic streaming probe';
      part.toolSpecificData = {
        commandLine: { original: 'synthetic-output (no command executed)' }, language: 'plaintext',
        output: { text: Array.from({ length: index + 1 }, (_, i) => `line ${i + 1}`).join('\r\n') },
        ...(index === 2 ? { state: { exitCode: 0 } } : {}),
      };
      stream.push(part);
      record.updates.push({ at: Date.now(), text: part.toolSpecificData.output.text });
      write();
      await delay(700);
    }
    const parent = new vscode.ChatToolInvocationPart('probe_subagent', childId);
    parent.invocationMessage = 'Synthetic child';
    parent.isConfirmed = true;
    parent.isComplete = false;
    parent.enablePartialUpdate = true;
    parent.toolSpecificData = new vscode.ChatSubagentToolInvocationData('Verify nesting', 'Probe child', 'Synthetic task');
    parent.toolSpecificData.modelName = 'Synthetic model';
    stream.push(parent);
    const child = new vscode.ChatToolInvocationPart('probe_read', `read-${request.id}`);
    child.subAgentInvocationId = childId;
    child.isConfirmed = true;
    child.isComplete = true;
    child.enablePartialUpdate = true;
    child.pastTenseMessage = 'Synthetic child read';
    stream.push(child);
    parent.isComplete = true;
    parent.toolSpecificData.result = 'Synthetic child completed';
    stream.push(parent);
    record.externalEdit = await stream.externalEdit(target, async () => {
      await fs.promises.appendFile(target.fsPath, '\n// synthetic probe edit\n');
    });
    stream.markdown('Probe completed. Tool cards and child events are synthetic; enabled-tool invocation and file edit are real.');
    record.done = true;
    return {};
  } catch (error) {
    record.error = error.stack;
    throw error;
  } finally {
    write();
  }
};

exports.run = async () => {
  const extension = vscode.extensions.getExtension('neometric-spike.acp-hub-session-spike');
  assert.ok(extension);
  await extension.activate();
  const copilot = vscode.extensions.getExtension('GitHub.copilot-chat');
  if (copilot) { await copilot.activate(); }
  await vscode.window.showTextDocument(vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'probe.js'));
  await vscode.extensions.getExtension('vscode.typescript-language-features').activate();
  await vscode.lm.selectChatModels({ vendor: 'acp-hub-spike' });
  const commands = await vscode.commands.getCommands(true);
  fs.writeFileSync(path.join(path.dirname(process.env.PROBE_RESULTS), 'inventory.json'), JSON.stringify({
    version: vscode.version,
    commands: commands.filter(command => /chat/i.test(command) && /session|open|cancel/i.test(command)),
    tools: vscode.lm.tools,
  }, null, 2));
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse('acp-hub:/probe-session'));
  await vscode.commands.executeCommand('workbench.action.chat.open', {
    query: 'probe:inspect', modelSelector: { vendor: 'acp-hub-spike' },
    toolsInclude: ['manage_todo_list', 'runTests'], blockOnResponse: true,
  });
  const deadline = Date.now() + 30000;
  while (!records.some(record => record.done || record.error) && Date.now() < deadline) { await delay(100); }
  assert.ok(records.length, 'No native request reached the probe handler');
  assert.equal(records[0].native, true, 'Request did not use the native session');
  assert.equal(records[0].error, undefined);
  assert.equal(records[0].done, true);
  assert.ok(records[0].invocations.some(call => call.name === 'manage_todo_list' && !call.error && call.content.some(text => text.includes('Successfully wrote todo list'))), 'Enabled editor tool did not execute successfully');
  assert.equal(records[0].tools.find(tool => tool.name === 'manage_todo_list')?.enabled, true);
  assert.equal(records[0].tools.find(tool => tool.name === 'runTests')?.enabled, true);
  await vscode.commands.executeCommand('workbench.action.chat.open', {
    query: 'probe:filtered', modelSelector: { vendor: 'acp-hub-spike' },
    toolsInclude: ['manage_todo_list'], blockOnResponse: true,
  });
  const secondDeadline = Date.now() + 30000;
  while (!records[1]?.done && !records[1]?.error && Date.now() < secondDeadline) { await delay(100); }
  assert.equal(records[1]?.done, true);
  assert.equal(records[1].tools.find(tool => tool.name === 'runTests')?.enabled, false);
  const cancellation = vscode.commands.executeCommand('workbench.action.chat.open', {
    query: 'probe:cancel', modelSelector: { vendor: 'acp-hub-spike' }, blockOnResponse: true,
  });
  const cancelDeadline = Date.now() + 10000;
  while (!records[2] && Date.now() < cancelDeadline) { await delay(100); }
  assert.ok(records[2], 'Cancellation request never started');
  await vscode.commands.executeCommand('workbench.action.chat.cancel');
  await cancellation;
  const settledDeadline = Date.now() + 10000;
  while (!records[2].cancelled && Date.now() < settledDeadline) { await delay(100); }
  assert.equal(records[2].cancelled, true);
  await delay(1500);
  if (process.env.PROBE_TERMINAL === '1') {
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query: 'probe:terminal', modelSelector: { vendor: 'acp-hub-spike' }, toolsInclude: ['run_in_terminal'], blockOnResponse: true,
    });
    const terminalDeadline = Date.now() + 60000;
    const record = () => records.find(r => r.prompt === 'probe:terminal');
    while (!record()?.done && Date.now() < terminalDeadline) { await delay(100); }
    assert.equal(record()?.done, true, 'Terminal probe did not finish');
    await delay(1500);
  }
  if (process.env.PROBE_APPROVALS === '1') {
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query: 'probe:approvals', modelSelector: { vendor: 'acp-hub-spike' }, blockOnResponse: true,
    });
    const approvalDeadline = Date.now() + 600000;
    while (!records[3]?.done && !records[3]?.error && Date.now() < approvalDeadline) { await delay(100); }
    assert.equal(records[3]?.done, true, 'Approval probe did not finish');
    assert.equal(records[3].approvals.length, 3);
  }
  fs.writeFileSync(path.join(path.dirname(process.env.PROBE_RESULTS), 'complete.json'), JSON.stringify({ passed: true }));
};
