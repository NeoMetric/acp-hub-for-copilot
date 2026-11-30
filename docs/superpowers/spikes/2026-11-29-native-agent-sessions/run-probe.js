const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { runTests } = require(path.resolve('node_modules', '@vscode', 'test-electron'));

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-native-probe-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'probe.js'), 'const value = 1;\n');
  // Each tick is also logged with its time, so renderer snapshots can be matched to real emission.
  fs.writeFileSync(path.join(workspace, 'ticker.js'), [
    "const fs = require('node:fs');",
    'let n = 0;',
    "const timer = setInterval(() => { n++; fs.appendFileSync('ticks.log', `${n} ${Date.now()}\\n`); console.log(`tick ${n}`); if (n === 4) { clearInterval(timer); } }, 1500);",
  ].join('\n'));
  const userData = path.join(root, 'user-data');
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'chat.defaultChatSessionType': 'acp-hub',
    // Scratch profile only: approves exactly the harmless ticker so the run needs no click.
    // The terminal auto-approve opt-in; without it every "allow in this session" choice is greyed out.
    ...(process.env.PROBE_APPROVALS === '1' ? { 'chat.tools.terminal.enableAutoApprove': true, 'chat.tools.terminal.autoApprove.warningAccepted': true } : {}),
    ...(process.env.PROBE_TERMINAL === '1' ? { 'chat.tools.terminal.enableAutoApprove': true, 'chat.tools.terminal.autoApprove.warningAccepted': true, 'chat.tools.terminal.autoApprove': { '/^node ticker\\.js$/': true } } : {}),
  }));
  if (process.env.PROBE_APPROVALS === '1') {
    // The state a user is in after accepting the auto-approve warning once; kept in storage, not settings.
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.join(userData, 'User', 'globalStorage'), { recursive: true });
    const db = new DatabaseSync(path.join(userData, 'User', 'globalStorage', 'state.vscdb'));
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('chat.tools.terminal.autoApprove.warningAccepted', 'true');
    db.close();
  }
  console.log(`PROBE_ROOT=${root}`);
  const port = await new Promise(resolve => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
  const state = { finished: false };
  const options = {
    vscodeExecutablePath: path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
    extensionDevelopmentPath: [__dirname, path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', '661626d0e7', 'resources', 'app', 'extensions', 'copilot')],
    extensionTestsPath: path.join(__dirname, 'probe.js'),
    extensionTestsEnv: { SPIKE_LOG: path.join(root, 'spike.log'), PROBE_RESULTS: path.join(root, 'results.json') },
    launchArgs: [workspace, '--user-data-dir', userData, '--extensions-dir', path.join(root, 'extensions'),
      // PROBE_NO_PROPOSED=1 simulates a user without the argv.json line.
      ...(process.env.PROBE_NO_PROPOSED === '1' ? [] : ['--enable-proposed-api', 'neometric-spike.acp-hub-session-spike']), `--remote-debugging-port=${port}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
  };
  let execution;
  if (process.argv.includes('--normal')) {
    const stage = path.join(root, 'extension');
    fs.mkdirSync(stage);
    for (const name of ['package.json', 'extension.js', 'probe.js']) { fs.copyFileSync(path.join(__dirname, name), path.join(stage, name)); }
    const vsix = path.join(root, 'spike.vsix');
    execFileSync(process.execPath, [path.resolve('node_modules', '@vscode', 'vsce', 'vsce'), 'package', '--allow-missing-repository', '--skip-license', '-o', vsix], { cwd: stage, stdio: 'inherit', windowsHide: true });
    const app = path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', '661626d0e7', 'resources', 'app');
    execFileSync(options.vscodeExecutablePath, [path.join(app, 'out', 'cli.js'), '--user-data-dir', userData, '--extensions-dir', path.join(root, 'extensions'), '--install-extension', vsix], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true });
    const child = spawn(options.vscodeExecutablePath, options.launchArgs, { env: { ...process.env, ...options.extensionTestsEnv, PROBE_AUTORUN: '1' }, stdio: 'inherit', windowsHide: process.env.PROBE_VISIBLE !== '1' });
    execution = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => {
        if (code === 0 && fs.existsSync(path.join(root, 'complete.json'))) { resolve(); }
        else { reject(new Error(`Normal probe failed (exit ${code}); see ${root}`)); }
      });
    });
  } else { execution = runTests(options); }
  const test = execution.finally(() => { state.finished = true; });
  await Promise.all([test, require('./capture-renderer').capture(port, root, state)]);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
