import { inflateRawSync } from "node:zlib";

export interface ZipEntryText {
  readonly fileName: string;
  readonly text: string;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      return i;
    }
  }
  return -1;
}

/**
 * Pure-Node in-memory ZIP archive reader supporting Stored (0) and Deflate (8) entries.
 * Used to parse OKX and Binance official compressed historical CSV/JSON archives.
 */
export function extractZipTextEntries(archive: Uint8Array | Buffer): readonly ZipEntryText[] {
  const buf = Buffer.isBuffer(archive) ? archive : Buffer.from(archive);
  if (buf.length < 22) {
    throw new RangeError(`ZIP buffer too short (${buf.length} bytes)`);
  }

  const eocdOffset = findEocdOffset(buf);
  const out: ZipEntryText[] = [];

  if (eocdOffset >= 0) {
    const entryCount = buf.readUInt16LE(eocdOffset + 10);
    let cdOffset = buf.readUInt32LE(eocdOffset + 16);

    for (let i = 0; i < entryCount && cdOffset + 46 <= buf.length; i += 1) {
      if (buf.readUInt32LE(cdOffset) !== CENTRAL_DIR_HEADER_SIG) {
        break;
      }
      const method = buf.readUInt16LE(cdOffset + 10);
      const compressedSize = buf.readUInt32LE(cdOffset + 20);
      const fileNameLen = buf.readUInt16LE(cdOffset + 28);
      const extraLen = buf.readUInt16LE(cdOffset + 30);
      const commentLen = buf.readUInt16LE(cdOffset + 32);
      const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
      const fileName = buf
        .subarray(cdOffset + 46, cdOffset + 46 + fileNameLen)
        .toString("utf8");

      cdOffset += 46 + fileNameLen + extraLen + commentLen;

      if (fileName.endsWith("/") || localHeaderOffset + 30 > buf.length) {
        continue;
      }
      if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
        continue;
      }
      const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > buf.length) {
        continue;
      }
      const compressedSlice = buf.subarray(dataStart, dataEnd);
      const raw =
        method === 0
          ? compressedSlice
          : method === 8
            ? inflateRawSync(compressedSlice)
            : null;
      if (raw !== null) {
        out.push({ fileName, text: raw.toString("utf8") });
      }
    }
    return out;
  }

  // Fallback: scan local file headers sequentially
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === LOCAL_FILE_HEADER_SIG) {
    const method = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const fileNameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const fileName = buf.subarray(offset + 30, offset + 30 + fileNameLen).toString("utf8");
    const dataStart = offset + 30 + fileNameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      break;
    }
    const slice = buf.subarray(dataStart, dataEnd);
    const raw =
      method === 0 ? slice : method === 8 ? inflateRawSync(slice) : null;
    if (raw !== null && !fileName.endsWith("/")) {
      out.push({ fileName, text: raw.toString("utf8") });
    }
    offset = dataEnd;
  }

  return out;
}

export function parseCsvRows(csvText: string): readonly (readonly string[])[] {
  const lines = csvText.split(/\r?\n/);
  const rows: string[][] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(trimmed.split(",").map((cell) => cell.trim()));
  }
  return rows;
}
