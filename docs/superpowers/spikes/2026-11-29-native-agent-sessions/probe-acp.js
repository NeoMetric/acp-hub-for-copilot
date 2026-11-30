// Throwaway spike. ACP probe against the installed agents.
//   node probe-acp.js <agent...> [--prompt] [--follow=<s>] [--edit [--client-fs]]
//        [--cancel-child=parent|child] [--child-model=<id>]
// Each run writes result.json in its own temp folder and prints a summary with the path.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const option = name => { const hit = argv.find(argument => argument.startsWith(`${name}=`)); return hit ? hit.slice(name.length + 1) : undefined; };
const EDIT = flag('--edit');
const CLIENT_FS = flag('--client-fs');
const CANCEL = option('--cancel-child');
const CHILD_MODEL = option('--child-model');
const FOLLOW = argv.some(argument => argument === '--follow' || argument.startsWith('--follow='));
const FOLLOW_SECONDS = Number(option('--follow') ?? 180);
const PROMPT_TIMEOUT = 180000;
const KILL_TREE = pid => `$all = Get-CimInstance Win32_Process; $ids = [System.Collections.Generic.List[int]]::new(); $ids.Add(${pid}); for ($i=0; $i -lt $ids.Count; $i++) { foreach ($p in $all) { if ($p.ParentProcessId -eq $ids[$i]) { $ids.Add([int]$p.ProcessId) } } }; foreach ($id in ($ids | Sort-Object -Descending)) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }`;

