// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { GlobalExceptionBannerStack } from "../src/renderer/components/GlobalExceptionBannerStack.js";
import {
  TASK_BANNER_PRIORITY,
  TaskBannerStack,
  type TaskBannerItem,
  type TaskBannerKind,
} from "../src/renderer/components/TaskBannerStack.js";

afterEach(() => {
  cleanup();
});

// [small][spec] Source: .scratch/trade-layout-v2/issues/05-banners.md §2
describe("GlobalExceptionBannerStack", () => {
  it("stacks locked stop above daemon stopped above gateway error, keeps locked non-dismissible, and allows dismissing gateway error", () => {
    const onUnlockRequest = vi.fn();
    const onRecoverDaemon = vi.fn();
    const onRetryError = vi.fn();
    const onDismissError = vi.fn();

    render(
      <GlobalExceptionBannerStack
        locale="zh-CN"
        systemMode="LATCHED_STOP"
        daemonStatus={{ state: "stopped", restartAttempts: 2, error: "crash" }}
        errorBanner="GET /v1/bars timeout"
        canRecoverDaemon
        onUnlockRequest={onUnlockRequest}
        onRecoverDaemon={onRecoverDaemon}
        onRetryError={onRetryError}
        onDismissError={onDismissError}
      />,
    );

    const stack = screen.getByTestId("global-exception-stack");
    const locked = within(stack).getByTestId("latching-stop-banner");
    const daemon = within(stack).getByTestId("daemon-status-banner");
    const error = within(stack).getByTestId("gateway-error-banner");

    expect(stack.children[0]).toBe(locked);
    expect(stack.children[1]).toBe(daemon);
    expect(stack.children[2]).toBe(error);

    expect(locked.classList.contains("is-locked")).toBe(true);
    expect(daemon.classList.contains("is-daemon")).toBe(true);
    expect(error.classList.contains("is-error")).toBe(true);
    expect(error.classList.contains("error-banner")).toBe(true);

    // Locked stop banner cannot be dismissed; only unlock is available.
    expect(within(locked).queryByRole("button", { name: /关闭|dismiss|close/i })).toBeNull();
    fireEvent.click(within(locked).getByTestId("unlock-stop-btn"));
    expect(onUnlockRequest).toHaveBeenCalledTimes(1);

    // Daemon stopped exposes recover button and cannot be dismissed.
    expect(within(daemon).queryByRole("button", { name: /关闭|dismiss|close/i })).toBeNull();
    fireEvent.click(within(daemon).getByTestId("daemon-banner-recover-btn"));
    expect(onRecoverDaemon).toHaveBeenCalledTimes(1);

    // Gateway error exposes both retry and dismiss buttons.
    fireEvent.click(within(error).getByTestId("gateway-error-retry-btn"));
    expect(onRetryError).toHaveBeenCalledTimes(1);
    fireEvent.click(within(error).getByTestId("gateway-error-dismiss-btn"));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when system is running, daemon is running, and no error exists", () => {
    const { container } = render(
      <GlobalExceptionBannerStack
        locale="en"
        systemMode="ACTIVE"
        daemonStatus={{ state: "running", restartAttempts: 0 }}
        errorBanner={null}
        onUnlockRequest={() => {}}
        onRetryError={() => {}}
        onDismissError={() => {}}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("re-displays gateway error when a new error arrives after dismissal", () => {
    const onDismissError = vi.fn();
    const { rerender } = render(
      <GlobalExceptionBannerStack
        locale="en"
        systemMode="ACTIVE"
        daemonStatus={{ state: "running", restartAttempts: 0 }}
        errorBanner="Request failed"
        onUnlockRequest={() => {}}
        onRetryError={() => {}}
        onDismissError={onDismissError}
      />,
    );
    expect(screen.getByTestId("gateway-error-banner").textContent).toContain("Request failed");

    rerender(
      <GlobalExceptionBannerStack
        locale="en"
        systemMode="ACTIVE"
        daemonStatus={{ state: "running", restartAttempts: 0 }}
        errorBanner={null}
        onUnlockRequest={() => {}}
        onRetryError={() => {}}
        onDismissError={onDismissError}
      />,
    );
    expect(screen.queryByTestId("gateway-error-banner")).toBeNull();

    rerender(
      <GlobalExceptionBannerStack
        locale="en"
        systemMode="ACTIVE"
        daemonStatus={{ state: "running", restartAttempts: 0 }}
        errorBanner="Request failed"
        onUnlockRequest={() => {}}
        onRetryError={() => {}}
        onDismissError={onDismissError}
      />,
    );
    expect(screen.getByTestId("gateway-error-banner").textContent).toContain("Request failed");
  });
});

function makeTaskItem(kind: TaskBannerKind, badge: string, summary: string): TaskBannerItem {
  return {
    kind,
    badge,
    summary,
    render: () => (
      <div className="task-banner" data-testid={`fake-task-${kind}`} role="status">
        <span className={`task-banner-badge is-${kind}`}>{badge}</span>
        <span>{summary}</span>
      </div>
    ),
  };
}

// [small][spec] Source: .scratch/trade-layout-v2/issues/05-banners.md §1
describe("TaskBannerStack", () => {
  it("prioritizes snapshot > backtest > bar-replay > pick > wakeup regardless of input order", () => {
    expect(TASK_BANNER_PRIORITY).toEqual([
      "snapshot",
      "backtest",
      "bar-replay",
      "pick",
      "wakeup",
    ]);

    const allTasks: TaskBannerItem[] = [
      makeTaskItem("wakeup", "当前唤醒", "BTC 1h"),
      makeTaskItem("bar-replay", "K 线推演", "剩余 10 根"),
      makeTaskItem("pick", "选锚点", "区间"),
      makeTaskItem("backtest", "回测复盘", "bt-001"),
      makeTaskItem("snapshot", "只读快照回放", "snap-001"),
    ];

    const { rerender } = render(<TaskBannerStack locale="zh-CN" items={allTasks} />);
    expect(screen.getByTestId("fake-task-snapshot")).toBeTruthy();
    expect(screen.queryByTestId("fake-task-backtest")).toBeNull();
    expect(screen.queryByTestId("fake-task-bar-replay")).toBeNull();
    expect(screen.queryByTestId("fake-task-pick")).toBeNull();
    expect(screen.queryByTestId("fake-task-wakeup")).toBeNull();
    expect(screen.getByTestId("task-banner-more-btn").textContent).toBe("另有 4 项");

    const withoutSnapshot = allTasks.filter((t) => t.kind !== "snapshot");
    rerender(<TaskBannerStack locale="zh-CN" items={withoutSnapshot} />);
    expect(screen.getByTestId("fake-task-backtest")).toBeTruthy();
    expect(screen.getByTestId("task-banner-more-btn").textContent).toBe("另有 3 项");

    const withoutBacktest = withoutSnapshot.filter((t) => t.kind !== "backtest");
    rerender(<TaskBannerStack locale="zh-CN" items={withoutBacktest} />);
    expect(screen.getByTestId("fake-task-bar-replay")).toBeTruthy();
    expect(screen.getByTestId("task-banner-more-btn").textContent).toBe("另有 2 项");

    const withoutBarReplay = withoutBacktest.filter((t) => t.kind !== "bar-replay");
    rerender(<TaskBannerStack locale="zh-CN" items={withoutBarReplay} />);
    expect(screen.getByTestId("fake-task-pick")).toBeTruthy();
    expect(screen.getByTestId("task-banner-more-btn").textContent).toBe("另有 1 项");

    const onlyWakeup = withoutBarReplay.filter((t) => t.kind !== "pick");
    rerender(<TaskBannerStack locale="zh-CN" items={onlyWakeup} />);
    expect(screen.getByTestId("fake-task-wakeup")).toBeTruthy();
    expect(screen.queryByTestId("task-banner-more-btn")).toBeNull();
  });

  it("lets users switch between concurrent tasks, return to top priority, and restore focus on Escape", () => {
    const items: TaskBannerItem[] = [
      makeTaskItem("wakeup", "当前唤醒", "BTC 1h"),
      makeTaskItem("snapshot", "只读快照回放", "snap-001"),
    ];

    const { rerender } = render(<TaskBannerStack locale="zh-CN" items={items} />);
    const moreBtn = screen.getByTestId("task-banner-more-btn");
    moreBtn.focus();
    fireEvent.click(moreBtn);

    const switcher = screen.getByTestId("task-banner-switcher");
    const menuItems = within(switcher).getAllByRole("menuitem");
    expect(menuItems[0]?.getAttribute("data-testid")).toBe("task-banner-switch-snapshot");
    expect(menuItems[1]?.getAttribute("data-testid")).toBe("task-banner-switch-wakeup");

    // Escape closes switcher and restores focus to trigger button.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("task-banner-switcher")).toBeNull();
    expect(document.activeElement).toBe(moreBtn);

    // Switch to wakeup banner and verify return-to-top control.
    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByTestId("task-banner-switch-wakeup"));
    expect(screen.getByTestId("fake-task-wakeup")).toBeTruthy();
    expect(screen.queryByTestId("fake-task-snapshot")).toBeNull();
    expect(screen.getByTestId("task-banner-slot").getAttribute("data-viewing-override")).toBe(
      "true",
    );

    fireEvent.click(screen.getByTestId("task-banner-more-btn"));
    fireEvent.click(screen.getByTestId("task-banner-return-top-btn"));
    expect(screen.getByTestId("fake-task-snapshot")).toBeTruthy();
    expect(screen.getByTestId("task-banner-slot").getAttribute("data-viewing-override")).toBeNull();

    // Entering a newly higher-priority task or removing the overridden task resets to highest.
    rerender(
      <TaskBannerStack
        locale="zh-CN"
        items={[
          makeTaskItem("wakeup", "当前唤醒", "BTC 1h"),
          makeTaskItem("backtest", "回测复盘", "bt-001"),
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId("task-banner-more-btn"));
    fireEvent.click(screen.getByTestId("task-banner-switch-wakeup"));
    expect(screen.getByTestId("fake-task-wakeup")).toBeTruthy();

    rerender(
      <TaskBannerStack
        locale="zh-CN"
        items={[
          makeTaskItem("wakeup", "当前唤醒", "BTC 1h"),
          makeTaskItem("backtest", "回测复盘", "bt-001"),
          makeTaskItem("snapshot", "只读快照回放", "snap-002"),
        ]}
      />,
    );
    expect(screen.getByTestId("fake-task-snapshot")).toBeTruthy();
    expect(screen.getByTestId("task-banner-slot").getAttribute("data-viewing-override")).toBeNull();
  });

  it("uses localized English overflow label and renders nothing when empty", () => {
    const { container, rerender } = render(<TaskBannerStack locale="en" items={[]} />);
    expect(container.firstChild).toBeNull();

    rerender(
      <TaskBannerStack
        locale="en"
        items={[
          makeTaskItem("pick", "Pick Anchor", "range"),
          makeTaskItem("wakeup", "Active Wakeup", "BTC 1h"),
        ]}
      />,
    );
    expect(screen.getByTestId("task-banner-more-btn").textContent).toBe("+1 more");
  });
});
