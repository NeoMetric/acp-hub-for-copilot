// A stand-in for an agent CLI that prints its tools: writes FAKE_OUT to stdout, then acts by FAKE_MODE.
const { setInterval } = require('node:timers');

const mode = process.env.FAKE_MODE || 'print';
const out = process.env.FAKE_OUT || '';

if (mode === 'stubborn') {
	// Ignores a polite stop and never exits; only a kill ends it.
	process.on('SIGTERM', () => undefined);
}
if (mode === 'crash') {
	process.stderr.write('fake failure\n');
	process.exit(3);
}
// Written in two pieces, so a reader must join a line split across chunks.
const middle = Math.floor(out.length / 2);
process.stdout.write(out.slice(0, middle));
setTimeout(() => {
	process.stdout.write(out.slice(middle));
	if (mode === 'print') {
		process.exit(0);
	}
	setInterval(() => undefined, 1000);
}, 50);
