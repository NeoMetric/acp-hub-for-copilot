const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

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
    env.INITIAL_AGENT_MODE = 'read-only';
    env.CODEX_CONFIG = JSON.stringify({ features: { multi_agent: true, shell_tool: true, unified_exec: true }, agents: { enabled: true } });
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
  const result = { agent, version, root, pid: child.pid };
  const lines = readline.createInterface({ input: child.stdout });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const rejectPending = error => { for (const request of pending.values()) { request.reject(error); } pending.clear(); };
  child.on('error', rejectPending);
  child.on('exit', code => rejectPending(new Error(`Agent exited with ${code}`)));
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { events.push({ invalidJson: line.slice(0, 200) }); return; }
    if (message.method) {
      events.push({ method: message.method, params: message.params });
      if (message.id !== undefined) {
        if (message.method === 'session/request_permission') {
          const call = message.params.toolCall;
          const command = call?.rawInput?.command?.replace(/\\+/g, '\\');
          const fixtureRead = call?.rawInput?.cwd === root && typeof command === 'string'
            && /^"[^"\r\n]+\\pwsh\.exe" -Command "Get-Content -LiteralPath \.\\fixture\.txt"$/.test(command);
          const option = fixtureRead && message.params.options.find(option => option.kind === 'allow_once');
          events.push({ permissionDecision: option ? 'allow_once (exact synthetic fixture read)' : 'cancelled' });
          send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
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
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, method === 'session/prompt' ? 120000 : 60000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    send({ id, method, params });
  });
  try {
    const init = await rpc('initialize', {
      protocolVersion: 1, clientInfo: { name: 'native-execution-probe', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, subagents: {}, _meta: { terminal_output: true, terminal_output_delta: true } },
    });
    result.initialize = { protocolVersion: init.protocolVersion, agentInfo: init.agentInfo, agentCapabilities: init.agentCapabilities, authMethods: init.authMethods?.map(method => ({ id: method.id, name: method.name })) };
    const session = await rpc('session/new', {
      cwd: root, mcpServers: [],
      ...(agent === 'claude' ? { _meta: { claudeCode: { options: { tools: ['Read', 'Agent'], strictMcpConfig: true, settingSources: [], persistSession: false, promptSuggestions: false } } } } : {}),
    });
    result.session = session;
    if (process.argv.includes('--prompt')) {
      fs.writeFileSync(path.join(root, 'fixture.txt'), 'PROBE_VALUE=17\n');
      result.prompt = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'This is a synthetic capability check in an empty temporary folder. Do not edit files. Use your native subagent tool to launch exactly one child that reads fixture.txt in this folder with its native file-reading mechanism (a read-only shell command is allowed if no dedicated read tool exists), then returns the PROBE_VALUE. Wait for its answer and report that value. Do not read any other folder or run any other commands.' }] });
    }
  } catch (error) {
    result.error = error.message;
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ ...result, events }, null, 2));
    child.stdin.end();
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(3000)]);
    if (child.exitCode === null) {
      spawnSync('powershell.exe', ['-NoProfile', '-Command', `$all = Get-CimInstance Win32_Process; $ids = [System.Collections.Generic.List[int]]::new(); $ids.Add(${child.pid}); for ($i=0; $i -lt $ids.Count; $i++) { foreach ($p in $all) { if ($p.ParentProcessId -eq $ids[$i]) { $ids.Add([int]$p.ProcessId) } } }; foreach ($id in ($ids | Sort-Object -Descending)) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }`], { windowsHide: true });
    }
    lines.close();
    stderr.end();
    if (agent === 'codex') { fs.unlinkSync(path.join(env.CODEX_HOME, 'auth.json')); }
    if (googleData && fs.existsSync(googleData)) { fs.rmSync(googleData, { recursive: true, maxRetries: 5, retryDelay: 200 }); }
  }
  console.log(JSON.stringify(result, null, 2));
}

const agents = process.argv.slice(2).filter(argument => !argument.startsWith('--'));
(async () => { for (const agent of agents.length ? agents : ['claude', 'codex', 'google']) { await probe(agent); } })().catch(error => { console.error(error); process.exitCode = 1; });
