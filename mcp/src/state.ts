/**
 * Durable state for one-time keys.
 *
 * FileKeyStore implements the SDK's KeyStore with a JSON file that is rewritten atomically (temp file, fsync,
 * rename) on every set(). A leaf reservation therefore reaches the disk BEFORE anything is signed with it, so a
 * crash or restart can never hand out the same one-time key twice.
 *
 * ProcessLock makes sure only one server process signs with a given session tree at a time.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  openSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import type { KeyStore } from "../../sdk/src/account.js";

export class FileKeyStore implements KeyStore {
  private data: Record<string, string>;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.data = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  }

  get(key: string): string | null {
    return this.data[key] ?? null;
  }

  set(key: string, value: string): void {
    this.data[key] = value;
    const tmp = `${this.path}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(this.data, null, 1));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class ProcessLock {
  private held = false;
  constructor(readonly path: string) {}

  acquire() {
    if (this.held) return;
    mkdirSync(dirname(this.path), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.path, "wx", 0o600);
        writeFileSync(fd, String(process.pid));
        closeSync(fd);
        this.held = true;
        const release = () => this.release();
        process.once("exit", release);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number(readFileSync(this.path, "utf8").trim());
        if (pid && pid !== process.pid && alive(pid)) {
          throw new Error(`another process (pid ${pid}) is signing with this session key (lock ${this.path})`);
        }
        unlinkSync(this.path); // stale lock
      }
    }
    throw new Error(`could not take lock ${this.path}`);
  }

  release() {
    if (!this.held) return;
    this.held = false;
    try {
      unlinkSync(this.path);
    } catch {}
  }
}
