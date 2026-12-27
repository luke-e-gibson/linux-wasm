import type { FilesystemNode, VirtualFilesystem } from "./filesystem.ts";

export type FsEventName =
  | "file-added"
  | "file-changed"
  | "file-removed"
  | "directory-added"
  | "directory-removed";

export type FsMutation = {
  event: FsEventName;
  path: string;
};

type NodeSummary = {
  type: FilesystemNode["type"];
  ino: number;
  mode: number;
  size: number;
  mtimeSec: number;
  mtimeNsec: number;
  target: string | null;
  data: Uint8Array | null;
  lazy: boolean;
};

function summarizeNode(node: FilesystemNode): NodeSummary {
  const entry: any = node;
  const lazy = Boolean(entry.disk || entry.lazyURL);
  return {
    type: node.type,
    ino: node.ino,
    mode: node.mode,
    size: node.type === "file"
      ? (entry.data?.length ?? entry.size ?? 0)
      : 0,
    mtimeSec: entry.mtimeSec ?? 0,
    mtimeNsec: entry.mtimeNsec ?? 0,
    target: node.type === "symlink" ? node.target : null,
    data: node.type === "file" ? (entry.data ?? null) : null,
    lazy,
  };
}

export function summarizeFilesystem(
  filesystem: VirtualFilesystem,
): Map<string, NodeSummary> {
  const summaries = new Map<string, NodeSummary>();
  for (const [path, node] of filesystem.nodes) {
    summaries.set(path, summarizeNode(node));
  }
  return summaries;
}

function fileChanged(before: NodeSummary, after: NodeSummary): boolean {
  if (before.type !== "file" || after.type !== "file") {
    return before.type !== after.type ||
      before.mode !== after.mode ||
      before.target !== after.target;
  }
  if (before.data === after.data) {
    return before.size !== after.size ||
      before.mode !== after.mode ||
      before.mtimeSec !== after.mtimeSec ||
      before.mtimeNsec !== after.mtimeNsec;
  }
  // Loading a disk-backed lazy file materializes its bytes. That is not a
  // mutation: the modification time and size are unchanged.
  if (before.lazy && before.data === null &&
      before.size === after.size &&
      before.mtimeSec === after.mtimeSec &&
      before.mtimeNsec === after.mtimeNsec) {
    return false;
  }
  return true;
}

function addedEvent(node: NodeSummary): FsEventName {
  return node.type === "directory" ? "directory-added" : "file-added";
}

function removedEvent(node: NodeSummary): FsEventName {
  return node.type === "directory" ? "directory-removed" : "file-removed";
}

function suppressDescendants(events: FsMutation[]): FsMutation[] {
  const addedDirs = events
    .filter((entry) => entry.event === "directory-added")
    .map((entry) => entry.path);
  const removedDirs = events
    .filter((entry) => entry.event === "directory-removed")
    .map((entry) => entry.path);
  const isDescendant = (path: string, parent: string) =>
    path.length > parent.length + 1 &&
    path.startsWith(parent === "/" ? "/" : `${parent}/`);
  return events.filter((entry) => {
    if (entry.event === "directory-added" || entry.event === "file-added") {
      return !addedDirs.some((dir) => isDescendant(entry.path, dir));
    }
    if (entry.event === "directory-removed" || entry.event === "file-removed") {
      return !removedDirs.some((dir) => isDescendant(entry.path, dir));
    }
    return true;
  });
}

export function diffFilesystemSummaries(
  before: Map<string, NodeSummary>,
  after: Map<string, NodeSummary>,
): FsMutation[] {
  const events: FsMutation[] = [];
  for (const [path, previous] of before) {
    const current = after.get(path);
    if (!current) {
      events.push({ event: removedEvent(previous), path });
    } else if (current.ino !== previous.ino) {
      events.push({ event: removedEvent(previous), path });
    }
  }
  for (const [path, current] of after) {
    const previous = before.get(path);
    if (!previous || previous.ino !== current.ino) {
      events.push({ event: addedEvent(current), path });
    }
  }
  for (const [path, current] of after) {
    const previous = before.get(path);
    if (previous && previous.ino === current.ino && current.type === "file" &&
        fileChanged(previous, current)) {
      events.push({ event: "file-changed", path });
    }
  }
  return suppressDescendants(events);
}
