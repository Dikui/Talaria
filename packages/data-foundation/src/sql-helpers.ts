import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Instrument } from "@talaria/types";

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function sha256Buffer(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256File(filePath: string): string {
  return sha256Buffer(readFileSync(filePath));
}

export function barQuoteScale(instrument: Instrument): number {
  return Math.min(6, Math.max(2, instrument.priceScale + instrument.qtyScale));
}
