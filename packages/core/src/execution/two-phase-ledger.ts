import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LEDGER_ACCOUNT_CODES,
  PositionRoundSchema,
  ExecutionOrderSchema,
  ExecutionFillSchema,
  ExecutionInterventionReceiptSchema,
  OutboxRecordSchema,
  ReconciliationReportSchema,
  ScriptLiveAuthorizationSchema,
  SubAccountConfigSchema,
  TradeJournalEntrySchema,
  assertDecimalStr,
  type DecimalStr,
  type ExecutionFill,
  type ExecutionInterventionReceipt,
  type ExecutionOrder,
  type LedgerAccountCode,
  type LedgerBalanceSnapshot,
  type LedgerEntryLine,
  type LedgerTransfer,
  type OutboxRecord,
  type PositionRound,
  type ReconciliationReport,
  type ScriptLiveAuthorization,
  type SubAccountConfig,
  type TradeJournalEntry,
  type TradeJournalSummary,
} from "@talaria/types";
import { dec, fmtDec, ZERO_DEC } from "./decimal-math.js";
import { journalAttribution } from "./trade-journal.js";

export type InterventionIntentPhase =
  | "PENDING"
  | "UNKNOWN"
  | "APPLIED"
  | "REJECTED"
  | "NOOP"
  | "COMMAND_STALE";

export interface InterventionIntentAction {
  readonly kind?: string;
  readonly cancelPendingEntryOrders?: boolean;
  readonly cancelClientOrderIds?: readonly string[];
  readonly exitOrderSpec?: {
    readonly purpose: ExecutionOrder["purpose"];
    readonly qty: DecimalStr;
  };
  readonly exitClientOrderId?: string;
  readonly stopUpdated?: boolean;
  readonly stopClientOrderId?: string;
  readonly previousStopClientOrderId?: string;
  readonly previousVenueStopOrderId?: string;
}

export interface InterventionIntentRecord {
  readonly commandId: string;
  readonly subAccountId: string;
  readonly roundId: string;
  readonly phase: InterventionIntentPhase;
  readonly kind?: string;
  readonly receipt?: ExecutionInterventionReceipt;
  readonly previousRound?: PositionRound;
  readonly previousReserves?: readonly LedgerTransfer[];
  readonly action?: InterventionIntentAction;
  readonly message?: string;
  readonly tsUtc: number;
  readonly updatedTs?: number;
}

export interface TwoPhaseLedgerOptions {
  readonly dbPath?: string;
}

export interface PendingReserveInput {
  readonly transferId?: string;
  readonly subAccountId: string;
  readonly venue: string;
  readonly asset: string;
  readonly purpose: string;
  readonly roundId?: string;
  readonly orderId?: string;
  readonly amount: DecimalStr;
  readonly expiresAtTs: number;
  readonly tsUtc: number;
}

export interface PostPendingInput {
  readonly transferId: string;
  readonly lockMarginAmount: DecimalStr;
  readonly feeAmount: DecimalStr;
  readonly rebateAmount?: DecimalStr;
  readonly orderId?: string;
  readonly tsUtc: number;
  /** When true, keep any unfilled reserve slice in `ASSET_PENDING_RESERVE` (status stays `'pending'`). */
  readonly keepRemainderPending?: boolean;
}

export interface SettlePositionCloseInput {
  readonly transferId?: string;
  readonly subAccountId: string;
  readonly venue: string;
  readonly asset: string;
  readonly roundId: string;
  readonly orderId?: string;
  readonly releasedMargin: DecimalStr;
  readonly grossPnl: DecimalStr;
  readonly feeAmount: DecimalStr;
  readonly rebateAmount?: DecimalStr;
  readonly liquidationPenalty?: DecimalStr;
  readonly tsUtc: number;
}

export interface BookFundingInput {
  readonly transferId?: string;
  readonly subAccountId: string;
  readonly venue: string;
  readonly asset: string;
  readonly roundId?: string;
  readonly amount: DecimalStr; // positive = income, negative = expense
  readonly tsUtc: number;
}

export function utcDayStartTs(tsUtc: number): number {
  return Math.floor(tsUtc / 86_400_000) * 86_400_000;
}

function createZeroBalances(): Record<LedgerAccountCode, DecimalStr> {
  const balances = {} as Record<LedgerAccountCode, DecimalStr>;
  for (const code of LEDGER_ACCOUNT_CODES) {
    balances[code] = ZERO_DEC;
  }
  return balances;
}

export function createDefaultSubAccountConfig(
  subAccountId = "paper-default",
  nowTs = 0,
  overrides: Partial<SubAccountConfig> = {},
): SubAccountConfig {
  return SubAccountConfigSchema.parse({
    subAccountId,
    displayName: overrides.displayName ?? "Paper Default",
    mode: overrides.mode ?? "paper",
    venue: overrides.venue ?? "binance",
    marginMode: overrides.marginMode ?? "isolated",
    positionMode: overrides.positionMode ?? "one_way",
    initialBalance: overrides.initialBalance ?? assertDecimalStr("10000"),
    quoteAsset: overrides.quoteAsset ?? "USDT",
    maxLeverage: overrides.maxLeverage ?? 75,
    maxCompositeLeverage: overrides.maxCompositeLeverage ?? assertDecimalStr("3"),
    defaultRUnitPct: overrides.defaultRUnitPct ?? assertDecimalStr("1"),
    maxSingleRPct: overrides.maxSingleRPct ?? assertDecimalStr("2"),
    maxOpenRiskR: overrides.maxOpenRiskR ?? assertDecimalStr("6"),
    maxClusterRiskR: overrides.maxClusterRiskR ?? assertDecimalStr("3"),
    minNetRR: overrides.minNetRR ?? assertDecimalStr("1.5"),
    liqSafetyBufferPct: overrides.liqSafetyBufferPct ?? assertDecimalStr("1"),
    dailyLossLimitPct: overrides.dailyLossLimitPct ?? assertDecimalStr("5"),
    peakDrawdownSoftPct: overrides.peakDrawdownSoftPct ?? assertDecimalStr("10"),
    peakDrawdownHardPct: overrides.peakDrawdownHardPct ?? assertDecimalStr("15"),
    maxConsecutiveLosses: overrides.maxConsecutiveLosses ?? 5,
    highVolPercentileThreshold: overrides.highVolPercentileThreshold ?? assertDecimalStr("85"),
    highVolRiskScale: overrides.highVolRiskScale ?? assertDecimalStr("0.5"),
    minProfitRForBreakeven: overrides.minProfitRForBreakeven ?? assertDecimalStr("0.8"),
    agentAutonomyMode: overrides.agentAutonomyMode ?? "DRAFT_ONLY",
    ...(overrides.maxDailyAutonomousTrades !== undefined
      ? { maxDailyAutonomousTrades: overrides.maxDailyAutonomousTrades }
      : {}),
    ...(overrides.maxHourlyAutonomousTrades !== undefined
      ? { maxHourlyAutonomousTrades: overrides.maxHourlyAutonomousTrades }
      : {}),
    ...(overrides.autonomousAllowedInstruments !== undefined
      ? { autonomousAllowedInstruments: overrides.autonomousAllowedInstruments }
      : {}),
    active: overrides.active ?? true,
    createdTs: overrides.createdTs ?? nowTs,
    updatedTs: overrides.updatedTs ?? nowTs,
  });
}

export class LedgerImbalanceError extends Error {
  readonly code = "LEDGER_IMBALANCE_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "LedgerImbalanceError";
  }
}

