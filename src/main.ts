import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { runImage } from "./runtime/runner.ts";
import { fetchDiskIndex } from "./runtime/disk.ts";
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

  type DiskEntry = { name: string; local?: string; global?: string; url?: string; init: string };
  const disks: DiskEntry[] = await fetch("/disks.json").then((res) => res.json()).then((data) => data.disks);
  const isLocalhost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(window.location.hostname);
  const diskUrlFor = (disk: DiskEntry) => {
    const local = disk.local ?? disk.url ?? "";
    const global = disk.global;
    // Local development serves disks from public/; deployed builds use the
    // UploadThing URL written by scripts/upload-disks.mjs (falling back to
    // the local file if no remote copy exists).
    return isLocalhost || !global ? local : global;
  };
  const diskSelect = document.getElementById("disk-select") as HTMLSelectElement;
  diskSelect.innerHTML = `<option value="" disabled selected>Select Disk</option>` + disks.map((disk, index) => `<option value="${index}">${disk.name}</option>`).join("");

  const startVmButton = document.getElementById("start-vm") as HTMLButtonElement;
  startVmButton.addEventListener("click", async () => {
    if(diskSelect.value === "") {
      term.write("\r\nPlease select a disk to boot.\r\n");
      startVmButton.disabled = false;
      return;
    }
    const selectedDisk = disks[Number(diskSelect.value)];
    if (!selectedDisk) {
      term.write("\r\nUnknown disk selected.\r\n");
      startVmButton.disabled = false;
      return;
    }
    term.clear();
    startVmButton.disabled = true;
    diskSelect.disabled = true;

    // Fetch the .disk index first (it sits at the front of the file); the
    // executable's chunks and precache are range-fetched from the same file.
    const diskUrl = diskUrlFor(selectedDisk);
    const disk = await fetchDiskIndex(diskUrl);
    fitAddon.fit();

    // Boot bin/sh from the disk in an interactive shell, and connect the
    // terminal to it. Send every key, including control characters and tab,
    // straight through to the guest so BusyBox line editing and shell
    // completion work.
    const status = await runImage(
      disk,
      selectedDisk.init || "/bin/sh",
      (t) => term.write(t),
      ["sh", "-i"],
      (writeInput, setSize) => {
        const sendSize = () => setSize(term.cols, term.rows);
        sendSize();
        const dataSubscription = term.onData((data) => writeInput(data));
        const resizeSubscription = term.onResize(({ cols, rows }) => {
          setSize(cols, rows);
        });
        const onWindowResize = () => fitAddon.fit();
        window.addEventListener("resize", onWindowResize);
        return {
          dispose() {
            dataSubscription.dispose();
            resizeSubscription.dispose();
            window.removeEventListener("resize", onWindowResize);
          },
        };
      },
      {
       
      },
      renderStatus,
    );
    console.log("exit", status);
  })
}

document.addEventListener("DOMContentLoaded", () => start());
