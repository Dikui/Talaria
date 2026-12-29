/** Where a bar replay stands (`chart.replay.state`). */
export interface ReplayState {
    /** Replay mode is on: the chart shows history up to the cursor, live updates are paused.
     *  Stays on through a timeframe/session switch while the new bars load (`cursorTime`
     *  is null until the replay resumes on them). */
    active: boolean;
    /** Bars are being revealed on a timer (`play`), as opposed to paused / stepped by hand. */
    playing: boolean;
    /** Open time (epoch ms) of the newest bar on screen; null when replay is off. */
    cursorTime: number | null;
    /** Bars still hidden to the right of the cursor. */
    remaining: number;
    /** Open time (epoch ms) of the next hidden bar; null when nothing is left or replay is off.
     *  Lets a host keep several charts on one clock (see `VelaWorkspace.replay`). */
    nextTime: number | null;
    /** Delay between two revealed native bars while playing (ms). */
    intervalMs: number;
}

/** Options for {@link ReplayControl.start}. */
export interface ReplayStartOptions {
    /**
     * Epoch ms. The chart keeps every bar that opened at or before it and hides the rest.
     * Older than the loaded history ⇒ the history is deepened first (clamped to the
     * oldest bar the source serves).
     */
    from: number;
}

/** Why a replay ended (`replay:end`). */
export type ReplayEndReason = 'stopped' | 'finished' | 'market';

/** What the chart implements behind {@link ReplayControl}. */
export interface ReplayController {
    replayStart(opts: ReplayStartOptions): Promise<void>;
    replayStep(): boolean;
    replayPlay(intervalMs?: number): void;
    replayPause(): void;
    replayStop(): void;
    replayState(): ReplayState;
    replayBounds(): ReplayBounds | null;
}

/** The open times of the oldest and newest bar a replay can start from (`chart.replay.bounds`). */
export interface ReplayBounds {
    first: number;
    last: number;
}

/**
 * The chart's bar-replay control surface (`chart.replay`) — sibling of `chart.data` /
 * `chart.marks`. Rewinds the chart to a past bar and reveals the following native bars one
 * at a time, by hand or on a timer, from the history already in memory (nothing is refetched
 * and no intrabar OHLCV bars are synthesized). Revealed bars travel the exact path of a live
 * bar: indicators, chart-type engines and the `bar` event see them as new bars — but script
 * alerts stay quiet (a replayed bar is history, not a live signal). Live updates pause for
 * the duration; `stop()` (or revealing the last bar) restores the full history and resumes
 * them. A timeframe or session switch carries the replay over to the new bars at the same
 * point in time; a symbol switch ends it.
 */
export class ReplayControl {
    constructor(private readonly ctrl: ReplayController) {}

    /**
     * Enter replay (or seek, when already replaying) at `opts.from`. Resolves once the
     * chart shows the rewound history — after any in-flight history load has finished.
     * Starts paused; call {@link play} or {@link step}.
     */
    start(opts: ReplayStartOptions): Promise<void> {
        return this.ctrl.replayStart(opts);
    }

    /** Reveal the next native bar. Returns false when replay is off or nothing is left. */
    step(): boolean {
        return this.ctrl.replayStep();
    }

    /** Reveal the next native bar (alias of {@link step}; intrabar tick synthesis is disabled). */
    stepUpdate(): boolean {
        return this.ctrl.replayStep();
    }

    /** Reveal one native bar every `intervalMs` (default: the last interval used, else 1000).
     *  Calling it again while playing changes the pace. */
    play(intervalMs?: number): this {
        this.ctrl.replayPlay(intervalMs);
        return this;
    }

    pause(): this {
        this.ctrl.replayPause();
        return this;
    }

    /** Leave replay: the full history comes back and live updates resume. Also cancels a
     *  `start()` still loading older history (the chart returns to its previous depth). */
    stop(): this {
        this.ctrl.replayStop();
        return this;
    }

    get state(): ReplayState {
        return this.ctrl.replayState();
    }

    /** The loaded history a replay can walk — hidden bars included while replaying. Null
     *  before any bar loaded. A start older than `first` deepens the history first. */
    get bounds(): ReplayBounds | null {
        return this.ctrl.replayBounds();
    }
}
