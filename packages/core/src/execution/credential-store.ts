import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface VenueCredentials {
  readonly venue: string;
  readonly slotId: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase?: string;
  readonly testnet?: boolean;
  readonly updatedTs: number;
}

export interface VenueCredentialSlotInfo {
  readonly slotId: string;
  readonly venue: string;
  readonly keyHint: string;
  readonly hasPassphrase: boolean;
  readonly testnet: boolean;
  readonly updatedTs: number;
}

export interface SecretCipher {
  encrypt(plaintext: Buffer): Buffer;
  decrypt(ciphertext: Buffer): Buffer;
}

export class AesGcmSecretCipher implements SecretCipher {
  private readonly key: Buffer;

  constructor(secretOrKey: Buffer | string) {
    if (Buffer.isBuffer(secretOrKey) && secretOrKey.length === 32) {
      this.key = secretOrKey;
    } else {
      const input = Buffer.isBuffer(secretOrKey) ? secretOrKey.toString("hex") : secretOrKey;
      this.key = scryptSync(input, "talaria-v2-execution-vault-salt", 32);
    }
  }

  encrypt(plaintext: Buffer): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]);
  }

  decrypt(ciphertext: Buffer): Buffer {
    if (ciphertext.length < 28) {
      throw new Error("Invalid encrypted payload length");
    }
    const iv = ciphertext.subarray(0, 12);
    const tag = ciphertext.subarray(12, 28);
    const data = ciphertext.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  }
}

export interface ExecutionCredentialVault {
  setCredentials(creds: VenueCredentials): VenueCredentialSlotInfo;
  getCredentials(slotId: string): VenueCredentials | null;
  deleteCredentials(slotId: string): boolean;
  listCredentialSlots(): readonly VenueCredentialSlotInfo[];
}

interface StoredEncryptedVaultFile {
  readonly version: 1;
  readonly slots: Record<string, string>;
}

function maskApiKey(apiKey: string): string {
  if (apiKey.length <= 8) {
    return "****";
  }
  return `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}`;
}

function toSlotInfo(creds: VenueCredentials): VenueCredentialSlotInfo {
  return {
    slotId: creds.slotId,
    venue: creds.venue,
    keyHint: maskApiKey(creds.apiKey),
    hasPassphrase: Boolean(creds.passphrase),
    testnet: creds.testnet === true,
    updatedTs: creds.updatedTs,
  };
}

export class EncryptedFileCredentialVault implements ExecutionCredentialVault {
  private readonly filePath: string;
  private readonly cipher: SecretCipher;
  private slots: Record<string, string> = {};

  constructor(options: {
    readonly filePath: string;
    readonly cipher?: SecretCipher;
    readonly keyFilePath?: string;
  }) {
    this.filePath = options.filePath;
    mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    if (options.cipher) {
      this.cipher = options.cipher;
    } else {
      const keyPath = options.keyFilePath ?? `${this.filePath}.key`;
      let keyBuf: Buffer;
      if (existsSync(keyPath)) {
        keyBuf = Buffer.from(readFileSync(keyPath, "utf8").trim(), "hex");
      } else {
        keyBuf = randomBytes(32);
        writeFileSync(keyPath, `${keyBuf.toString("hex")}\n`, { mode: 0o600 });
        try {
          chmodSync(keyPath, 0o600);
        } catch {
          // Ignore chmod error on platforms without POSIX modes.
        }
      }
      this.cipher = new AesGcmSecretCipher(keyBuf);
    }
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) {
      this.slots = {};
      return;
    }
    const raw = readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredEncryptedVaultFile>;
    this.slots = parsed.slots && typeof parsed.slots === "object" ? { ...parsed.slots } : {};
  }

  private persist(): void {
    const payload: StoredEncryptedVaultFile = {
      version: 1,
      slots: this.slots,
    };
    writeFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod error on platforms without POSIX modes.
    }
  }

  setCredentials(creds: VenueCredentials): VenueCredentialSlotInfo {
    if (!creds.slotId.trim() || !creds.apiKey.trim() || !creds.apiSecret.trim()) {
      throw new TypeError("slotId, apiKey, and apiSecret must be non-empty");
    }
    const encrypted = this.cipher.encrypt(Buffer.from(JSON.stringify(creds), "utf8"));
    this.slots[creds.slotId] = encrypted.toString("base64");
    this.persist();
    return toSlotInfo(creds);
  }

  getCredentials(slotId: string): VenueCredentials | null {
    const encoded = this.slots[slotId];
    if (!encoded) {
      return null;
    }
    const plain = this.cipher.decrypt(Buffer.from(encoded, "base64"));
    return JSON.parse(plain.toString("utf8")) as VenueCredentials;
  }

  deleteCredentials(slotId: string): boolean {
    if (!(slotId in this.slots)) {
      return false;
    }
    delete this.slots[slotId];
    this.persist();
    return true;
  }

  listCredentialSlots(): readonly VenueCredentialSlotInfo[] {
    const result: VenueCredentialSlotInfo[] = [];
    for (const slotId of Object.keys(this.slots).sort()) {
      const creds = this.getCredentials(slotId);
      if (creds) {
        result.push(toSlotInfo(creds));
      }
    }
    return result;
  }
}