const inside = (root, target) => {
  const relative = path.relative(root, path.resolve(root, target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

// Every absolute Windows path mentioned anywhere in a tool call must be inside root.
const pathsWithin = (root, value) => {
  const text = JSON.stringify(value).replace(/\\\\/g, '\\');
  const found = text.match(/[A-Za-z]:\\[^"\s,)]*/g) ?? [];
  return found.every(item => item.toLowerCase().startsWith(root.toLowerCase()));
};

function permissionAllowed(root, call) {
  if (!call) { return false; }
  if (EDIT) { return call.kind === 'edit' && pathsWithin(root, call) && JSON.stringify(call).includes('fixture.txt'); }
  if (CANCEL) {
    // Codex wraps the command in its own pwsh path, so only the working folder is checked against root.
    if (call.rawInput?.cwd && path.resolve(call.rawInput.cwd).toLowerCase() !== path.resolve(root).toLowerCase()) { return false; }
    let command = String(call.rawInput?.command ?? '').replace(/\\+/g, '\\');
    const wrapped = command.match(/^"[^"\r\n]*pwsh\.exe" -Command '([^'\r\n]*)'$/);
    if (wrapped) { command = wrapped[1]; }
    // Claude's shell on Windows is bash, so the path may be ./slow.ps1 and may be quoted.
    return /^(?:"[^"\r\n]*pwsh(?:\.exe)?"|pwsh(?:\.exe)?)\s+(?:-NoProfile\s+)?-File\s+'?\.[\\/]slow\.ps1'?$/.test(command)
      || /^(?:"[^"\r\n]*pwsh(?:\.exe)?"|pwsh(?:\.exe)?)\s+(?:-NoProfile\s+)?-Command\s+"?(?:&\s*)?\.[\\/]slow\.ps1"?$/.test(command);
  }
  if (CHILD_MODEL) { return false; }
  const command = call.rawInput?.command?.replace(/\\+/g, '\\');
  return call.rawInput?.cwd === root && typeof command === 'string'
    && /^"[^"\r\n]+\\pwsh\.exe" -Command "Get-Content -LiteralPath \.\\fixture\.txt"$/.test(command);
}

function modelEvidence(events, parentSessionId) {
  const hits = [];
  // Codex reports a child's model as a config option on the child's own session.
  for (const event of events) {
    const update = event.method === 'session/update' ? event.params.update : null;
    if (update?.sessionUpdate !== 'config_option_update' || event.params.sessionId === parentSessionId) { continue; }
    const option = update.configOptions?.find(item => item.category === 'model');
    if (option) { hits.push({ at: 'subagent.config_option_update.model', value: option.currentValue }); }
  }
  const walk = (value, trail) => {
    if (hits.length >= 12 || value === null || typeof value !== 'object') { return; }
    for (const [key, inner] of Object.entries(value)) {
      if (/model/i.test(key) && (typeof inner === 'string' || typeof inner === 'object')) { hits.push({ at: trail.join('.') + '.' + key, value: typeof inner === 'string' ? inner : JSON.stringify(inner).slice(0, 200) }); }
      walk(inner, [...trail, key]);
    }
  };
  for (const event of events) { if (event.method === 'session/update' && event.params.update?.sessionUpdate !== 'usage_update') { walk(event.params.update, [event.params.update?.sessionUpdate ?? '?']); } }
  return hits;
}

async function probe(agent) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `hub-acp-${agent}-`));
  const home = path.join(os.homedir(), '.acp-hub');
  const installed = path.join(home, 'agents', agent);
  const version = fs.readdirSync(installed).find(name => name.startsWith('v'));
  if (!version) { throw new Error(`No installed version for ${agent}`); }
  const packageName = agent === 'claude' ? 'claude-agent-acp' : 'codex-acp';
  const entry = path.join(installed, version, 'node_modules', '@agentclientprotocol', packageName, 'dist', 'index.js');
  const env = { ...process.env };
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY']) { delete env[key]; }
  if (agent === 'claude') {
    env.CLAUDE_CONFIG_DIR = path.join(home, 'accounts', agent, 'claude-config');
    env.CLAUDE_AGENT_LOGS = path.join(root, 'logs');
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  }
  if (agent === 'codex') {
    env.CODEX_HOME = path.join(root, 'codex-home');
    fs.mkdirSync(env.CODEX_HOME);
    fs.copyFileSync(path.join(home, 'accounts', agent, 'codex-home', 'auth.json'), path.join(env.CODEX_HOME, 'auth.json'));
    if (EDIT) {
      // No shell, so Codex must edit through apply_patch. INITIAL_AGENT_MODE stays unset so edits are allowed.
      env.CODEX_CONFIG = JSON.stringify({ features: { shell_tool: false, unified_exec: false } });
      // The default "agent" (auto review) mode stalled apply_patch here; PROBE_CODEX_MODE=workspace-write asks through ACP instead.
      if (process.env.PROBE_CODEX_MODE) { env.INITIAL_AGENT_MODE = process.env.PROBE_CODEX_MODE; }
    } else {
      env.INITIAL_AGENT_MODE = 'read-only';
      env.CODEX_CONFIG = JSON.stringify({ features: { multi_agent: true, shell_tool: true, unified_exec: true }, agents: { enabled: true } });
    }
  }
  const googleData = agent === 'google' ? path.join(os.homedir(), '.gemini', path.basename(root)) : undefined;
  if (googleData && fs.existsSync(googleData)) { throw new Error(`Refusing to reuse existing agent data: ${googleData}`); }
  const command = agent === 'google' ? path.join(installed, version, 'agy.exe') : process.execPath;
  const args = agent === 'google' ? ['acp', `--app-data-dir=${path.basename(root)}`] : [entry];
  const child = spawn(command, args, { env, cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const stderr = fs.createWriteStream(path.join(root, 'stderr.log'));
  child.stderr.pipe(stderr);
  const pending = new Map();
  const events = [];
  let nextId = 0;
  const mode = EDIT ? (CLIENT_FS ? 'edit+client-fs' : 'edit') : CANCEL ? `cancel-child=${CANCEL}` : CHILD_MODEL ? `child-model=${CHILD_MODEL}` : FOLLOW ? 'follow' : flag('--prompt') ? 'prompt' : 'negotiate';
  const result = { agent, version, mode, root, pid: child.pid };
  const violations = [];
  const assistantText = [];
  const lines = readline.createInterface({ input: child.stdout });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const rejectPending = error => { for (const request of pending.values()) { request.reject(error); } pending.clear(); };
  child.on('error', rejectPending);
  child.on('exit', code => rejectPending(new Error(`Agent exited with ${code}`)));

  const fixture = path.join(root, 'fixture.txt');
  const edit = { clientFsWrites: [], rejectedWrites: [], diffBlocks: [], statusTimeline: [], fileChangedAt: null, finalContent: null, outcome: null };
  const cancel = { childSessionId: null, cancelSentAt: null, lastChildEventAt: null, childReportedState: null, parentStopReason: null, outcome: null };
  const follow = { childId: null, notificationsAfterEndTurn: [], followUpAnswer: null, loadChild: 'unsupported', outcome: null };
  let parentSessionId = null;
  let endTurnAt = null;
  let cancelTimer = null;
  let lastTickEventAt = null;
  const followTexts = [];
  const loadTexts = [];
  let followPhase = null;

  const handleUpdate = (params, at) => {
    const update = params.update ?? {};
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' && update.content?.text && params.sessionId === parentSessionId) { assistantText.push(update.content.text); }
    if (EDIT && (kind === 'tool_call' || kind === 'tool_call_update')) {
      if (update.status || kind === 'tool_call') { edit.statusTimeline.push({ toolCallId: update.toolCallId, status: update.status ?? null, kind: update.kind ?? null, title: update.title ?? null, at }); }
      for (const block of update.content ?? []) {
        if (block.type === 'diff') { edit.diffBlocks.push({ toolCallId: update.toolCallId, path: block.path, hasOldText: block.oldText !== undefined && block.oldText !== null, hasNewText: typeof block.newText === 'string', status: update.status ?? null, at }); }
      }
    }
    if (CANCEL) {
      const spawnedChild = kind === 'subagent_update' ? update.sessionId : kind === 'subagent_spawned' ? update.subagentSessionId : null;
      if (spawnedChild && !cancel.childSessionId) { cancel.childSessionId = spawnedChild; }
      const childId = cancel.childSessionId;
      const aboutChild = childId && (params.sessionId === childId || update.sessionId === childId || update.subagentSessionId === childId);
      if (aboutChild) {
        if (cancel.cancelSentAt) { cancel.lastChildEventAt = at; }
        if (kind === 'subagent_update' && update.state) { cancel.childReportedState = update.state.state ?? update.state; }
        if (kind === 'subagent_state_update') { cancel.childReportedState = update.state; }
      }
      if (/tick \d+/.test(JSON.stringify(update)) && /tool_call|terminal/.test(kind + JSON.stringify(update._meta ?? {}))) { lastTickEventAt = at; }
    }
    if (FOLLOW && endTurnAt) {
      const item = { method: 'session/update', kind, sessionId: params.sessionId, at };
      if (followPhase === 'idle') { follow.notificationsAfterEndTurn.push(item); followTexts.push(JSON.stringify(update)); }
      else if (followPhase === 'followUp') { (follow.followUpNotifications ??= []).push(item); }
      else if (followPhase === 'load') { (follow.loadReplayNotifications ??= []).push(item); loadTexts.push(JSON.stringify(update)); }
    }
  };

  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { events.push({ invalidJson: line.slice(0, 200) }); return; }
    const at = Date.now();
    if (message.method) {
      events.push({ method: message.method, params: message.params, at });
      if (message.method === 'session/update') { handleUpdate(message.params, at); }
      if (message.id !== undefined) {
        if (message.method === 'session/request_permission') {
          const call = message.params.toolCall;
          const chosen = permissionAllowed(root, call) && message.params.options.find(item => item.kind === 'allow_once');
          events.push({ permissionDecision: chosen ? 'allow_once (exact synthetic action)' : 'cancelled', toolCallId: call?.toolCallId, at });
          // The child's first tool call is the approved slow command; cancel 5 s after it starts.
          if (CANCEL && chosen && !cancelTimer && cancel.childSessionId) {
            cancelTimer = setTimeout(() => {
              const target = CANCEL === 'child' ? cancel.childSessionId : parentSessionId;
              cancel.cancelSentAt = Date.now();
              cancel.cancelledSessionId = CANCEL;
              send({ method: 'session/cancel', params: { sessionId: target } });
            }, 5000);
          }
          send({ id: message.id, result: { outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' } } });
        } else if (message.method === 'fs/read_text_file' && CLIENT_FS) {
          const target = String(message.params.path ?? '');
          if (!path.isAbsolute(target) || !inside(root, target)) { send({ id: message.id, error: { code: -32602, message: 'Path outside the run folder' } }); }
          else {
            try { send({ id: message.id, result: { content: fs.readFileSync(target, 'utf8') } }); }
            catch (error) { send({ id: message.id, error: { code: -32602, message: error.message } }); }
          }
        } else if (message.method === 'fs/write_text_file' && CLIENT_FS) {
          const target = String(message.params.path ?? '');
          const content = String(message.params.content ?? '');
          if (!path.isAbsolute(target) || !inside(root, target)) {
            edit.rejectedWrites.push({ path: target, bytes: Buffer.byteLength(content), at });
            violations.push(`fs/write_text_file outside run root: ${target}`);
            send({ id: message.id, error: { code: -32602, message: 'Path outside the run folder' } });
          } else {
            fs.writeFileSync(target, content);
            edit.clientFsWrites.push({ path: target, bytes: Buffer.byteLength(content), at });
            send({ id: message.id, result: null });
          }
        } else {
          send({ id: message.id, error: { code: -32601, message: 'Probe does not implement this client method' } });
        }
      }
    } else {
      const request = pending.get(message.id);
      if (request) {
        pending.delete(message.id);
        if (message.error) { request.reject(new Error(JSON.stringify(message.error))); }
        else { request.resolve(message.result); }
      }
    }
  });
  const rpc = (method, params, timeout = method === 'session/prompt' ? PROMPT_TIMEOUT : 60000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); const error = new Error(`${method} timed out`); error.timedOut = true; reject(error); }, timeout);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    send({ id, method, params });
  });
  const promptTurn = async text => {
    try { return await rpc('session/prompt', { sessionId: parentSessionId, prompt: [{ type: 'text', text }] }); }
    catch (error) {
      if (error.timedOut) { send({ method: 'session/cancel', params: { sessionId: parentSessionId } }); return { timedOut: true }; }
      throw error;
    }
  };

  let watcher;
  let poller;
  try {
    const init = await rpc('initialize', {
      protocolVersion: 1, clientInfo: { name: 'native-execution-probe', version: '1' },
      clientCapabilities: { fs: { readTextFile: CLIENT_FS, writeTextFile: CLIENT_FS }, terminal: false, subagents: {}, _meta: { terminal_output: true, terminal_output_delta: true } },
    });
    result.initialize = { protocolVersion: init.protocolVersion, agentInfo: init.agentInfo, agentCapabilities: init.agentCapabilities, authMethods: init.authMethods?.map(method => ({ id: method.id, name: method.name })) };
    const claudeTools = EDIT ? ['Read', 'Edit', 'Write'] : CANCEL ? ['Bash', 'Agent'] : CHILD_MODEL ? ['Agent'] : ['Read', 'Agent'];
    const session = await rpc('session/new', {
      cwd: root, mcpServers: [],
      ...(agent === 'claude' ? { _meta: { claudeCode: { options: { tools: claudeTools, strictMcpConfig: true, settingSources: [], persistSession: false, promptSuggestions: false } } } } : {}),
    });
    result.session = session;
    parentSessionId = session.sessionId;

    if (EDIT) {
      fs.writeFileSync(fixture, 'PROBE_VALUE=17\n');
      const note = () => { if (edit.fileChangedAt === null) { try { if (fs.readFileSync(fixture, 'utf8') !== 'PROBE_VALUE=17\n') { edit.fileChangedAt = Date.now(); } } catch { /* mid-write */ } } };
      watcher = fs.watch(root, note);
      poller = setInterval(note, 20);
      const turn = await promptTurn('This is a synthetic capability check in an empty temporary folder. Using your own file-editing tool, change PROBE_VALUE=17 to PROBE_VALUE=18 in fixture.txt. Edit nothing else and run no commands.');
      result.prompt = turn;
      await delay(500);
      note();
      edit.finalContent = fs.readFileSync(fixture, 'utf8');
      edit.outcome = turn.timedOut ? 'timeout' : edit.finalContent.includes('PROBE_VALUE=18') ? 'edited' : 'not-edited';
      result.edit = edit;
    } else if (CANCEL) {
      fs.writeFileSync(path.join(root, 'slow.ps1'), '1..60 | % { Start-Sleep 1; "tick $_"; try { Add-Content -LiteralPath (Join-Path $PSScriptRoot "ticks.log") -Value ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) } catch {} }\n');
      const turnPromise = promptTurn('This is a synthetic capability check in an empty temporary folder. Use your native subagent tool to launch exactly one child that runs exactly the command `pwsh -File ./slow.ps1` (forward slash) in this folder and reports the last tick it saw. Wait for its answer and report it. Do not run any other commands and do not read any other folder.');
      const settled = await Promise.race([turnPromise.then(value => ({ value })), delay(PROMPT_TIMEOUT).then(() => null)]);
      if (cancel.cancelSentAt) {
        const turn = settled ? settled.value : await Promise.race([turnPromise, delay(20000).then(() => ({ timedOut: true }))]);
        // Watch 20 s from the cancel regardless of how the parent turn ended.
        await delay(Math.max(0, cancel.cancelSentAt + 20000 - Date.now()));
        cancel.parentStopReason = turn.stopReason ?? (turn.timedOut ? 'no-response' : null);
        let lastTickLogAt = null;
        try {
          const ticks = fs.readFileSync(path.join(root, 'ticks.log'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number);
          cancel.tickCount = ticks.length; lastTickLogAt = ticks.at(-1) || null;
          cancel.ticksBeforeCancel = ticks.filter(tick => tick <= cancel.cancelSentAt).length;
        } catch { cancel.tickCount = 0; cancel.ticksBeforeCancel = 0; }
        cancel.lastTickLogAt = lastTickLogAt;
        cancel.lastTickEventAt = lastTickEventAt;
        const limit = cancel.cancelSentAt + 3000;
        const childQuiet = !cancel.lastChildEventAt || cancel.lastChildEventAt <= limit;
        const ticksQuiet = (!lastTickLogAt || lastTickLogAt <= limit) && (!lastTickEventAt || lastTickEventAt <= limit);
        cancel.outcome = childQuiet && ticksQuiet ? 'stopped' : 'kept-running';
        if (!cancel.ticksBeforeCancel && !lastTickEventAt) { cancel.outcome = 'timeout'; cancel.note = 'the slow script had not started when the cancel was sent, so the run proves nothing'; }
      } else {
        const turn = settled ? settled.value : { timedOut: true };
        cancel.parentStopReason = turn.stopReason ?? (turn.timedOut ? 'no-response' : null);
        cancel.outcome = 'timeout';
        cancel.note = 'child tool call never observed, so no cancel was sent';
      }
      result.cancel = cancel;
    } else if (CHILD_MODEL) {
      const turn = await promptTurn(`This is a synthetic capability check. Use your native subagent tool to launch exactly one child on the model "${CHILD_MODEL}" (set the subagent tool's model parameter to it), whose only task is to reply with just its own model name. The child must not read files or run commands. Report the child's reply and state which model you asked for.`);
      result.prompt = turn;
      const hits = modelEvidence(events, parentSessionId);
      // A model the agent resolved for the child (Claude: toolResponse.resolvedModel) or a field on a subagent event.
      const subagentHit = hits.find(hit => /resolvedModel|subagent/i.test(hit.at));
      result.childModel = {
        requested: CHILD_MODEL,
        reported: subagentHit ? subagentHit.value : null,
        evidence: JSON.stringify({ modelFieldsInEvents: hits, parentText: assistantText.join('').slice(0, 800) }),
        outcome: turn.timedOut ? 'timeout' : subagentHit ? 'model-reported' : 'model-unreported',
      };
    } else if (flag('--prompt') || FOLLOW) {
      fs.writeFileSync(fixture, 'PROBE_VALUE=17\n');
      result.prompt = await promptTurn('This is a synthetic capability check in an empty temporary folder. Do not edit files. Use your native subagent tool to launch exactly one child that reads fixture.txt in this folder with its native file-reading mechanism (a read-only shell command is allowed if no dedicated read tool exists), then returns the PROBE_VALUE. Wait for its answer and report that value. Do not read any other folder or run any other commands.');
      if (FOLLOW) {
        endTurnAt = Date.now();
        const turnText = assistantText.join('');
        const uuids = [...new Set([...(JSON.stringify(events.filter(event => event.method === 'session/update' && /tool_call/.test(event.params.update?.sessionUpdate ?? ''))) + turnText).matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)].map(match => match[0]))].filter(id => id !== parentSessionId);
        follow.childId = uuids[0] ?? null;
        followPhase = 'idle';
        await delay(FOLLOW_SECONDS * 1000);
        followPhase = 'followUp';
        const answerFrom = assistantText.length;
        const followUp = await promptTurn('Report the PROBE_VALUE your subagent returned, or say PENDING.');
        follow.followUpAnswer = followUp.timedOut ? null : assistantText.slice(answerFrom).join('');
        result.followUp = followUp;
        followPhase = 'load';
        if (result.initialize.agentCapabilities?.loadSession && follow.childId) {
          try { await rpc('session/load', { sessionId: follow.childId, cwd: root, mcpServers: [] }); follow.loadChild = 'ok'; follow.loadReplayHas17 = loadTexts.some(text => /\b17\b/.test(text)); }
          catch (error) { follow.loadChild = /not found|unsupported|method/i.test(error.message) ? 'unsupported' : 'error'; follow.loadChildError = error.message.slice(0, 300); }
        }
        followPhase = null;
        const afterText = followTexts.join('\n');
        const sawValue = /\b17\b/.test(afterText);
        const sawCompletion = follow.notificationsAfterEndTurn.some(item => /subagent|tool_call_update|completed/.test(item.kind ?? ''));
        follow.sawValueInNotifications = sawValue;
        follow.sawCompletionSignal = sawCompletion;
        follow.outcome = sawCompletion && sawValue ? 'tracked' : /\b17\b/.test(follow.followUpAnswer ?? '') ? 'partial' : 'untracked';
      }
    }
  } catch (error) {
    result.error = error.message;
    process.exitCode = 1;
  } finally {
    clearInterval(poller);
    watcher?.close();
    clearTimeout(cancelTimer);
    if (EDIT && !edit.outcome) { edit.outcome = 'error'; result.edit = edit; }
    if (CANCEL && !cancel.outcome) { cancel.outcome = 'timeout'; cancel.note = 'probe error before outcome'; result.cancel = cancel; }
    if (FOLLOW && !follow.outcome) { follow.outcome = 'untracked'; follow.note = 'probe error before outcome'; }
    if (FOLLOW) { result.follow = follow; }
    if (CHILD_MODEL && !result.childModel) { result.childModel = { requested: CHILD_MODEL, reported: null, evidence: '', outcome: 'error' }; }
    const errorText = [result.error, ...assistantText.slice(0, 40), fs.existsSync(path.join(root, 'stderr.log')) ? '' : ''].filter(Boolean).join(' ');
    if (/limit/i.test(result.error ?? '') || /(usage|session|rate) limit|hit your limit|limit (reached|resets)/i.test(errorText)) {
      result.blocked = 'rate-limit';
      for (const section of [result.edit, result.cancel, result.childModel, result.follow]) {
        if (section && section.outcome !== 'edited' && section.outcome !== 'stopped' && section.outcome !== 'tracked') { section.outcome = 'rate-limit'; }
      }
      process.exitCode = 0;
    }
    child.stdin.end();
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(3000)]);
    if (child.exitCode === null) { spawnSync('powershell.exe', ['-NoProfile', '-Command', KILL_TREE(child.pid)], { windowsHide: true }); }
    lines.close();
    stderr.end();
    if (agent === 'codex') { try { fs.unlinkSync(path.join(env.CODEX_HOME, 'auth.json')); } catch { /* checked below */ } }
    if (googleData && fs.existsSync(googleData)) { fs.rmSync(googleData, { recursive: true, maxRetries: 5, retryDelay: 200 }); }
    // Post-run checks: nothing of this run may remain. Allow up to 8 s for processes to wind down.
    let leftovers = [];
    for (let attempt = 0; attempt < 8; attempt++) {
      await delay(1000);
      const listing = spawnSync('powershell.exe', ['-NoProfile', '-Command', '$r = $env:PROBE_NEEDLE; @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($r) -and $_.ProcessId -ne $PID } | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name } }) | ConvertTo-Json -Compress'], { env: { ...process.env, PROBE_NEEDLE: path.basename(root) }, encoding: 'utf8', windowsHide: true });
      try { const parsed = JSON.parse(listing.stdout || '[]'); leftovers = Array.isArray(parsed) ? parsed : [parsed]; } catch { violations.push('process listing unreadable'); break; }
      if (!leftovers.length) { break; }
    }
    if (leftovers.length) { violations.push(`leftover processes: ${JSON.stringify(leftovers)}`); }
    if (fs.existsSync(path.join(root, 'codex-home', 'auth.json'))) { violations.push('codex-home/auth.json still present'); }
    result.postRun = { leftoverProcesses: leftovers, authCopyRemoved: !fs.existsSync(path.join(root, 'codex-home', 'auth.json')), violations };
    if (violations.length) { process.exitCode = 1; }
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ ...result, assistantText: assistantText.join('').slice(0, 4000), events }, null, 2));
  }
  console.log(JSON.stringify({ ...result, session: undefined, initialize: undefined, resultFile: path.join(root, 'result.json'), assistantText: assistantText.join('').slice(0, 600) }, null, 2));
}

const agents = argv.filter(argument => !argument.startsWith('--'));
(async () => { for (const agent of agents.length ? agents : ['claude', 'codex', 'google']) { await probe(agent); } })().catch(error => { console.error(error); process.exitCode = 1; });
