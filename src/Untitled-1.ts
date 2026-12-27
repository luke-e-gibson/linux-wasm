import { Runtime, loadDiskImage } from "linux-wasm";
import { Terminal } from "@xterm/xterm";

const term = new Terminal({
  cols: 80,
  rows: 24,
  cursorBlink: true,
});

const disk = await loadDiskImage("public/alpine.disk")
const runtime = new Runtime(disk, { precompile: true });
await runtime.initialize(); // Initialize the runtime

runtime.fs.mount("/tmp", new runtime.fs.MemoryFileSystem()); // Mount a temporary in-memory filesystem
runtime.fs.mount("/work", new runtime.fs.MemoryFileSystem());
runtime.fs.on("/work", "file-added", (path) => console.log(`File added to /work: ${path}`));

const termInstance = runtime.linkTerminal(term); // create a virtual terminal
const shPid = termInstance.run("/bin/sh", []); // Run the shell in the virtual terminal
shPid.onExit((code) => {
  termInstance.write(`\r\nShell exited with code ${code}\r\n`);
  console.log(`Shell exited with code ${code}`);
}); 

await runtime.start()