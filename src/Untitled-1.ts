import { Runtime, loadDiskImage, TailscaleNetworking } from "linux-wasm";
import { Terminal } from "xterm";

const disk = await loadDiskImage("public/alpine.disk")
const runtime = new Runtime(disk, { precompile: true });

const term = new Terminal({
  cols: 80,
  rows: 24,
  cursorBlink: true,
});

const termInstance = runtime.linkTerminal("terminal1", term);
await runtime.start()

const shPid = termInstance.run("/bin/sh", []);

shPid.onExit((code) => {
  console.log(`Shell exited with code ${code}`);
  termInstance.write(`\r\nShell exited with code ${code}\r\n`);
});

runtime.fs.mount("/work", new runtime.fs.MemoryFileSystem());
runtime.fs.on("/work", "file-added", (path) => {
  console.log(`File added: ${path}`);
});