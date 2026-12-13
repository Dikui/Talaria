import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr } from "@talaria/types";
import {
  LedgerImbalanceError,
  LedgerInsufficientBalanceError,
  TwoPhaseLedger,
  createDefaultSubAccountConfig,
  dec,
  fmtDec,
} from "../src/execution/index.js";

const tempDirs: string[] = [];
const ledgers: TwoPhaseLedger[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-ledger-test-"));
  tempDirs.push(dir);
  return path.join(dir, "execution_ledger.sqlite");
}

afterEach(() => {
  while (ledgers.length > 0) {
    ledgers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("TwoPhaseLedger (Double-Entry Decimal Accounting)", () => {
  it("enforces pending -> posted (with automatic surplus refund), void, and expire with strict zero-sum invariants", () => {
    const dbPath = makeTempDbPath();
    const ledger = new TwoPhaseLedger({ dbPath });
    ledgers.push(ledger);

    const sub = createDefaultSubAccountConfig("sub-1", 1_700_000_000_000, {
      initialBalance: assertDecimalStr("10000"),
    });
    ledger.ensureSubAccount(sub);

    // Phase 1 reserve 1050 (1000 margin + 50 fee reserve)
    const pending1 = ledger.createPendingReserve({
      transferId: "pend-1",
      subAccountId: "sub-1",
      venue: "binance",
      asset: "USDT",
      purpose: "ENTRY_RESERVE",
      roundId: "round-1",
      amount: assertDecimalStr("1050"),
      expiresAtTs: 1_700_000_060_000,
      tsUtc: 1_700_000_001_000,
    });
    expect(pending1.status).toBe("pending");

    let snap = ledger.getBalanceSnapshot("sub-1", "binance", "USDT");
    expect(snap.balances.ASSET_AVAILABLE).toBe("8950");
    expect(snap.balances.ASSET_PENDING_RESERVE).toBe("1050");

    // Phase 2 post actual 980 margin + 4.9 fee => 65.1 auto-refunded to ASSET_AVAILABLE
    const posted1 = ledger.postPendingReserve({
      transferId: "pend-1",
      lockMarginAmount: assertDecimalStr("980"),
      feeAmount: assertDecimalStr("4.9"),
      orderId: "ord-1",
      tsUtc: 1_700_000_002_000,
    });
    expect(posted1.status).toBe("posted");

    // Idempotent second post must be a no-op (at-most-once)
    const postedAgain = ledger.postPendingReserve({
      transferId: "pend-1",
      lockMarginAmount: assertDecimalStr("980"),
      feeAmount: assertDecimalStr("4.9"),
      tsUtc: 1_700_000_003_000,
    });
    expect(postedAgain.seq).toBe(posted1.seq);

    snap = ledger.getBalanceSnapshot("sub-1", "binance", "USDT");
    expect(snap.balances.ASSET_PENDING_RESERVE).toBe("0");
    expect(snap.balances.ASSET_MARGIN_LOCKED).toBe("980");
    expect(snap.balances.EXPENSE_TRADING_FEE).toBe("4.9");
    expect(snap.balances.ASSET_AVAILABLE).toBe("9015.1");

    // Funding income +2.5 and close position with +120 gross PnL, 5.1 fee
    ledger.bookFunding({
      transferId: "fund-1",
      subAccountId: "sub-1",
      venue: "binance",
      asset: "USDT",
      roundId: "round-1",
      amount: assertDecimalStr("2.5"),
      tsUtc: 1_700_000_004_000,
    });
    ledger.settlePositionClose({
      transferId: "close-1",
      subAccountId: "sub-1",
      venue: "binance",
      asset: "USDT",
      roundId: "round-1",
      orderId: "ord-2",
      releasedMargin: assertDecimalStr("980"),
      grossPnl: assertDecimalStr("120"),
      feeAmount: assertDecimalStr("5.1"),
      tsUtc: 1_700_000_005_000,
    });

    // Reserve + void + expire checks
    ledger.createPendingReserve({
      transferId: "pend-void",
      subAccountId: "sub-1",
      venue: "binance",
      asset: "USDT",
      purpose: "ENTRY_RESERVE",
      amount: assertDecimalStr("500"),
      expiresAtTs: 1_700_000_020_000,
      tsUtc: 1_700_000_006_000,
    });
    ledger.voidPendingReserve("pend-void", 1_700_000_007_000);

    ledger.createPendingReserve({
      transferId: "pend-exp",
      subAccountId: "sub-1",
      venue: "binance",
      asset: "USDT",
      purpose: "ENTRY_RESERVE",
      amount: assertDecimalStr("300"),
      expiresAtTs: 1_700_000_010_000,
      tsUtc: 1_700_000_008_000,
    });
    const expired = ledger.expireStalePendingTransfers(1_700_000_011_000);
    expect(expired).toHaveLength(1);
    expect(expired[0]?.status).toBe("expired");

    // Hard zero-sum invariant across every single transfer & across entire ledger
    const audit = ledger.verifyAllTransfersBalanced();
    expect(audit.unbalancedTransferIds).toEqual([]);
    expect(audit.globalSum).toBe("0");

    // Wallet equity = 10000 + 120 (PnL) + 2.5 (funding) - 4.9 - 5.1 (fees) = 10112.5
    snap = ledger.getBalanceSnapshot("sub-1", "binance", "USDT");
    expect(snap.balances.ASSET_AVAILABLE).toBe("10112.5");
    expect(snap.balances.ASSET_PENDING_RESERVE).toBe("0");
    expect(snap.balances.ASSET_MARGIN_LOCKED).toBe("0");

    // Persistence across restart
    ledger.close();
    const reopened = new TwoPhaseLedger({ dbPath });
    ledgers.push(reopened);
    const snap2 = reopened.getBalanceSnapshot("sub-1", "binance", "USDT");
    expect(snap2.balances.ASSET_AVAILABLE).toBe("10112.5");
    expect(reopened.verifyAllTransfersBalanced().globalSum).toBe("0");
  });

  it("blocks overspending and rejects any imbalanced internal entry write", () => {
    const ledger = new TwoPhaseLedger();
    ledgers.push(ledger);
    ledger.ensureSubAccount(
      createDefaultSubAccountConfig("sub-1", 1_700_000_000_000, {
        initialBalance: assertDecimalStr("100"),
      }),
    );

    expect(() =>
      ledger.createPendingReserve({
        subAccountId: "sub-1",
        venue: "binance",
        asset: "USDT",
        purpose: "OVER_RESERVE",
        amount: assertDecimalStr("150"),
        expiresAtTs: 1_700_000_010_000,
        tsUtc: 1_700_000_000_000,
      }),
    ).toThrow(LedgerInsufficientBalanceError);

    expect(() =>
      (ledger as unknown as { assertZeroSum: (lines: unknown[]) => void }).assertZeroSum([
        { amount: "10" },
        { amount: "-9.99" },
      ]),
    ).toThrow(LedgerImbalanceError);

    expect(fmtDec(dec("0"))).toBe("0");
  });
});