export class LedgerInsufficientBalanceError extends Error {
  readonly code = "INSUFFICIENT_AVAILABLE_BALANCE";
  constructor(message: string) {
    super(message);
    this.name = "LedgerInsufficientBalanceError";
  }
}

export class TwoPhaseLedger {
  private readonly db: DatabaseSync;
  private inTransaction = false;
  private isClosed = false;

  constructor(options: TwoPhaseLedgerOptions = {}) {
    const dbPath = options.dbPath ?? ":memory:";
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sub_accounts (
        sub_account_id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        peak_equity TEXT NOT NULL,
        daily_pnl TEXT NOT NULL,
        daily_reset_ts INTEGER NOT NULL,
        consecutive_losses INTEGER NOT NULL DEFAULT 0,
        updated_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ledger_seq_counter (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        current_seq INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO ledger_seq_counter (id, current_seq) VALUES (1, 0);

      CREATE TABLE IF NOT EXISTS ledger_transfers (
        transfer_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        sub_account_id TEXT NOT NULL,
        venue TEXT NOT NULL,
        asset TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'posted', 'void', 'expired')),
        purpose TEXT NOT NULL,
        round_id TEXT,
        order_id TEXT,
        amount TEXT NOT NULL,
        posted_amount TEXT,
        expires_at_ts INTEGER,
        created_ts INTEGER NOT NULL,
        resolved_ts INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_transfers_sub
        ON ledger_transfers(sub_account_id, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_ledger_transfers_status
        ON ledger_transfers(status, expires_at_ts);

      CREATE TABLE IF NOT EXISTS ledger_entries (
        entry_id TEXT PRIMARY KEY,
        transfer_id TEXT NOT NULL REFERENCES ledger_transfers(transfer_id),
        sub_account_id TEXT NOT NULL,
        venue TEXT NOT NULL,
        asset TEXT NOT NULL,
        account_code TEXT NOT NULL,
        amount TEXT NOT NULL,
        ts_utc INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_entries_balance
        ON ledger_entries(sub_account_id, venue, asset, account_code);

      CREATE TABLE IF NOT EXISTS execution_rounds (
        round_id TEXT PRIMARY KEY,
        sub_account_id TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_execution_rounds_sub
        ON execution_rounds(sub_account_id, status, updated_ts DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_execution_rounds_one_active
        ON execution_rounds(sub_account_id, instrument_id)
        WHERE status NOT IN ('CLOSED', 'CANCELLED', 'LIQUIDATED');

      CREATE TABLE IF NOT EXISTS execution_orders (
        order_id TEXT PRIMARY KEY,
        client_order_id TEXT NOT NULL UNIQUE,
        sub_account_id TEXT NOT NULL,
        round_id TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_execution_orders_round
        ON execution_orders(round_id, updated_ts DESC);

      CREATE TABLE IF NOT EXISTS execution_fills (
        fill_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        client_order_id TEXT NOT NULL,
        sub_account_id TEXT NOT NULL,
        round_id TEXT NOT NULL,
        ts_utc INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_execution_fills_round
        ON execution_fills(round_id, ts_utc ASC);

      CREATE TABLE IF NOT EXISTS execution_outbox (
        client_order_id TEXT PRIMARY KEY,
        sub_account_id TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_execution_outbox_status
        ON execution_outbox(sub_account_id, status, updated_ts DESC);

      CREATE TABLE IF NOT EXISTS execution_interventions (
        command_id TEXT PRIMARY KEY,
        sub_account_id TEXT NOT NULL,
        round_id TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        ts_utc INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS execution_intervention_intents (
        command_id TEXT PRIMARY KEY,
        sub_account_id TEXT NOT NULL,
        round_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        kind TEXT,
        receipt_json TEXT,
        previous_round_json TEXT,
        previous_reserves_json TEXT,
        action_json TEXT,
        message TEXT,
        ts_utc INTEGER NOT NULL,
        updated_ts INTEGER
      );

      CREATE TABLE IF NOT EXISTS trade_journal (
        journal_id TEXT PRIMARY KEY,
        sub_account_id TEXT NOT NULL,
        round_id TEXT NOT NULL UNIQUE,
        ts_utc INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trade_journal_sub
        ON trade_journal(sub_account_id, ts_utc DESC);

      CREATE TABLE IF NOT EXISTS script_authorizations (
        auth_id TEXT PRIMARY KEY,
        sub_account_id TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        strategy_version_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reconciliation_reports (
        report_id TEXT PRIMARY KEY,
        sub_account_id TEXT NOT NULL,
        checked_ts INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reconciliation_reports_sub
        ON reconciliation_reports(sub_account_id, checked_ts DESC);
    `);

    const intentCols = this.db
      .prepare("PRAGMA table_info(execution_intervention_intents)")
      .all() as { name: string }[];
    const intentColSet = new Set(intentCols.map((c) => c.name));
    if (!intentColSet.has("kind")) {
      this.db.exec("ALTER TABLE execution_intervention_intents ADD COLUMN kind TEXT;");
    }
    if (!intentColSet.has("previous_reserves_json")) {
      this.db.exec(
        "ALTER TABLE execution_intervention_intents ADD COLUMN previous_reserves_json TEXT;",
      );
    }
    if (!intentColSet.has("action_json")) {
      this.db.exec("ALTER TABLE execution_intervention_intents ADD COLUMN action_json TEXT;");
    }
    if (!intentColSet.has("updated_ts")) {
      this.db.exec("ALTER TABLE execution_intervention_intents ADD COLUMN updated_ts INTEGER;");
    }
  }

  close(): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    this.db.close();
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    this.inTransaction = true;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure when already rolled back.
      }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  private bumpSeq(): number {
    this.db.prepare("UPDATE ledger_seq_counter SET current_seq = current_seq + 1 WHERE id = 1").run();
    const row = this.db
      .prepare("SELECT current_seq FROM ledger_seq_counter WHERE id = 1")
      .get() as { current_seq: number };
    return row.current_seq;
  }

  getCurrentSeq(): number {
    const row = this.db
      .prepare("SELECT current_seq FROM ledger_seq_counter WHERE id = 1")
      .get() as { current_seq: number } | undefined;
    return row?.current_seq ?? 0;
  }

  private assertZeroSum(entries: readonly Omit<LedgerEntryLine, "entryId">[]): void {
    let sum = dec("0");
    for (const entry of entries) {
      sum = sum.plus(dec(entry.amount));
    }
    if (!sum.isZero()) {
      throw new LedgerImbalanceError(
        `Double-entry debit/credit sum must be strictly 0, got ${sum.toFixed()}`,
      );
    }
  }

  private insertEntries(
    transferId: string,
    lines: readonly {
      readonly subAccountId: string;
      readonly venue: string;
      readonly asset: string;
      readonly accountCode: LedgerAccountCode;
      readonly amount: DecimalStr;
      readonly tsUtc: number;
    }[],
  ): readonly LedgerEntryLine[] {
    const nonZeroLines = lines.filter((line) => !dec(line.amount).isZero());
    this.assertZeroSum(
      nonZeroLines.map((line) => ({
        transferId,
        ...line,
      })),
    );
    const stmt = this.db.prepare(`
      INSERT INTO ledger_entries (
        entry_id, transfer_id, sub_account_id, venue, asset, account_code, amount, ts_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const created: LedgerEntryLine[] = [];
    for (const line of nonZeroLines) {
      const entryId = `le-${randomUUID()}`;
      stmt.run(
        entryId,
        transferId,
        line.subAccountId,
        line.venue,
        line.asset,
        line.accountCode,
        line.amount,
        line.tsUtc,
      );
      created.push({
        entryId,
        transferId,
        ...line,
      });
    }
    return created;
  }

  ensureSubAccount(configInput: SubAccountConfig): SubAccountConfig {
    const config = SubAccountConfigSchema.parse(configInput);
    return this.runInTransaction(() => {
      const existing = this.getSubAccount(config.subAccountId);
      if (existing) {
        return existing;
      }
      this.db
        .prepare(
          `
          INSERT INTO sub_accounts (
            sub_account_id, config_json, peak_equity, daily_pnl, daily_reset_ts, consecutive_losses, updated_ts
          ) VALUES (?, ?, ?, '0', ?, 0, ?)
        `,
        )
        .run(
          config.subAccountId,
          JSON.stringify(config),
          config.initialBalance,
          config.createdTs,
          config.updatedTs,
        );
      if (dec(config.initialBalance).gt("0")) {
        this.deposit({
          transferId: `seed-${config.subAccountId}`,
          subAccountId: config.subAccountId,
          venue: config.venue,
          asset: config.quoteAsset,
          amount: config.initialBalance,
          purpose: "INITIAL_DEPOSIT",
          tsUtc: config.createdTs,
        });
      }
      return config;
    });
  }

  upsertSubAccount(configInput: SubAccountConfig): SubAccountConfig {
    const config = SubAccountConfigSchema.parse(configInput);
    return this.runInTransaction(() => {
      const existing = this.getSubAccount(config.subAccountId);
      if (!existing) {
        return this.ensureSubAccount(config);
      }
      this.db
        .prepare(
          `
          UPDATE sub_accounts
          SET config_json = ?, updated_ts = ?
          WHERE sub_account_id = ?
        `,
        )
        .run(JSON.stringify(config), config.updatedTs, config.subAccountId);
      return config;
    });
  }

  getSubAccount(subAccountId: string): SubAccountConfig | null {
    const row = this.db
      .prepare("SELECT config_json FROM sub_accounts WHERE sub_account_id = ?")
      .get(subAccountId) as { config_json: string } | undefined;
    if (!row) {
      return null;
    }
    return SubAccountConfigSchema.parse(JSON.parse(row.config_json));
  }

  listSubAccounts(): readonly SubAccountConfig[] {
    const rows = this.db
      .prepare("SELECT config_json FROM sub_accounts ORDER BY sub_account_id ASC")
      .all() as { config_json: string }[];
    return rows.map((r) => SubAccountConfigSchema.parse(JSON.parse(r.config_json)));
  }

  getSubAccountRiskStats(
    subAccountId: string,
    nowTs?: number,
  ): {
    readonly peakEquity: DecimalStr;
    readonly dailyPnl: DecimalStr;
    readonly dailyResetTs: number;
    readonly consecutiveLosses: number;
  } {
    const row = this.db
      .prepare(
        "SELECT peak_equity, daily_pnl, daily_reset_ts, consecutive_losses FROM sub_accounts WHERE sub_account_id = ?",
      )
      .get(subAccountId) as
      | {
          peak_equity: string;
          daily_pnl: string;
          daily_reset_ts: number;
          consecutive_losses: number;
        }
      | undefined;
    if (!row) {
      return {
        peakEquity: ZERO_DEC,
        dailyPnl: ZERO_DEC,
        dailyResetTs: nowTs !== undefined ? utcDayStartTs(nowTs) : 0,
        consecutiveLosses: 0,
      };
    }
    if (nowTs !== undefined && utcDayStartTs(nowTs) > utcDayStartTs(row.daily_reset_ts)) {
      return {
        peakEquity: assertDecimalStr(row.peak_equity),
        dailyPnl: ZERO_DEC,
        dailyResetTs: utcDayStartTs(nowTs),
        consecutiveLosses: row.consecutive_losses,
      };
    }
    return {
      peakEquity: assertDecimalStr(row.peak_equity),
      dailyPnl: assertDecimalStr(row.daily_pnl),
      dailyResetTs: row.daily_reset_ts,
      consecutiveLosses: row.consecutive_losses,
    };
  }

  updateSubAccountRiskStats(
    subAccountId: string,
    patch: {
      readonly peakEquity?: DecimalStr;
      readonly dailyPnl?: DecimalStr;
      readonly dailyResetTs?: number;
      readonly consecutiveLosses?: number;
      readonly updatedTs: number;
    },
  ): void {
    const current = this.getSubAccountRiskStats(subAccountId);
    this.db
      .prepare(
        `
        UPDATE sub_accounts
        SET peak_equity = ?, daily_pnl = ?, daily_reset_ts = ?, consecutive_losses = ?, updated_ts = ?
        WHERE sub_account_id = ?
      `,
      )
      .run(
        patch.peakEquity ?? current.peakEquity,
        patch.dailyPnl ?? current.dailyPnl,
        patch.dailyResetTs ?? current.dailyResetTs,
        patch.consecutiveLosses ?? current.consecutiveLosses,
        patch.updatedTs,
        subAccountId,
      );
  }

  deposit(input: {
    readonly transferId?: string;
    readonly subAccountId: string;
    readonly venue: string;
    readonly asset: string;
    readonly amount: DecimalStr;
    readonly purpose?: string;
    readonly tsUtc: number;
  }): LedgerTransfer {
    const amountDec = dec(input.amount);
    if (amountDec.lte("0")) {
      throw new RangeError(`Deposit amount must be positive, got ${input.amount}`);
    }
    const transferId = input.transferId ?? `dep-${randomUUID()}`;
    return this.runInTransaction(() => {
      const existing = this.getTransfer(transferId);
      if (existing) {
        return existing;
      }
      const seq = this.bumpSeq();
      const normalized = fmtDec(amountDec);
      const negNormalized = fmtDec(amountDec.negated());
      this.db
        .prepare(
          `
          INSERT INTO ledger_transfers (
            transfer_id, seq, sub_account_id, venue, asset, status, purpose, amount, posted_amount, created_ts, resolved_ts
          ) VALUES (?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?)
        `,
        )
        .run(
          transferId,
          seq,
          input.subAccountId,
          input.venue,
          input.asset,
          input.purpose ?? "DEPOSIT",
          normalized,
          normalized,
          input.tsUtc,
          input.tsUtc,
        );
      const entries = this.insertEntries(transferId, [
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "ASSET_AVAILABLE",
          amount: normalized,
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "EQUITY_CAPITAL",
          amount: negNormalized,
          tsUtc: input.tsUtc,
        },
      ]);
      return {
        transferId,
        subAccountId: input.subAccountId,
        venue: input.venue,
        asset: input.asset,
        status: "posted",
        purpose: input.purpose ?? "DEPOSIT",
        amount: normalized,
        postedAmount: normalized,
        createdTs: input.tsUtc,
        resolvedTs: input.tsUtc,
        seq,
        entries: [...entries],
      };
    });
  }

  getBalanceSnapshot(
    subAccountId: string,
    venue: string,
    asset: string,
    tsUtc = 0,
  ): LedgerBalanceSnapshot {
    const rows = this.db
      .prepare(
        `
        SELECT account_code, amount
        FROM ledger_entries
        WHERE sub_account_id = ? AND venue = ? AND asset = ?
      `,
      )
      .all(subAccountId, venue, asset) as { account_code: LedgerAccountCode; amount: string }[];
    const sums = new Map<LedgerAccountCode, ReturnType<typeof dec>>();
    for (const code of LEDGER_ACCOUNT_CODES) {
      sums.set(code, dec("0"));
    }
    for (const row of rows) {
      const prev = sums.get(row.account_code) ?? dec("0");
      sums.set(row.account_code, prev.plus(dec(row.amount)));
    }
    const balances = createZeroBalances();
    for (const code of LEDGER_ACCOUNT_CODES) {
      balances[code] = fmtDec(sums.get(code) ?? dec("0"));
    }
    return {
      subAccountId,
      venue,
      asset,
      balances,
      ledgerSeq: this.getCurrentSeq(),
      tsUtc,
    };
  }

  getAccountWalletTotal(subAccountId: string, venue: string, asset: string): DecimalStr {
    const snap = this.getBalanceSnapshot(subAccountId, venue, asset);
    const total = dec(snap.balances.ASSET_AVAILABLE)
      .plus(dec(snap.balances.ASSET_PENDING_RESERVE))
      .plus(dec(snap.balances.ASSET_MARGIN_LOCKED));
    return fmtDec(total);
  }

  createPendingReserve(input: PendingReserveInput): LedgerTransfer {
    const amountDec = dec(input.amount);
    if (amountDec.lte("0")) {
      throw new RangeError(`Pending reserve amount must be positive, got ${input.amount}`);
    }
    const transferId = input.transferId ?? `pend-${randomUUID()}`;
    return this.runInTransaction(() => {
      const existing = this.getTransfer(transferId);
      if (existing) {
        return existing;
      }
      const balances = this.getBalanceSnapshot(input.subAccountId, input.venue, input.asset);
      const available = dec(balances.balances.ASSET_AVAILABLE);
      if (available.lt(amountDec)) {
        throw new LedgerInsufficientBalanceError(
          `Available balance ${fmtDec(available)} < required reserve ${fmtDec(amountDec)}`,
        );
      }
      const seq = this.bumpSeq();
      const norm = fmtDec(amountDec);
      const negNorm = fmtDec(amountDec.negated());
      this.db
        .prepare(
          `
          INSERT INTO ledger_transfers (
            transfer_id, seq, sub_account_id, venue, asset, status, purpose, round_id, order_id, amount, expires_at_ts, created_ts
          ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          transferId,
          seq,
          input.subAccountId,
          input.venue,
          input.asset,
          input.purpose,
          input.roundId ?? null,
          input.orderId ?? null,
          norm,
          input.expiresAtTs,
          input.tsUtc,
        );
      const entries = this.insertEntries(transferId, [
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "ASSET_AVAILABLE",
          amount: negNorm,
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "ASSET_PENDING_RESERVE",
          amount: norm,
          tsUtc: input.tsUtc,
        },
      ]);
      return {
        transferId,
        subAccountId: input.subAccountId,
        venue: input.venue,
        asset: input.asset,
        status: "pending",
        purpose: input.purpose,
        ...(input.roundId ? { roundId: input.roundId } : {}),
        ...(input.orderId ? { orderId: input.orderId } : {}),
        amount: norm,
        expiresAtTs: input.expiresAtTs,
        createdTs: input.tsUtc,
        seq,
        entries: [...entries],
      };
    });
  }

  postPendingReserve(input: PostPendingInput): LedgerTransfer {
    return this.runInTransaction(() => {
      const existing = this.getTransfer(input.transferId);
      if (!existing) {
        throw new Error(`Unknown ledger transfer: ${input.transferId}`);
      }
      if (existing.status !== "pending") {
        // Idempotent / at-most-once terminal guard
        return existing;
      }
      const reserved = dec(existing.amount);
      const alreadyPosted = existing.postedAmount ? dec(existing.postedAmount) : dec("0");
      const remainingPendingRaw = reserved.minus(alreadyPosted);
      const remainingPending = remainingPendingRaw.gt("0") ? remainingPendingRaw : dec("0");
      const lockMargin = dec(input.lockMarginAmount);
      const fee = dec(input.feeAmount);
      const rebate = dec(input.rebateAmount ?? ZERO_DEC);
      if (lockMargin.lt("0") || fee.lt("0") || rebate.lt("0")) {
        throw new RangeError("lockMarginAmount, feeAmount, and rebateAmount must be non-negative");
      }
      const netUsed = lockMargin.plus(fee).minus(rebate);
      const pendingRelease = input.keepRemainderPending
        ? netUsed.gte("0")
          ? netUsed.gt(remainingPending)
            ? remainingPending
            : netUsed
          : dec("0")
        : remainingPending;
      const availableDelta = pendingRelease.minus(netUsed);
      const remainingAfter = remainingPending.minus(pendingRelease);
      const keepPending = input.keepRemainderPending === true && remainingAfter.gt("0");
      const nextStatus: LedgerTransfer["status"] = keepPending ? "pending" : "posted";
      const nextPostedAmount = keepPending
        ? alreadyPosted.plus(pendingRelease)
        : alreadyPosted.plus(netUsed);
      const seq = this.bumpSeq();
      const postResult = this.db
        .prepare(
          `
          UPDATE ledger_transfers
          SET status = ?, posted_amount = ?, order_id = COALESCE(?, order_id), resolved_ts = ?, seq = ?
          WHERE transfer_id = ? AND status = 'pending'
        `,
        )
        .run(
          nextStatus,
          fmtDec(nextPostedAmount),
          input.orderId ?? null,
          keepPending ? null : input.tsUtc,
          seq,
          input.transferId,
        );
      if (postResult.changes !== 1) {
        return this.getTransfer(input.transferId)!;
      }

      this.insertEntries(input.transferId, [
        {
          subAccountId: existing.subAccountId,
          venue: existing.venue,
          asset: existing.asset,
          accountCode: "ASSET_PENDING_RESERVE",
          amount: fmtDec(pendingRelease.negated()),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: existing.subAccountId,
          venue: existing.venue,
          asset: existing.asset,
          accountCode: "ASSET_MARGIN_LOCKED",
          amount: fmtDec(lockMargin),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: existing.subAccountId,
          venue: existing.venue,
          asset: existing.asset,
          accountCode: "EXPENSE_TRADING_FEE",
          amount: fmtDec(fee),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: existing.subAccountId,
          venue: existing.venue,
          asset: existing.asset,
          accountCode: "REBATE_TRADING_FEE",
          amount: fmtDec(rebate.negated()),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: existing.subAccountId,
          venue: existing.venue,
          asset: existing.asset,
          accountCode: "ASSET_AVAILABLE",
          amount: fmtDec(availableDelta),
          tsUtc: input.tsUtc,
        },
      ]);
      return this.getTransfer(input.transferId)!;
    });
  }

  voidPendingReserve(transferId: string, tsUtc: number, mode: "void" | "expired" = "void"): LedgerTransfer {
    return this.runInTransaction(() => {
      const existing = this.getTransfer(transferId);
      if (!existing) {
        throw new Error(`Unknown ledger transfer: ${transferId}`);
      }
      if (existing.status !== "pending") {
        return existing;
      }
      const seq = this.bumpSeq();
      const alreadyPosted = existing.postedAmount ? dec(existing.postedAmount) : dec("0");
      const remainingRaw = dec(existing.amount).minus(alreadyPosted);
      const remaining = remainingRaw.gt("0") ? remainingRaw : dec("0");
      const upd = this.db
        .prepare(
          `
          UPDATE ledger_transfers
          SET status = ?, posted_amount = ?, resolved_ts = ?, seq = ?
          WHERE transfer_id = ? AND status = 'pending'
        `,
        )
        .run(mode, fmtDec(alreadyPosted), tsUtc, seq, transferId);
      if (upd.changes !== 1) {
        return this.getTransfer(transferId)!;
      }
      this.insertEntries(transferId, [
        {
          subAccountId: existing.subAccountId,
          venue: existing.venue,
          asset: existing.asset,
          accountCode: "ASSET_PENDING_RESERVE",
          amount: fmtDec(remaining.negated()),
          tsUtc,
        },
        {
          subAccountId: existing.subAccountId,
          venue: existing.venue,
          asset: existing.asset,
          accountCode: "ASSET_AVAILABLE",
          amount: fmtDec(remaining),
          tsUtc,
        },
      ]);
      return this.getTransfer(transferId)!;
    });
  }

  listExpiredPendingTransfers(nowTs: number): readonly LedgerTransfer[] {
    const rows = this.db
      .prepare(
        `
        SELECT transfer_id
        FROM ledger_transfers
        WHERE status = 'pending' AND expires_at_ts IS NOT NULL AND expires_at_ts <= ?
        ORDER BY created_ts ASC, seq ASC
      `,
      )
      .all(nowTs) as { transfer_id: string }[];
    return rows
      .map((row) => this.getTransfer(row.transfer_id))
      .filter((tx): tx is LedgerTransfer => tx !== null);
  }

  expireStalePendingTransfers(nowTs: number): readonly LedgerTransfer[] {
    return this.runInTransaction(() => {
      const rows = this.db
        .prepare(
          `
          SELECT transfer_id
          FROM ledger_transfers
          WHERE status = 'pending' AND expires_at_ts IS NOT NULL AND expires_at_ts <= ?
        `,
        )
        .all(nowTs) as { transfer_id: string }[];
      const expired: LedgerTransfer[] = [];
      for (const row of rows) {
        expired.push(this.voidPendingReserve(row.transfer_id, nowTs, "expired"));
      }
      return expired;
    });
  }

  settlePositionClose(input: SettlePositionCloseInput): LedgerTransfer {
    const transferId = input.transferId ?? `close-${randomUUID()}`;
    return this.runInTransaction(() => {
      const existing = this.getTransfer(transferId);
      if (existing) {
        return existing;
      }
      const releasedMargin = dec(input.releasedMargin);
      const grossPnl = dec(input.grossPnl);
      const fee = dec(input.feeAmount);
      const rebate = dec(input.rebateAmount ?? ZERO_DEC);
      const liqPenalty = dec(input.liquidationPenalty ?? ZERO_DEC);
      if (releasedMargin.lt("0") || fee.lt("0") || rebate.lt("0") || liqPenalty.lt("0")) {
        throw new RangeError("Negative margin, fee, rebate, or penalty in settlePositionClose");
      }
      const netDeltaToAvailable = releasedMargin
        .plus(grossPnl)
        .minus(fee)
        .plus(rebate)
        .minus(liqPenalty);
      const seq = this.bumpSeq();
      this.db
        .prepare(
          `
          INSERT INTO ledger_transfers (
            transfer_id, seq, sub_account_id, venue, asset, status, purpose, round_id, order_id, amount, posted_amount, created_ts, resolved_ts
          ) VALUES (?, ?, ?, ?, ?, 'posted', 'POSITION_CLOSE', ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          transferId,
          seq,
          input.subAccountId,
          input.venue,
          input.asset,
          input.roundId,
          input.orderId ?? null,
          fmtDec(releasedMargin),
          fmtDec(netDeltaToAvailable),
          input.tsUtc,
          input.tsUtc,
        );
      this.insertEntries(transferId, [
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "ASSET_MARGIN_LOCKED",
          amount: fmtDec(releasedMargin.negated()),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "PNL_REALIZED",
          amount: fmtDec(grossPnl.negated()),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "EXPENSE_TRADING_FEE",
          amount: fmtDec(fee),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "REBATE_TRADING_FEE",
          amount: fmtDec(rebate.negated()),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "EXPENSE_LIQUIDATION_PENALTY",
          amount: fmtDec(liqPenalty),
          tsUtc: input.tsUtc,
        },
        {
          subAccountId: input.subAccountId,
          venue: input.venue,
          asset: input.asset,
          accountCode: "ASSET_AVAILABLE",
          amount: fmtDec(netDeltaToAvailable),
          tsUtc: input.tsUtc,
        },
      ]);
      return this.getTransfer(transferId)!;
    });
  }

  bookFunding(input: BookFundingInput): LedgerTransfer {
    const transferId = input.transferId ?? `fund-${randomUUID()}`;
    return this.runInTransaction(() => {
      const existing = this.getTransfer(transferId);
      if (existing) {
        return existing;
      }
      const amt = dec(input.amount);
      const seq = this.bumpSeq();
      const absAmt = amt.abs();
      this.db
        .prepare(
          `
          INSERT INTO ledger_transfers (
            transfer_id, seq, sub_account_id, venue, asset, status, purpose, round_id, amount, posted_amount, created_ts, resolved_ts
          ) VALUES (?, ?, ?, ?, ?, 'posted', 'FUNDING_SETTLEMENT', ?, ?, ?, ?, ?)
        `,
        )
        .run(
          transferId,
          seq,
          input.subAccountId,
          input.venue,
          input.asset,
          input.roundId ?? null,
          fmtDec(absAmt),
          fmtDec(amt),
          input.tsUtc,
          input.tsUtc,
        );
      if (!amt.isZero()) {
        const isIncome = amt.gt("0");
        this.insertEntries(transferId, [
          {
            subAccountId: input.subAccountId,
            venue: input.venue,
            asset: input.asset,
            accountCode: "ASSET_AVAILABLE",
            amount: fmtDec(amt),
            tsUtc: input.tsUtc,
          },
          {
            subAccountId: input.subAccountId,
            venue: input.venue,
            asset: input.asset,
            accountCode: isIncome ? "INCOME_FUNDING" : "EXPENSE_FUNDING",
            amount: fmtDec(amt.negated()),
            tsUtc: input.tsUtc,
          },
        ]);
      }
      return this.getTransfer(transferId)!;
    });
  }

  getTransfer(transferId: string): LedgerTransfer | null {
    const row = this.db
      .prepare("SELECT * FROM ledger_transfers WHERE transfer_id = ?")
      .get(transferId) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    const entriesRows = this.db
      .prepare(
        "SELECT * FROM ledger_entries WHERE transfer_id = ? ORDER BY ts_utc ASC, entry_id ASC",
      )
      .all(transferId) as Record<string, unknown>[];
    const entries: LedgerEntryLine[] = entriesRows.map((e) => ({
      entryId: String(e.entry_id),
      transferId: String(e.transfer_id),
      subAccountId: String(e.sub_account_id),
      venue: String(e.venue),
      asset: String(e.asset),
      accountCode: String(e.account_code) as LedgerAccountCode,
      amount: assertDecimalStr(e.amount),
      tsUtc: e.ts_utc as number,
    }));
    return {
      transferId: String(row.transfer_id),
      subAccountId: String(row.sub_account_id),
      venue: String(row.venue),
      asset: String(row.asset),
      status: String(row.status) as LedgerTransfer["status"],
      purpose: String(row.purpose),
      ...(typeof row.round_id === "string" ? { roundId: row.round_id } : {}),
      ...(typeof row.order_id === "string" ? { orderId: row.order_id } : {}),
      amount: assertDecimalStr(row.amount),
      ...(typeof row.posted_amount === "string"
        ? { postedAmount: assertDecimalStr(row.posted_amount) }
        : {}),
      ...(typeof row.expires_at_ts === "number" ? { expiresAtTs: row.expires_at_ts } : {}),
      createdTs: row.created_ts as number,
      ...(typeof row.resolved_ts === "number" ? { resolvedTs: row.resolved_ts } : {}),
      seq: row.seq as number,
      entries,
    };
  }

  listTransfers(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly status?: LedgerTransfer["status"];
    readonly limit?: number;
  }): readonly LedgerTransfer[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.subAccountId) {
      clauses.push("sub_account_id = ?");
      params.push(filter.subAccountId);
    }
    if (filter?.roundId) {
      clauses.push("round_id = ?");
      params.push(filter.roundId);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 200;
    const rows = this.db
      .prepare(`SELECT transfer_id FROM ledger_transfers ${where} ORDER BY seq DESC LIMIT ?`)
      .all(...params, limit) as { transfer_id: string }[];
    return rows.map((r) => this.getTransfer(r.transfer_id)!).filter(Boolean);
  }

  verifyAllTransfersBalanced(): {
    readonly transferCount: number;
    readonly unbalancedTransferIds: readonly string[];
    readonly globalSum: DecimalStr;
  } {
    const rows = this.db
      .prepare("SELECT transfer_id, amount FROM ledger_entries")
      .all() as { transfer_id: string; amount: string }[];
    const byTransfer = new Map<string, ReturnType<typeof dec>>();
    let global = dec("0");
    for (const row of rows) {
      const val = dec(row.amount);
      global = global.plus(val);
      byTransfer.set(row.transfer_id, (byTransfer.get(row.transfer_id) ?? dec("0")).plus(val));
    }
    const unbalanced: string[] = [];
    for (const [transferId, sum] of byTransfer) {
      if (!sum.isZero()) {
        unbalanced.push(transferId);
      }
    }
    return {
      transferCount: byTransfer.size,
      unbalancedTransferIds: unbalanced,
      globalSum: fmtDec(global),
    };
  }

  saveRound(roundInput: PositionRound, updatedTs: number): PositionRound {
    const round = PositionRoundSchema.parse(roundInput);
    const existing = this.getRound(round.roundId);
    if (
      existing &&
      (existing.status === "CLOSED" || existing.status === "LIQUIDATED") &&
      round.status !== existing.status
    ) {
      throw new Error(
        `ROUND_TERMINAL_IMMUTABLE: cannot transition round ${round.roundId} from terminal state ${existing.status} to ${round.status}`,
      );
    }
    this.db
      .prepare(
        `
        INSERT INTO execution_rounds (round_id, sub_account_id, instrument_id, status, payload_json, updated_ts)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(round_id) DO UPDATE SET
          status = excluded.status,
          payload_json = excluded.payload_json,
          updated_ts = excluded.updated_ts
      `,
      )
      .run(
        round.roundId,
        round.subAccountId,
        round.instrumentId,
        round.status,
        JSON.stringify(round),
        updatedTs,
      );
    return round;
  }

  getRound(roundId: string): PositionRound | null {
    const row = this.db
      .prepare("SELECT payload_json FROM execution_rounds WHERE round_id = ?")
      .get(roundId) as { payload_json: string } | undefined;
    return row ? PositionRoundSchema.parse(JSON.parse(row.payload_json)) : null;
  }

  listRounds(filter?: {
    readonly subAccountId?: string;
    readonly instrumentId?: string;
    readonly activeOnly?: boolean;
  }): readonly PositionRound[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.subAccountId) {
      clauses.push("sub_account_id = ?");
      params.push(filter.subAccountId);
    }
    if (filter?.instrumentId) {
      clauses.push("instrument_id = ?");
      params.push(filter.instrumentId);
    }
    if (filter?.activeOnly) {
      clauses.push(
        "status IN ('PENDING_ENTRY', 'PARTIALLY_FILLED_PROTECTED', 'PARTIALLY_FILLED_UNPROTECTED', 'ACTIVE_PROTECTED', 'ACTIVE_UNPROTECTED', 'EXITING')",
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT payload_json FROM execution_rounds ${where} ORDER BY updated_ts DESC`)
      .all(...params) as { payload_json: string }[];
    return rows.map((r) => PositionRoundSchema.parse(JSON.parse(r.payload_json)));
  }

  saveOrder(orderInput: ExecutionOrder): ExecutionOrder {
    const order = ExecutionOrderSchema.parse(orderInput);
    this.db
      .prepare(
        `
        INSERT INTO execution_orders (order_id, client_order_id, sub_account_id, round_id, status, payload_json, updated_ts)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(order_id) DO UPDATE SET
          status = excluded.status,
          payload_json = excluded.payload_json,
          updated_ts = excluded.updated_ts
      `,
      )
      .run(
        order.orderId,
        order.clientOrderId,
        order.subAccountId,
        order.roundId,
        order.status,
        JSON.stringify(order),
        order.updatedTs,
      );
    return order;
  }

  getOrder(orderId: string): ExecutionOrder | null {
    const row = this.db
      .prepare("SELECT payload_json FROM execution_orders WHERE order_id = ?")
      .get(orderId) as { payload_json: string } | undefined;
    return row ? ExecutionOrderSchema.parse(JSON.parse(row.payload_json)) : null;
  }

  getOrderByClientOrderId(clientOrderId: string): ExecutionOrder | null {
    const row = this.db
      .prepare("SELECT payload_json FROM execution_orders WHERE client_order_id = ?")
      .get(clientOrderId) as { payload_json: string } | undefined;
    return row ? ExecutionOrderSchema.parse(JSON.parse(row.payload_json)) : null;
  }

  listOrders(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly activeOnly?: boolean;
    readonly limit?: number;
  }): readonly ExecutionOrder[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.subAccountId) {
      clauses.push("sub_account_id = ?");
      params.push(filter.subAccountId);
    }
    if (filter?.roundId) {
      clauses.push("round_id = ?");
      params.push(filter.roundId);
    }
    if (filter?.activeOnly) {
      clauses.push("status IN ('PENDING_SUBMIT', 'OPEN', 'PARTIALLY_FILLED', 'UNKNOWN')");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 200;
    const rows = this.db
      .prepare(`SELECT payload_json FROM execution_orders ${where} ORDER BY updated_ts DESC LIMIT ?`)
      .all(...params, limit) as { payload_json: string }[];
    return rows.map((r) => ExecutionOrderSchema.parse(JSON.parse(r.payload_json)));
  }

  getNextOrderLegSeq(roundId: string, purpose: ExecutionOrder["purpose"]): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM execution_orders
         WHERE round_id = ? AND json_extract(payload_json, '$.purpose') = ?`,
      )
      .get(roundId, purpose) as { cnt: number } | undefined;
    return typeof row?.cnt === "number" ? row.cnt : 0;
  }

  countEntryOrdersSince(subAccountId: string, sinceTs: number): number {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM execution_orders
         WHERE sub_account_id = ? AND updated_ts >= ? AND status != 'REJECTED'`,
      )
      .all(subAccountId, sinceTs) as { payload_json: string }[];
    let count = 0;
    for (const row of rows) {
      const order = ExecutionOrderSchema.parse(JSON.parse(row.payload_json));
      if (
        (order.purpose === "ENTRY" || order.purpose === "ADD_ON") &&
        order.createdTs >= sinceTs
      ) {
        count += 1;
      }
    }
    return count;
  }

  saveFill(fillInput: ExecutionFill): ExecutionFill {
    const fill = ExecutionFillSchema.parse(fillInput);
    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO execution_fills (fill_id, order_id, client_order_id, sub_account_id, round_id, ts_utc, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        fill.fillId,
        fill.orderId,
        fill.clientOrderId,
        fill.subAccountId,
        fill.roundId,
        fill.tsUtc,
        JSON.stringify(fill),
      );
    return fill;
  }

  listFills(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): readonly ExecutionFill[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.subAccountId) {
      clauses.push("sub_account_id = ?");
      params.push(filter.subAccountId);
    }
    if (filter?.roundId) {
      clauses.push("round_id = ?");
      params.push(filter.roundId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 200;
    const rows = this.db
      .prepare(`SELECT payload_json FROM execution_fills ${where} ORDER BY ts_utc DESC LIMIT ?`)
      .all(...params, limit) as { payload_json: string }[];
    return rows.map((r) => ExecutionFillSchema.parse(JSON.parse(r.payload_json)));
  }

  saveInterventionReceipt(
    subAccountId: string,
    receiptInput: ExecutionInterventionReceipt,
    tsUtc: number,
  ): ExecutionInterventionReceipt {
    const receipt = ExecutionInterventionReceiptSchema.parse(receiptInput);
    this.db
      .prepare(
        `
        INSERT INTO execution_interventions (command_id, sub_account_id, round_id, receipt_json, ts_utc)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(command_id) DO UPDATE SET
          receipt_json = excluded.receipt_json,
          ts_utc = excluded.ts_utc
      `,
      )
      .run(receipt.commandId, subAccountId, receipt.roundId, JSON.stringify(receipt), tsUtc);
    return receipt;
  }

  getInterventionReceipt(commandId: string): ExecutionInterventionReceipt | null {
    const row = this.db
      .prepare("SELECT receipt_json FROM execution_interventions WHERE command_id = ?")
      .get(commandId) as { receipt_json: string } | undefined;
    return row ? ExecutionInterventionReceiptSchema.parse(JSON.parse(row.receipt_json)) : null;
  }

  saveInterventionIntent(intent: InterventionIntentRecord): InterventionIntentRecord {
    const resolvedKind = intent.kind ?? intent.action?.kind ?? intent.receipt?.kind ?? null;
    const effectiveUpdatedTs = intent.updatedTs ?? intent.tsUtc;
    this.db
      .prepare(
        `
        INSERT INTO execution_intervention_intents (
          command_id, sub_account_id, round_id, phase, kind, receipt_json,
          previous_round_json, previous_reserves_json, action_json, message, ts_utc, updated_ts
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(command_id) DO UPDATE SET
          phase = excluded.phase,
          kind = COALESCE(excluded.kind, execution_intervention_intents.kind),
          receipt_json = excluded.receipt_json,
          previous_round_json = COALESCE(excluded.previous_round_json, execution_intervention_intents.previous_round_json),
          previous_reserves_json = COALESCE(excluded.previous_reserves_json, execution_intervention_intents.previous_reserves_json),
          action_json = COALESCE(excluded.action_json, execution_intervention_intents.action_json),
          message = excluded.message,
          ts_utc = COALESCE(execution_intervention_intents.ts_utc, excluded.ts_utc),
          updated_ts = excluded.updated_ts
      `,
      )
      .run(
        intent.commandId,
        intent.subAccountId,
        intent.roundId,
        intent.phase,
        resolvedKind,
        intent.receipt ? JSON.stringify(ExecutionInterventionReceiptSchema.parse(intent.receipt)) : null,
        intent.previousRound ? JSON.stringify(PositionRoundSchema.parse(intent.previousRound)) : null,
        intent.previousReserves ? JSON.stringify(intent.previousReserves) : null,
        intent.action ? JSON.stringify(intent.action) : null,
        intent.message ?? null,
        intent.tsUtc,
        effectiveUpdatedTs,
      );
    return intent;
  }

  private mapInterventionIntentRow(row: {
    command_id: string;
    sub_account_id: string;
    round_id: string;
    phase: InterventionIntentPhase;
    kind: string | null;
    receipt_json: string | null;
    previous_round_json: string | null;
    previous_reserves_json: string | null;
    action_json: string | null;
    message: string | null;
    ts_utc: number;
    updated_ts: number | null;
  }): InterventionIntentRecord {
    return {
      commandId: row.command_id,
      subAccountId: row.sub_account_id,
      roundId: row.round_id,
      phase: row.phase,
      ...(row.kind !== null ? { kind: row.kind } : {}),
      ...(row.receipt_json
        ? { receipt: ExecutionInterventionReceiptSchema.parse(JSON.parse(row.receipt_json)) }
        : {}),
      ...(row.previous_round_json
        ? { previousRound: PositionRoundSchema.parse(JSON.parse(row.previous_round_json)) }
        : {}),
      ...(row.previous_reserves_json
        ? { previousReserves: JSON.parse(row.previous_reserves_json) as LedgerTransfer[] }
        : {}),
      ...(row.action_json
        ? { action: JSON.parse(row.action_json) as InterventionIntentAction }
        : {}),
      ...(row.message !== null ? { message: row.message } : {}),
      tsUtc: row.ts_utc,
      ...(row.updated_ts !== null && row.updated_ts !== undefined ? { updatedTs: row.updated_ts } : {}),
    };
  }

  getInterventionIntent(commandId: string): InterventionIntentRecord | null {
    const row = this.db
      .prepare(
        `SELECT command_id, sub_account_id, round_id, phase, kind, receipt_json,
                previous_round_json, previous_reserves_json, action_json, message, ts_utc, updated_ts
         FROM execution_intervention_intents WHERE command_id = ?`,
      )
      .get(commandId) as
      | {
          command_id: string;
          sub_account_id: string;
          round_id: string;
          phase: InterventionIntentPhase;
          kind: string | null;
          receipt_json: string | null;
          previous_round_json: string | null;
          previous_reserves_json: string | null;
          action_json: string | null;
          message: string | null;
          ts_utc: number;
          updated_ts: number | null;
        }
      | undefined;
    return row ? this.mapInterventionIntentRow(row) : null;
  }

  listInterventionIntents(filter?: {
    readonly subAccountId?: string;
    readonly phases?: readonly InterventionIntentPhase[];
    readonly roundId?: string;
  }): readonly InterventionIntentRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.subAccountId) {
      clauses.push("sub_account_id = ?");
      params.push(filter.subAccountId);
    }
    if (filter?.roundId) {
      clauses.push("round_id = ?");
      params.push(filter.roundId);
    }
    if (filter?.phases && filter.phases.length > 0) {
      clauses.push(`phase IN (${filter.phases.map(() => "?").join(", ")})`);
      params.push(...filter.phases);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT command_id, sub_account_id, round_id, phase, kind, receipt_json,
                previous_round_json, previous_reserves_json, action_json, message, ts_utc, updated_ts
         FROM execution_intervention_intents ${where} ORDER BY ts_utc ASC, command_id ASC`,
      )
      .all(...params) as {
      command_id: string;
      sub_account_id: string;
      round_id: string;
      phase: InterventionIntentPhase;
      kind: string | null;
      receipt_json: string | null;
      previous_round_json: string | null;
      previous_reserves_json: string | null;
      action_json: string | null;
      message: string | null;
      ts_utc: number;
      updated_ts: number | null;
    }[];
    return rows.map((row) => this.mapInterventionIntentRow(row));
  }

  saveJournalEntry(entryInput: TradeJournalEntry): TradeJournalEntry {
    const parsed = TradeJournalEntrySchema.parse(entryInput);
    const entry = journalAttribution(parsed, parsed.plannedCounterfactualR === undefined
      ? this.getRound(parsed.roundId)
      : null);
    this.db
      .prepare(
        `
        INSERT INTO trade_journal (journal_id, sub_account_id, round_id, ts_utc, payload_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(round_id) DO UPDATE SET
          payload_json = excluded.payload_json,
          ts_utc = excluded.ts_utc
      `,
      )
      .run(entry.journalId, entry.subAccountId, entry.roundId, entry.closedTs, JSON.stringify(entry));
    return entry;
  }

  listJournalEntries(filter?: {
    readonly subAccountId?: string;
    readonly limit?: number;
  }): readonly TradeJournalEntry[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.subAccountId) {
      clauses.push("sub_account_id = ?");
      params.push(filter.subAccountId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 200;
    const rows = this.db
      .prepare(`
        SELECT j.payload_json,
          CASE WHEN json_type(j.payload_json, '$.plannedCounterfactualR') IS NULL THEN
            (SELECT r.payload_json FROM execution_rounds r WHERE r.round_id = j.round_id)
          END AS legacy_round
        FROM trade_journal j ${where} ORDER BY ts_utc DESC LIMIT ?
      `)
      .all(...params, limit) as { payload_json: string; legacy_round: string | null }[];
    return rows.map((row) => journalAttribution(
      TradeJournalEntrySchema.parse(JSON.parse(row.payload_json)),
      row.legacy_round ? PositionRoundSchema.parse(JSON.parse(row.legacy_round)) : null,
    ));
  }

  getJournalSummary(subAccountId: string): TradeJournalSummary {
    const entries = this.listJournalEntries({ subAccountId, limit: 10_000 });
    let compliantTrades = 0;
    let violationTrades = 0;
    let compliantPnl = dec("0");
    let violationPnl = dec("0");
    let compliantTotalR = dec("0");
    let violationTotalR = dec("0");
    let totalLeakage = dec("0");
    let unevaluatedViolationTrades = 0;

    for (const entry of entries) {
      if (entry.complianceStatus === "COMPLIANT") {
        compliantTrades += 1;
        compliantPnl = compliantPnl.plus(dec(entry.realizedNetPnl));
        compliantTotalR = compliantTotalR.plus(dec(entry.actualR));
      } else {
        violationTrades += 1;
        violationPnl = violationPnl.plus(dec(entry.realizedNetPnl));
        violationTotalR = violationTotalR.plus(dec(entry.actualR));
        if (entry.complianceLeakageR === null) {
          unevaluatedViolationTrades += 1;
        } else {
          totalLeakage = totalLeakage.plus(dec(entry.complianceLeakageR));
        }
      }
    }

    return {
      subAccountId,
      totalTrades: entries.length,
      compliantTrades,
      violationTrades,
      compliantPnl: fmtDec(compliantPnl),
      violationPnl: fmtDec(violationPnl),
      compliantTotalR: fmtDec(compliantTotalR),
      violationTotalR: fmtDec(violationTotalR),
      unevaluatedViolationTrades,
      totalComplianceLeakageR: violationTrades > 0 && violationTrades === unevaluatedViolationTrades
        ? null
        : fmtDec(totalLeakage),
    };
  }

  upsertOutboxRecord(recordInput: OutboxRecord): OutboxRecord {
    const record = OutboxRecordSchema.parse(recordInput);
    this.db
      .prepare(
        `
        INSERT INTO execution_outbox (client_order_id, sub_account_id, status, payload_json, updated_ts)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(client_order_id) DO UPDATE SET
          status = excluded.status,
          payload_json = excluded.payload_json,
          updated_ts = excluded.updated_ts
      `,
      )
      .run(
        record.clientOrderId,
        record.subAccountId,
        record.status,
        JSON.stringify(record),
        record.updatedTs,
      );
    return record;
  }

  getOutboxRecord(clientOrderId: string): OutboxRecord | null {
    const row = this.db
      .prepare("SELECT payload_json FROM execution_outbox WHERE client_order_id = ?")
      .get(clientOrderId) as { payload_json: string } | undefined;
    return row ? OutboxRecordSchema.parse(JSON.parse(row.payload_json)) : null;
  }

  listOutboxRecords(filter?: {
    readonly subAccountId?: string;
    readonly statuses?: readonly OutboxRecord["status"][];
  }): readonly OutboxRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.subAccountId) {
      clauses.push("sub_account_id = ?");
      params.push(filter.subAccountId);
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      const placeholders = filter.statuses.map(() => "?").join(", ");
      clauses.push(`status IN (${placeholders})`);
      params.push(...filter.statuses);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT payload_json FROM execution_outbox ${where} ORDER BY updated_ts ASC`)
      .all(...params) as { payload_json: string }[];
    return rows.map((r) => OutboxRecordSchema.parse(JSON.parse(r.payload_json)));
  }

  upsertScriptAuthorization(authInput: ScriptLiveAuthorization): ScriptLiveAuthorization {
    const auth = ScriptLiveAuthorizationSchema.parse(authInput);
    this.db
      .prepare(
        `
        INSERT INTO script_authorizations (auth_id, sub_account_id, strategy_id, strategy_version_hash, payload_json, updated_ts)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(auth_id) DO UPDATE SET
          strategy_version_hash = excluded.strategy_version_hash,
          payload_json = excluded.payload_json,
          updated_ts = excluded.updated_ts
      `,
      )
      .run(
        auth.authId,
        auth.subAccountId,
        auth.strategyId,
        auth.strategyVersionHash,
        JSON.stringify(auth),
        auth.authorizedTs,
      );
    return auth;
  }

  findScriptAuthorization(
    subAccountId: string,
    strategyId: string,
    strategyVersionHash: string,
  ): ScriptLiveAuthorization | null {
    const row = this.db
      .prepare(
        `
        SELECT payload_json FROM script_authorizations
        WHERE sub_account_id = ? AND strategy_id = ? AND strategy_version_hash = ?
      `,
      )
      .get(subAccountId, strategyId, strategyVersionHash) as { payload_json: string } | undefined;
    if (!row) {
      return null;
    }
    const parsed = ScriptLiveAuthorizationSchema.parse(JSON.parse(row.payload_json));
    return parsed.enabled ? parsed : null;
  }

  saveReconciliationReport(reportInput: ReconciliationReport): ReconciliationReport {
    const report = ReconciliationReportSchema.parse(reportInput);
    this.db
      .prepare(
        `
        INSERT INTO reconciliation_reports (report_id, sub_account_id, checked_ts, payload_json)
        VALUES (?, ?, ?, ?)
      `,
      )
      .run(report.reportId, report.subAccountId, report.checkedTs, JSON.stringify(report));
    return report;
  }

  listReconciliationReports(
    subAccountId?: string,
    limit = 50,
  ): readonly ReconciliationReport[] {
    const rows = subAccountId
      ? (this.db
          .prepare(
            "SELECT payload_json FROM reconciliation_reports WHERE sub_account_id = ? ORDER BY checked_ts DESC LIMIT ?",
          )
          .all(subAccountId, limit) as { payload_json: string }[])
      : (this.db
          .prepare("SELECT payload_json FROM reconciliation_reports ORDER BY checked_ts DESC LIMIT ?")
          .all(limit) as { payload_json: string }[]);
    return rows.map((r) => ReconciliationReportSchema.parse(JSON.parse(r.payload_json)));
  }
}
