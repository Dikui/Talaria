import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  EncryptedCredentialSlotSummary,
  SaveEncryptedCredentialInput,
} from "../shared/bridge.js";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface StoredCredentialEntry {
  readonly slotId: string;
  readonly venue: "binance" | "okx";
  readonly label: string;
  readonly updatedTs: number;
  readonly encryptedWithSafeStorage: boolean;
  readonly cipherBase64: string;
}

interface PersistedCredentialFile {
  readonly version: 1;
  readonly slots: readonly StoredCredentialEntry[];
}

export interface DecryptedCredentialSecret {
  readonly slotId: string;
  readonly venue: "binance" | "okx";
  readonly label: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase?: string;
  readonly updatedTs: number;
}

/**
 * Local OS keychain/safeStorage encrypted credential vault for Electron main process.
 * Strictly refuses plaintext storage when OS safeStorage encryption is unavailable,
 * and NEVER exposes decrypted secrets across IPC `listSlots`.
 */
export class SafeStorageCredentialVault {
  private readonly filePath: string;
  private readonly safeStorage: SafeStorageLike;
  private readonly now: () => number;

  constructor(options: {
    readonly filePath: string;
    readonly safeStorage: SafeStorageLike;
    readonly now?: () => number;
  }) {
    this.filePath = options.filePath;
    this.safeStorage = options.safeStorage;
    this.now = options.now ?? (() => Date.now());
  }

  private readEntries(): StoredCredentialEntry[] {
    if (!existsSync(this.filePath)) {
      return [];
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as PersistedCredentialFile;
      if (!parsed || !Array.isArray(parsed.slots)) {
        return [];
      }
      return parsed.slots.filter(
        (s) =>
          s &&
          typeof s.slotId === "string" &&
          (s.venue === "binance" || s.venue === "okx") &&
          typeof s.cipherBase64 === "string" &&
          s.encryptedWithSafeStorage === true,
      );
    } catch {
      return [];
    }
  }

  private writeEntries(entries: readonly StoredCredentialEntry[]): void {
    const dir = path.dirname(path.resolve(this.filePath));
    mkdirSync(dir, { recursive: true });
    const payload: PersistedCredentialFile = {
      version: 1,
      slots: entries,
    };
    writeFileSync(this.filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX mock filesystems
    }
  }

  listSlots(): readonly EncryptedCredentialSlotSummary[] {
    return this.readEntries().map((entry) => ({
      slotId: entry.slotId,
      venue: entry.venue,
      label: entry.label,
      updatedTs: entry.updatedTs,
      encryptedWithSafeStorage: entry.encryptedWithSafeStorage,
    }));
  }

  saveSlot(input: SaveEncryptedCredentialInput): EncryptedCredentialSlotSummary {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error(
        "SAFE_STORAGE_UNAVAILABLE: OS safeStorage encryption is unavailable; refusing plaintext API credential write",
      );
    }
    const slotId = input.slotId.trim();
    const label = input.label.trim();
    const apiKey = input.apiKey.trim();
    const apiSecret = input.apiSecret.trim();
    const passphrase = input.passphrase?.trim();
    if (!slotId || !label || !apiKey || !apiSecret) {
      throw new Error("slotId, label, apiKey, and apiSecret must be non-empty");
    }
    if (input.venue === "okx" && !passphrase) {
      throw new Error("OKX API credentials require passphrase");
    }

    const secretPayload = JSON.stringify({
      apiKey,
      apiSecret,
      ...(passphrase ? { passphrase } : {}),
    });
    const cipherBuf = this.safeStorage.encryptString(secretPayload);
    const updatedTs = this.now();
    const nextEntry: StoredCredentialEntry = {
      slotId,
      venue: input.venue,
      label,
      updatedTs,
      encryptedWithSafeStorage: true,
      cipherBase64: cipherBuf.toString("base64"),
    };

    const existing = this.readEntries().filter((s) => s.slotId !== slotId);
    existing.push(nextEntry);
    this.writeEntries(existing);

    return {
      slotId: nextEntry.slotId,
      venue: nextEntry.venue,
      label: nextEntry.label,
      updatedTs: nextEntry.updatedTs,
      encryptedWithSafeStorage: true,
    };
  }

  deleteSlot(slotId: string): boolean {
    const normalized = slotId.trim();
    const entries = this.readEntries();
    const next = entries.filter((s) => s.slotId !== normalized);
    if (next.length === entries.length) {
      return false;
    }
    this.writeEntries(next);
    return true;
  }

  /** Main-process internal decryption helper — NEVER bound to any IPC handler. */
  readDecryptedSlot(slotId: string): DecryptedCredentialSecret | null {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error("SAFE_STORAGE_UNAVAILABLE: OS safeStorage encryption is unavailable");
    }
    const entry = this.readEntries().find((s) => s.slotId === slotId.trim());
    if (!entry) return null;
    const plain = this.safeStorage.decryptString(Buffer.from(entry.cipherBase64, "base64"));
    const decoded = JSON.parse(plain) as {
      apiKey: string;
      apiSecret: string;
      passphrase?: string;
    };
    return {
      slotId: entry.slotId,
      venue: entry.venue,
      label: entry.label,
      apiKey: decoded.apiKey,
      apiSecret: decoded.apiSecret,
      ...(decoded.passphrase ? { passphrase: decoded.passphrase } : {}),
      updatedTs: entry.updatedTs,
    };
  }
}
