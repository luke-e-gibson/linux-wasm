import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { runElf } from "./runtime/runner.ts";
import type { TranspileSnapshot, TranspileStats } from "./runtime/status.ts";
import { clearFunctionCache } from "./cache/function-cache.ts";
import { clearPrecompiledCache } from "./cache/precompiled-cache.ts";

async function start() {
  const term = new Terminal({
    convertEol: true,
  });
  term.open(document.getElementById("terminal")!);

  const transpileStatusElement = document.getElementById("transpile-status")!;
  const statsElement = document.getElementById("stats")!;

  function formatDuration(milliseconds: number) {
    if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
    return `${(milliseconds / 1000).toFixed(1)} s`;
  }

  function renderStats(stats: TranspileStats) {
    statsElement.textContent = [
      `precompiled: ${stats.precompiledAvailable} loaded`,
      `precompiled hits: ${stats.precompiledHits}`,
      `cache hits: ${stats.cacheHits}`,
      `on demand: ${stats.onDemandCompiled}`,
      `compile time: ${formatDuration(stats.compileMs)}`,
      `translations: ${stats.translations}`,
      `processes: ${stats.processes}`,
    ].join(" · ");
  }

  function renderStatus(snapshot: TranspileSnapshot) {
    if (snapshot.phase === "loading") {
      transpileStatusElement.textContent = snapshot.message || "Loading...";
    } else if (snapshot.phase === "active") {
      transpileStatusElement.textContent = snapshot.message
        ? `Active — ${snapshot.message}`
        : "Active";
    } else if (snapshot.phase === "executing") {
      transpileStatusElement.textContent = snapshot.message
        ? `Executing — ${snapshot.message}`
        : "Executing";
    } else {
      transpileStatusElement.textContent = snapshot.message
        ? `Idle — ${snapshot.message}`
        : "Idle";
    }
    renderStats(snapshot.stats);
  }

  const clearCacheButton = document.getElementById(
    "clear-cache",
  ) as HTMLButtonElement;
  clearCacheButton.addEventListener("click", async () => {
    clearCacheButton.disabled = true;
    try {
      await Promise.all([clearFunctionCache(), clearPrecompiledCache()]);
      window.dispatchEvent(new Event("function-cache-cleared"));
      term.write(
        "\r\nCompiled function cache cleared. Restarting in 1 second...\r\n",
      );
      setTimeout(() => {
        window.location.reload();
      }, 1000);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      term.write(`\r\nFailed to clear compiled function cache: ${message}\r\n`);
      console.error(error);
    } finally {
      clearCacheButton.disabled = false;
    }
  });

  document.getElementById("restart-vm").addEventListener("click", (e) => {
    e.preventDefault();
    window.location.reload();
  })

  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  fitAddon.fit();

  //Load the busybox binary, the list of applets, and the disk image in parallel
  const [elf, appletList, disk] = await Promise.all([
    fetch("/busybox.elf").then((response) => {
      if (!response.ok) throw new Error(`busybox.elf: HTTP ${response.status}`);
      return response.arrayBuffer();
    }),
    fetch("/busybox-applets").then((response) => {
      if (!response.ok)
        throw new Error(`busybox-applets: HTTP ${response.status}`);
      return response.text();
    }),
    fetch("/disk.json").then((response) => {
      if (!response.ok) throw new Error(`disk.json: HTTP ${response.status}`);
      return response.json();
    }),
  ]);

  // Start the ELF binary in an interactive shell, and connect the terminal to it.
  // Send every key, including control characters and tab, straight through to
  // the guest so BusyBox line editing and shell completion work.
  const status = await runElf(
    elf,
    (t) => term.write(t),
    ["sh", "-i"],
    (writeInput) => {
      return term.onData((data) => {
        writeInput(data);
      });
    },
    {
      HOME: "/home",
      LANG: "C",
      LOGNAME: "root",
      PATH: "/bin:/usr/bin:/sbin:/usr/sbin",
      PS1: "root@linux-wasm:$PWD$ ",
      PWD: "/",
      SHELL: "/bin/sh",
      TERM: "xterm-256color",
      USER: "root",
    },
    appletList.trim().split("\n"),
    disk,
    renderStatus,
  );
  console.log("exit", status);
}

document.addEventListener("DOMContentLoaded", () => start());
