// Regression for the Hub cgroup OOM on 2026-12-29. Sample outside the Node event loop.
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { createMemoryProbe } from "../src/memory-monitor.js";

const MiB = 1024 ** 2;

// Synthetic cgroup v2 and procfs entries, including a large reclaimable file cache.
function fixture() {
  const files: Record<string, string> = {
    "cgroup.procs": "123\n",
    "memory.current": String(440 * MiB),
    "memory.max": String(448 * MiB),
    "memory.peak": String(445 * MiB),
    "memory.stat": `anon ${210 * MiB}\nfile ${218 * MiB}\nshmem ${2 * MiB}\nkernel ${10 * MiB}\nsock ${2 * MiB}`,
    "memory.events": "max 7\noom 0\noom_kill 0",
    "memory.pressure": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0",
    "io.pressure": "some avg10=52.30 avg60=0.00 avg300=0.00 total=0",
    status: "Name:\tMainThread\nVmRSS:\t235520 kB\nVmHWM:\t245760 kB",
    meminfo: "MemAvailable:   307200 kB",
  };
  const sample = createMemoryProbe((path) => {
    const value = files[basename(path)];
    if (value === undefined) throw new Error("missing file");
    return value;
  });
  return { files, sample };
}

describe("Hub memory monitor", () => {
  it("reports process and cgroup usage without alarming on reclaimable cache alone", () => {
    expect(fixture().sample()).toMatchObject({
      level: "ok", pid: 123, currentMiB: 440, limitMiB: 448, peakMiB: 445,
      rssMiB: 230, rssPeakMiB: 240, anonMiB: 210, fileMiB: 218, sockMiB: 2,
      nonCacheMiB: 224, hostAvailableMiB: 300, ioStallPct10s: 52.3,
    });
  });

  it("warns at 80%, escalates at 90% and follows live limit changes", () => {
    const { files, sample } = fixture();
    files["memory.stat"] = "anon 0\nfile 0\nshmem 0\nkernel 0\nsock 0";
    files["memory.max"] = String(400 * MiB);
    files["memory.current"] = String(320 * MiB);
    expect(sample().level).toBe("warning");
    files["memory.current"] = String(360 * MiB);
    expect(sample().level).toBe("critical");
    files["memory.max"] = String(480 * MiB);
    expect(sample().level).toBe("ok");
  });

  it("detects memory stalls and new OOM kills even after usage drops", () => {
    const { files, sample } = fixture();
    files["memory.pressure"] = "some avg10=13.00 avg60=1.00 avg300=0.00 total=1";
    expect(sample().level).toBe("warning");
    files["memory.pressure"] = "some avg10=0.00";
    files["memory.events"] = "max 15\noom 1\noom_kill 1";
    expect(sample()).toMatchObject({ level: "critical", oomKills: 1 });
    expect(sample().level).toBe("ok");
    files["cgroup.procs"] = "";
    expect(sample().level).toBe("unavailable");
    files["cgroup.procs"] = "456";
    files["memory.events"] = "max 0\noom 0\noom_kill 0";
    expect(sample()).toMatchObject({ pid: 456, level: "ok" });
  });
});
