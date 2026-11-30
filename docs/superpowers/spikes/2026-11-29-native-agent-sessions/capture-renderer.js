const fs = require('node:fs');
const path = require('node:path');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Runs in the scratch window's renderer on every poll. Acts only on the approval probe's own cards:
 * card 1 picks "Allow Exact Command Line in this Session" from the Allow menu, every later card is
 * skipped, so a later "yes" can only come from the session grant being reused.
 */
const APPROVAL_DRIVER = `(() => {
  const P = window.__probe ??= { n: 0, log: [], pendingAt: 0 };
  const fire = el => { for (const t of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
  const cardOf = el => { for (let e = el; e && e !== document.body; e = e.parentElement) { if (e.innerText?.includes('native-session-probe')) return e; } };
  if (P.pendingAt) {
    const items = [...document.querySelectorAll('.monaco-menu .action-item')];
    const target = items.find(i => i.textContent.trim().startsWith('Allow Exact Command Line in this Session'));
    if (target) {
      const disabled = target.classList.contains('disabled') || !!target.querySelector('.disabled');
      P.log.push({ at: Date.now(), event: 'menu', disabled, items: items.map(i => i.textContent.trim() + (i.classList.contains('disabled') || i.querySelector('.disabled') ? ' [disabled]' : '')) });
      fire(target.querySelector('.action-label') ?? target);
      P.pendingAt = 0;
    } else if (Date.now() - P.pendingAt > 5000) { P.log.push({ at: Date.now(), event: 'menu-missing' }); P.pendingAt = 0; }
    return;
  }
  const skip = [...document.querySelectorAll('.monaco-button')].find(b => b.textContent.trim() === 'Skip' && b.offsetParent && !b.dataset.probeSeen && cardOf(b));
  if (!skip) return;
  skip.dataset.probeSeen = '1';
  P.n++;
  P.log.push({ at: Date.now(), event: 'card', n: P.n });
  if (P.n === 1) {
    const toggle = cardOf(skip).querySelector('.monaco-dropdown-button');
    if (toggle) { fire(toggle); P.pendingAt = Date.now(); } else { P.log.push({ at: Date.now(), event: 'no-dropdown' }); fire(skip); }
  } else { fire(skip); }
})();`;

exports.capture = async (port, root, state) => {
  let target;
  const deadline = Date.now() + 20000;
  while (!target && !state.finished && Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = targets.find(entry => entry.type === 'page' && entry.url.startsWith('vscode-file:'));
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') { throw error; }
    }
    if (!target) { await delay(100); }
  }
  if (!target) { throw new Error('No renderer on the isolated probe debugging port'); }
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener('message', event => {
    const response = JSON.parse(event.data);
    const request = pending.get(response.id);
    if (!request) { return; }
    pending.delete(response.id);
    if (response.error) { request.reject(new Error(JSON.stringify(response.error))); }
    else { request.resolve(response.result); }
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) { request.reject(new Error('Renderer closed')); }
    pending.clear();
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 5000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const snapshots = [];
  let previous;
  try {
    while (!state.finished && socket.readyState === WebSocket.OPEN) {
      const response = await rpc('Runtime.evaluate', {
        expression: (process.env.PROBE_TERMINAL === '1'
          ? '(() => { const t = document.body?.innerText ?? ""; if (t.includes("node ticker.js") && /Run \\w+ command\\?/.test(t)) { const b = [...document.querySelectorAll(".monaco-button")].find(e => e.textContent.trim() === "Allow"); if (b && !b.dataset.probeClicked) { b.dataset.probeClicked = "1"; b.click(); } } })();'
          : '') + (process.env.PROBE_APPROVALS === '1' ? APPROVAL_DRIVER : '') + '(() => { if (!document.body) return null; for (const e of document.querySelectorAll(".chat-used-context [aria-expanded=false]")) { if (!e.dataset.probeExpanded) { e.dataset.probeExpanded="1"; e.click(); } } return JSON.stringify({probeLog: window.__probe?.log, text: document.body.innerText, cards: [...document.querySelectorAll(".chat-tool-invocation-part, .chat-terminal-tool-progress-part, .chat-subagent-part")].map(e => ({className:e.className,text:e.textContent,visibleText:e.innerText,nested:!!e.parentElement.closest(".chat-subagent-part")}))}); })()',
        returnByValue: true,
      });
      if (response.exceptionDetails) { throw new Error(JSON.stringify(response.exceptionDetails)); }
      const value = response.result.value;
      if (value && value !== previous) {
        snapshots.push({ at: Date.now(), ...JSON.parse(value) });
        fs.writeFileSync(path.join(root, 'renderer.json'), JSON.stringify(snapshots, null, 2));
        previous = value;
      }
      await delay(150);
    }
  } catch (error) {
    if (!state.finished && !(error.message === 'Renderer closed' && fs.existsSync(path.join(root, 'complete.json')))) { throw error; }
    fs.writeFileSync(path.join(root, 'renderer-shutdown.txt'), error.message);
  } finally {
    socket.close();
  }
};
