import type {
  FilesystemNode,
  FilesystemSnapshot,
} from "./runtime/filesystem.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Serialize a virtual filesystem snapshot into the JSON representation shared
 * between the page and guest workers. Disk-backed lazy nodes keep their disk
 * metadata while their bytes are omitted until loaded.
 */
export function encodeFilesystemSnapshot(snapshot: FilesystemSnapshot): Uint8Array {
  const nodes: Array<[string, any]> = [];
  for (const [path, node] of snapshot.nodes) {
    const entry: any = node;
    nodes.push([
      path,
      {
        ...entry,
        data: entry.data ? Array.from(entry.data) : null,
        loaded: entry.lazyURL || entry.disk ? false : entry.loaded,
      },
    ]);
  }
  const payload: any = {
    nextInode: snapshot.nextInode,
    nodes,
  };
  const mountPoints = snapshot.mountPoints ? [...snapshot.mountPoints] : [];
  if (mountPoints.length > 0) payload.mountPoints = mountPoints;
  return encoder.encode(JSON.stringify(payload));
}

export function decodeFilesystemSnapshot(bytes: Uint8Array): FilesystemSnapshot {
  const snapshot = JSON.parse(decoder.decode(Uint8Array.from(bytes)));
  const nodes = new Map<string, FilesystemNode>();
  for (const [path, node] of snapshot.nodes as Array<[string, any]>) {
    nodes.set(path, {
      ...node,
      data: node.data === null || node.data === undefined
        ? null
        : Uint8Array.from(node.data),
    });
  }
  return {
    nextInode: snapshot.nextInode,
    nodes,
    mountPoints: new Set<string>(Array.isArray(snapshot.mountPoints) ? snapshot.mountPoints : []),
  };
}
