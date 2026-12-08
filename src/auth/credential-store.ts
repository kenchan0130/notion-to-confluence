import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Where secrets (the browser session) live. Values are never logged.
 * Default: the OS keyring. The file store exists only for CI / headless Linux
 * without a Secret Service, behind an explicit `--insecure-file-store` flag.
 */
export interface CredentialStore {
  readonly kind: "keyring" | "file" | "memory";
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  /** true if something was deleted. */
  delete(account: string): Promise<boolean>;
}

export const KEYRING_SERVICE = "n2c";

/** macOS Keychain / Windows Credential Manager / Linux Secret Service via @napi-rs/keyring. */
export class KeyringStore implements CredentialStore {
  readonly kind = "keyring" as const;
  private mod?: Promise<typeof import("@napi-rs/keyring")>;

  constructor(private readonly service = KEYRING_SERVICE) {}

  private entry(account: string) {
    // Loaded lazily so commands that never touch credentials do not load the native module.
    this.mod ??= import("@napi-rs/keyring");
    return this.mod.then((m) => new m.AsyncEntry(this.service, account));
  }

  async get(account: string): Promise<string | null> {
    return (await this.entry(account)).getPassword();
  }

  async set(account: string, value: string): Promise<void> {
    await (await this.entry(account)).setPassword(value);
  }

  async delete(account: string): Promise<boolean> {
    return (await this.entry(account)).deletePassword();
  }
}

/** Plain files with 0600 permissions. Insecure: opt-in only. */
export class FileStore implements CredentialStore {
  readonly kind = "file" as const;

  constructor(private readonly dir = ".n2c/insecure-credentials") {}

  private path(account: string) {
    return join(this.dir, encodeURIComponent(account));
  }

  async get(account: string): Promise<string | null> {
    try {
      return await readFile(this.path(account), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async set(account: string, value: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const p = this.path(account);
    await writeFile(p, value, { mode: 0o600 });
    await chmod(p, 0o600);
  }

  async delete(account: string): Promise<boolean> {
    const existed = (await this.get(account)) !== null;
    await rm(this.path(account), { force: true });
    return existed;
  }
}

/** For tests. */
export class MemoryStore implements CredentialStore {
  readonly kind = "memory" as const;
  readonly data = new Map<string, string>();

  async get(account: string) {
    return this.data.get(account) ?? null;
  }

  async set(account: string, value: string) {
    this.data.set(account, value);
  }

  async delete(account: string) {
    return this.data.delete(account);
  }
}

export function createCredentialStore(opts: { insecureFileStore?: boolean; fileStoreDir?: string }): CredentialStore {
  return opts.insecureFileStore ? new FileStore(opts.fileStoreDir) : new KeyringStore();
}
