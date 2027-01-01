import { readFileSync } from "node:fs";
import { assertDecimalStr, type BarRecord } from "@talaria/types";

// Binance USD-M monthly/klines/{symbol}/{tf}/{symbol}-{tf}-{month}.zip.
// The 1m and 15m rows come from the daily klines files for 2023-01-01.
// Each row has a timeframe tag followed by the first seven original CSV columns.
export function nativeBars(
  month: "2023-01" | "2022-06",
  tf: BarRecord["timeframe"],
  asset: "BTC" | "ETH" = "BTC",
): BarRecord[] {
  const file = new URL(`fixtures/${asset}USDT-${month}.csv`, import.meta.url);
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((row) => row.startsWith(tf + ","))
    .map((row) => {
      const [, start, open, high, low, close, volume, end] = row.split(",");
      return {
        instrumentId: `BINANCE:${asset}-USDT-PERP`,
        timeframe: tf,
        tsEvent: Number(start),
        tsAvailable: Number(end) + 1,
        isClosed: true,
        open: assertDecimalStr(open!),
        high: assertDecimalStr(high!),
        low: assertDecimalStr(low!),
        close: assertDecimalStr(close!),
        volume: assertDecimalStr(volume!),
      };
    });
}
