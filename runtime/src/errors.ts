export type LinuxWasmErrorCode =
  | "ERR_ENVIRONMENT_UNSUPPORTED"
  | "ERR_DISK_FETCH_FAILED"
  | "ERR_DISK_FORMAT_INVALID"
  | "ERR_DISK_PATH_NOT_FOUND"
  | "ERR_DISK_NOT_A_FILE"
  | "ERR_DISK_CHECKSUM_MISMATCH"
  | "ERR_RUNTIME_NOT_INITIALIZED"
  | "ERR_RUNTIME_ALREADY_STARTED"
  | "ERR_RUNTIME_STOPPED"
  | "ERR_RUNTIME_FAILED"
  | "ERR_NO_INIT_PROCESS"
  | "ERR_INVALID_PATH"
  | "ERR_INVALID_MOUNT"
  | "ERR_NOT_DIRECTORY"
  | "ERR_NOT_MOUNTED"
  | "ERR_FILESYSTEM_IN_USE"
  | "ERR_TERMINAL_DISPOSED"
  | "ERR_TERMINAL_BUSY"
  | "ERR_NO_SPACE";

export type PosixErrnoName =
  | "EPERM"
  | "ENOENT"
  | "EBADF"
  | "EACCES"
  | "EEXIST"
  | "EXDEV"
  | "EBUSY"
  | "ENOTDIR"
  | "EISDIR"
  | "EINVAL"
  | "ENOSPC"
  | "ENOTEMPTY"
  | "EOPNOTSUPP";

const ERRNO_NAMES: Record<number, PosixErrnoName> = {
  1: "EPERM",
  2: "ENOENT",
  9: "EBADF",
  13: "EACCES",
  17: "EEXIST",
  18: "EXDEV",
  16: "EBUSY",
  20: "ENOTDIR",
  21: "EISDIR",
  22: "EINVAL",
  28: "ENOSPC",
  39: "ENOTEMPTY",
  95: "EOPNOTSUPP",
};

const POSIX_MESSAGES: Record<PosixErrnoName, string> = {
  EPERM: "operation not permitted",
  ENOENT: "no such file or directory",
  EBADF: "bad file descriptor",
  EACCES: "permission denied",
  EEXIST: "file exists",
  EXDEV: "invalid cross-device link",
  EBUSY: "device or resource busy",
  ENOTDIR: "not a directory",
  EISDIR: "is a directory",
  EINVAL: "invalid argument",
  ENOSPC: "no space left on device",
  ENOTEMPTY: "directory not empty",
  EOPNOTSUPP: "operation not supported",
};

export class LinuxWasmError extends Error {
  readonly code: LinuxWasmErrorCode | PosixErrnoName;
  readonly cause?: unknown;

  constructor(
    code: LinuxWasmErrorCode | PosixErrnoName,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = "LinuxWasmError";
    this.code = code;
    if (options && "cause" in options) this.cause = options.cause;
  }
}

export function posixError(errno: number, detail?: string): LinuxWasmError {
  const code = ERRNO_NAMES[Math.abs(errno)] ?? "EINVAL";
  const message = detail ? `${code}: ${detail}` : `${code}: ${POSIX_MESSAGES[code]}`;
  return new LinuxWasmError(code, message);
}

export function posixCode(errno: number): PosixErrnoName {
  return ERRNO_NAMES[Math.abs(errno)] ?? "EINVAL";
}

export function posixErrorMessage(code: PosixErrnoName): string {
  return POSIX_MESSAGES[code];
}
