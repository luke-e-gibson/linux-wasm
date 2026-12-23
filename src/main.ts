import "@xterm/xterm/css/xterm.css"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"

import { runElf } from './remill/runner.js';

const term = new Terminal({
  convertEol: true,
});
term.open(document.getElementById('terminal')!);

const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
fitAddon.fit();

const elf = await (await fetch('/busybox')).arrayBuffer();
term.write('Running: echo "Hello, World!"\r\n');
const status = await runElf(elf, (t) => term.write(t), ['busybox']);
console.log('exit', status);