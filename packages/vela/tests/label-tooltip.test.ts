// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DARK_THEME } from '../src/core/theme';
import { LabelTooltip } from '../src/renderers/native/chrome/LabelTooltip';

afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('LabelTooltip multiline attribution', () => {
    it('renders multiline text with pre-line whitespace, 1.45 line height, and 300px max width', () => {
        vi.useFakeTimers();
        const plot = document.createElement('div');
        Object.defineProperty(plot, 'clientWidth', { value: 600 });
        Object.defineProperty(plot, 'clientHeight', { value: 400 });
        plot.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400, x: 0, y: 0, toJSON: () => ({}) });
        document.body.appendChild(plot);

        const tipText = '★A+ OB · Sweep · H2\nOB: Bullish mitigation\nSweep: London low';
        const tooltip = new LabelTooltip(plot, {
            theme: () => DARK_THEME,
            lookup: () => tipText,
            lineValue: () => null,
        });

        const move = new Event('pointermove') as PointerEvent;
        Object.assign(move, { pointerType: 'mouse', buttons: 0, clientX: 120, clientY: 80 });
        plot.dispatchEvent(move);
        vi.advanceTimersByTime(400);

        const tip = plot.firstElementChild as HTMLElement | null;
        expect(tip).not.toBeNull();
        expect(tip!.textContent).toBe(tipText);
        expect(tip!.style.whiteSpace).toBe('pre-line');
        expect(tip!.style.lineHeight).toBe('1.45');
        expect(tip!.style.maxWidth).toBe('300px');

        tooltip.destroy();
    });
});
