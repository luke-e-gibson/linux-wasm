import { LinuxWasmError } from "./errors.ts";
import {
  fetchDiskIndex,
  readDiskFile,
  resolveDiskPath,
  type DiskChunk,
  type DiskEntry,
  type DiskFileEntry,
  type DiskIndex,
  type DiskPrecache,
} from "./runtime/disk.ts";

export type { DiskChunk, DiskEntry, DiskFileEntry, DiskPrecache };

export type LoadDiskImageOptions = {
  fetch?: (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<Response>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type DiskImage = DiskIndex & {
  readonly format: 1;
  readonly source: string;
  readonly chunkSize: number;
  readonly entries: Readonly<Record<string, Readonly<DiskEntry>>>;
  readFile(path: string): Promise<Uint8Array>;
  resolve(path: string): { path: string; entry: DiskFileEntry };
};

function resolveSource(source: string | URL): string {
  if (source instanceof URL) return source.href;
  if (typeof source !== "string" || !source) {
    throw new TypeError("disk source must be a non-empty string or URL");
  }
  const base = typeof document !== "undefined" && document.baseURI
    ? document.baseURI
    : typeof location !== "undefined" && location.href
      ? location.href
      : undefined;
  if (base) {
    try {
      return new URL(source, base).href;
    } catch {
      // Fall through and let the fetch fail with the original source.
    }
  }
  try {
    return new URL(source).href;
  } catch {
    return source;
  }
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(
    signal?.aborted ||
    (error instanceof Error && error.name === "AbortError"),
  );
}

function isFetchFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /HTTP \d+|range .* returned|beyond .* response|Failed to fetch|NetworkError|network|fetch/i
    .test(message);
}

export async function loadDiskImage(
  source: string | URL,
  options: LoadDiskImageOptions = {},
): Promise<DiskImage> {
  const resolvedSource = resolveSource(source);
  const baseFetch = options.fetch ?? (
    typeof globalThis.fetch === "function"
      ? globalThis.fetch.bind(globalThis)
      : null
  );
  if (!baseFetch) {
    throw new LinuxWasmError(
      "ERR_DISK_FETCH_FAILED",
      "fetch is unavailable in this environment",
    );
  }
  const extraHeaders = options.headers ?? {};
  const fetcher = async (
    url: string,
    init?: { headers?: Record<string, string> },
  ): Promise<any> => {
    if (options.signal?.aborted) {
      throw options.signal.reason ??
        new DOMException("The operation was aborted.", "AbortError");
    }
    const headers: Record<string, string> = {
      ...extraHeaders,
      ...(init?.headers ?? {}),
    };
    return baseFetch(url, { ...init, headers, signal: options.signal });
  };

  let index: DiskIndex;
  try {
    index = await fetchDiskIndex(resolvedSource, fetcher);
  } catch (error) {
    if (isAbort(error, options.signal)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (isFetchFailure(error)) {
      throw new LinuxWasmError("ERR_DISK_FETCH_FAILED", message, { cause: error });
    }
    throw new LinuxWasmError("ERR_DISK_FORMAT_INVALID", message, { cause: error });
  }

  const image: DiskImage = {
    ...index,
    type: "disk",
    format: 1,
    source: resolvedSource,
    chunkSize: index.chunkSize,
    entries: index.entries,
    async readFile(path: string): Promise<Uint8Array> {
      try {
        return await readDiskFile(index, path, fetcher);
      } catch (error) {
        if (isAbort(error, options.signal)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (/is a directory/i.test(message)) {
          throw new LinuxWasmError("ERR_DISK_NOT_A_FILE", message, { cause: error });
        }
        if (/not found in/i.test(message)) {
          throw new LinuxWasmError("ERR_DISK_PATH_NOT_FOUND", message, { cause: error });
        }
        if (/SHA-256/i.test(message)) {
          throw new LinuxWasmError("ERR_DISK_CHECKSUM_MISMATCH", message, { cause: error });
        }
        if (isFetchFailure(error)) {
          throw new LinuxWasmError("ERR_DISK_FETCH_FAILED", message, { cause: error });
        }
        throw new LinuxWasmError("ERR_DISK_FORMAT_INVALID", message, { cause: error });
      }
    },
    resolve(path: string) {
      try {
        return resolveDiskPath(index, path);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/is a directory/i.test(message)) {
          throw new LinuxWasmError("ERR_DISK_NOT_A_FILE", message, { cause: error });
        }
        throw new LinuxWasmError("ERR_DISK_PATH_NOT_FOUND", message, { cause: error });
      }
    },
  };
  return image;
}
