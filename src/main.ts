import "@xterm/xterm/css/xterm.css"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"

import { runElf } from './remill/runner.js';

const term = new Terminal();
term.open(document.getElementById('terminal')!);

const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
fitAddon.fit();

const elf = await (await fetch('/musl')).arrayBuffer();
const status = await runElf(elf, (t) => term.write(t), ['echo', 'hello']);
console.log('exit', status);