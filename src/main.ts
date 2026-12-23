import { lift } from './remill/remill.js';
import { compile, run } from './remill/compile.js';
import { runElf } from './remill/linux.js';

const elf = await (await fetch('/hello')).arrayBuffer();
const status = await runElf(elf, (text: string) => console.log(text));
console.log('exit', status); // expect "hello from wasm", then exit 0