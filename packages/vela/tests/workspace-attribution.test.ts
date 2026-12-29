// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { VelaWorkspace } from '../src/workspace/VelaWorkspace';
import type { ChartCell } from '../src/workspace/ChartCell';
import { installCanvasStandIn } from './support/canvas-stand-in';

(globalThis as { CSS?: unknown }).CSS ??= { escape: (v: string) => v };
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

const WORKSPACE_TIMEOUT = 30_000;

let restoreCanvas: () => void;
beforeAll(() => {
    restoreCanvas = installCanvasStandIn();
});
afterAll(() => restoreCanvas());

const disposers: Array<() => void> = [];
afterEach(() => {
    while (disposers.length) disposers.pop()!();
    document.body.replaceChildren();
});

function createWorkspace(): { host: HTMLElement; ws: VelaWorkspace } {
    const host = document.createElement('div');
    document.body.append(host);
    const ws = new VelaWorkspace(host, { layout: '4' } as never);
    disposers.push(() => ws.destroy());
    return { host, ws };
}

describe('workspace attribution mark mounting', () => {
    it('mounts the single data-vela-screenshot="1" mark directly on the outer VelaWorkspace container above cell overlays', () => {
        const { host, ws } = createWorkspace();
        const root = host.querySelector<HTMLElement>('.vela-workspace')!;
        const directMarks = [...root.querySelectorAll<HTMLElement>(':scope > .vela-attribution')];
        expect(directMarks).toHaveLength(1);
        const mark = directMarks[0]!;
        const cells = ws.cells() as ChartCell[];

        expect(mark).toBeTruthy();
        expect(mark.dataset.velaScreenshot).toBe('1');
        expect(mark.style.display).not.toBe('none');
        expect(mark.parentElement).toBe(root);
        expect(Number(mark.style.zIndex)).toBeGreaterThanOrEqual(31);
        for (const cell of cells) {
            expect(cell.host.contains(mark)).toBe(false);
        }

        // Maximizing a non-bottom-left pane hides the others (including the bottom-left slot),
        // yet the workspace-level attribution mark remains mounted on root and unhidden.
        ws.maximizeCell(cells[1]!.id);
        expect(cells[2]!.host.style.display).toBe('none');
        expect(mark.parentElement).toBe(root);
        expect(mark.style.display).not.toBe('none');
        expect(mark.dataset.velaScreenshot).toBe('1');

        // Layout switch keeps the mark directly on root, outside every cell host.
        ws.setLayout('2h');
        expect(mark.parentElement).toBe(root);
        for (const cell of ws.cells() as ChartCell[]) {
            expect(cell.host.contains(mark)).toBe(false);
        }
    }, WORKSPACE_TIMEOUT);
});
