import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBoundaries } from '../../../scripts/check-boundaries.mjs';
import {
    CLASSIC_INPUT_LABELS,
    classicSpecs,
    ema,
    rsi,
    sma,
    type ClassicIndicatorSpec,
    type InputValue,
    type OHLCV,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_SRC_DIR = path.resolve(__dirname, '../src');

function makeBars(count: number): OHLCV[] {
    const start = 1_700_000_000_000;
    const bars: OHLCV[] = [];
    for (let i = 0; i < count; i++) {
        const close = 100 + Math.sin(i / 4) * 5 + i * 0.1;
        const open = close - Math.cos(i / 3) * 0.8;
        bars.push({
            time: start + i * 60_000,
            open,
            high: Math.max(open, close) + 1.2,
            low: Math.min(open, close) - 1.1,
            close,
            volume: 1_000 + i * 10,
        });
    }
    return bars;
}

function defaultsOf(spec: ClassicIndicatorSpec): Record<string, InputValue> {
    return Object.fromEntries(spec.inputs.map((i) => [i.key, i.defval]));
}

describe('@talaria/classic-indicators pure catalog & boundary contract', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir) rmSync(dir, { recursive: true, force: true });
        }
    });

    it('exposes the full classic indicator catalog with unique types and localization descriptors', () => {
        expect(classicSpecs.length).toBeGreaterThanOrEqual(100);
        const types = classicSpecs.map((s) => s.type);
        expect(new Set(types).size).toBe(types.length);

        const nonCorrelation = classicSpecs.filter(
            (s) => s.type !== 'correlation-coefficient' && s.type !== 'correlation-log',
        );
        expect(classicSpecs.some((s) => s.type === 'correlation-coefficient')).toBe(true);
        expect(classicSpecs.some((s) => s.type === 'correlation-log')).toBe(true);
        expect(nonCorrelation.length).toBeGreaterThanOrEqual(100);

        const emaSpec = classicSpecs.find((s) => s.type === 'ema');
        expect(emaSpec).toBeDefined();
        expect(typeof emaSpec!.title).toBe('object');
        expect((emaSpec!.title as { id: string }).id).toBe('indicator.ema.title');
        expect(CLASSIC_INPUT_LABELS.groups?.Settings).toBeDefined();
        expect(CLASSIC_INPUT_LABELS.options?.Close).toBeDefined();
    });

    it('computes every spec deterministically with zero DOM or Node I/O', () => {
        const bars = makeBars(80);
        const external = new Map<string, readonly OHLCV[]>([
            ['BTCUSDT', bars],
            ['ETHUSDT', makeBars(80).map((b) => ({ ...b, close: b.close * 0.5 }))],
        ]);

        for (const spec of classicSpecs) {
            const inputs = defaultsOf(spec);
            if (spec.type === 'correlation-coefficient') inputs.symbol = 'ETHUSDT';
            if (spec.type === 'correlation-log') {
                inputs.instrument = 'BTCUSDT';
                inputs.instrument2 = 'ETHUSDT';
            }
            const first = spec.compute(bars, inputs, external);
            const second = spec.compute(bars, inputs, external);
            expect(
                first.plots.length + (first.polylines?.length ?? 0) + (first.markers?.length ?? 0),
                spec.type,
            ).toBeGreaterThan(0);
            expect(first).toEqual(second);
            for (const plot of first.plots) {
                expect(plot.values.length, `${spec.type}.${plot.key}`).toBe(bars.length);
            }
        }
    });

    it('keeps math primitives consistent and warmup-safe', () => {
        expect(sma([1, 2, 3, 4], 2).slice(1)).toEqual([1.5, 2.5, 3.5]);
        expect(sma([1, 2, 3], 2)[0]).toBeNaN();
        expect(ema([1, 2, 3, 4], 2)[1]).toBeCloseTo(1.5, 10);
        expect(rsi([1, 2, 3, 4, 5, 6], 3)[5]).toBeCloseTo(100, 6);
    });

    it('contains zero DOM, Canvas, Node I/O, or @luxalgo imports in src/', () => {
        const files = readdirSync(PKG_SRC_DIR).filter((f) => f.endsWith('.ts'));
        expect(files.length).toBeGreaterThan(0);
        for (const file of files) {
            const content = readFileSync(path.join(PKG_SRC_DIR, file), 'utf8');
            expect(content, file).not.toMatch(/from\s+['"](?:node:|fs|path|os|crypto|@luxalgo\/)/);
            expect(content, file).not.toMatch(/\b(?:Date\.now|performance\.now|window\.|document\.|HTMLElement|CanvasRenderingContext2D)\b/);
        }
    });

    it('enforces L0 zero-I/O and forbids @luxalgo/* in check-boundaries while permitting statistical number math', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'talaria-classic-boundary-'));
        tempDirs.push(root);
        const write = (rel: string, content: string) => {
            const abs = path.join(root, rel);
            mkdirSync(path.dirname(abs), { recursive: true });
            writeFileSync(abs, content, 'utf8');
        };

        write(
            'packages/classic-indicators/package.json',
            JSON.stringify({ name: '@talaria/classic-indicators' }),
        );
        write(
            'packages/classic-indicators/src/good.ts',
            `export function mean(xs: number[]): number { return xs.reduce((a, b) => a + b, 0) / (xs.length || 1) + 0.0; }\n`,
        );
        write(
            'packages/classic-indicators/src/bad.ts',
            `import fs from "node:fs";\nimport path from "path";\nimport { Vela } from "@luxalgo/vela";\nexport const t = Date.now();\nexport const f = () => fetch("https://example.com");\nexport { fs, path, Vela };\n`,
        );
        write(
            'packages/core/package.json',
            JSON.stringify({
                name: '@talaria/core',
                dependencies: { '@talaria/classic-indicators': 'workspace:*' },
            }),
        );
        write(
            'packages/core/src/bad-float.ts',
            `import { classicSpecs } from "@talaria/classic-indicators";\nexport const x = 0.25;\nexport { classicSpecs };\n`,
        );

        const report = checkBoundaries(root);
        const goodViolations = report.violations.filter((v) => v.file.includes('classic-indicators/src/good.ts'));
        const badViolations = report.violations.filter((v) => v.file.includes('classic-indicators/src/bad.ts'));
        const coreViolations = report.violations.filter((v) => v.file.includes('core/src/bad-float.ts'));

        expect(goodViolations).toEqual([]);
        expect(badViolations.some((v) => v.rule === 'ZERO_IO_VIOLATION')).toBe(true);
        expect(badViolations.some((v) => v.rule === 'WALL_CLOCK_VIOLATION')).toBe(true);
        expect(badViolations.some((v) => v.rule === 'DAG_VIOLATION')).toBe(true);
        // core can depend on @talaria/classic-indicators (no DAG violation), but still enforces noRawFloat
        expect(coreViolations.some((v) => v.rule === 'DAG_VIOLATION')).toBe(false);
        expect(coreViolations.some((v) => v.rule === 'PRECISION_VIOLATION')).toBe(true);
    });
});
