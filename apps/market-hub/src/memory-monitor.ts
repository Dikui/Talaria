// Run in a separate systemd unit so a stalled Hub cannot stop sampling.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const group = "/sys/fs/cgroup/system.slice/talaria-market-hub.service";
const mib = (bytes: number) => Math.round((bytes / 1024 ** 2) * 10) / 10;

function field(text: string, name: string): number {
  const match = text.match(new RegExp(`^${name}:?\\s+(\\d+)`, "m"));
  if (!match) throw new Error(`Missing ${name}`);
  return Number(match[1]); // @talaria-allow-number: non-financial Linux cgroup telemetry
}

function stall(text: string): number {
  const match = text.match(/^some avg10=([\d.]+)/m);
  if (!match) throw new Error("Missing pressure data");
  return Number(match[1]); // @talaria-allow-number: non-financial Linux cgroup telemetry
}

export function createMemoryProbe(read = (path: string) => readFileSync(path, "utf8")) {
  const cgroup = (name: string) => read(`${group}/${name}`).trim();
  let lastKills = 0;
  return () => {
    try {
      // The deployed Hub unit has one process. Read its PID again after every restart.
      const pid = Number(cgroup("cgroup.procs").split(/\s+/)[0]); // @talaria-allow-number: non-financial Linux cgroup telemetry
      if (!Number.isInteger(pid) || pid <= 0) throw new Error("Hub process unavailable");
      const status = read(`/proc/${pid}/status`);
      const current = Number(cgroup("memory.current")); // @talaria-allow-number: non-financial Linux cgroup telemetry
      const limit = Number(cgroup("memory.max")); // @talaria-allow-number: non-financial Linux cgroup telemetry
      if (!Number.isFinite(limit) || limit <= 0) throw new Error("Expected a finite MemoryMax");
      const stat = cgroup("memory.stat");
      const events = cgroup("memory.events");
      const oomKills = field(events, "oom_kill");
      const memoryStallPct10s = stall(cgroup("memory.pressure"));
      // File cache can grow to the limit during normal operation. Keep shmem in the estimate.
      const file = field(stat, "file");
      const nonCache = Math.max(0, current - file + field(stat, "shmem"));
      const ratio = nonCache / limit;
      const level = oomKills > lastKills || ratio >= 0.9 ? "critical" // @talaria-allow-number: non-financial Linux cgroup telemetry
        : ratio >= 0.8 || memoryStallPct10s >= 10 ? "warning" : "ok"; // @talaria-allow-number: non-financial Linux cgroup telemetry
      const sample = {
        level, pid, currentMiB: mib(current), limitMiB: mib(limit),
        peakMiB: mib(Number(cgroup("memory.peak"))), nonCacheMiB: mib(nonCache), // @talaria-allow-number: non-financial Linux cgroup telemetry
        anonMiB: mib(field(stat, "anon")), fileMiB: mib(file),
        kernelMiB: mib(field(stat, "kernel")), sockMiB: mib(field(stat, "sock")),
        rssMiB: mib(field(status, "VmRSS") * 1024),
        rssPeakMiB: mib(field(status, "VmHWM") * 1024),
        hostAvailableMiB: mib(field(read("/proc/meminfo"), "MemAvailable") * 1024),
        memoryStallPct10s, ioStallPct10s: stall(cgroup("io.pressure")),
        maxHits: field(events, "max"), oom: field(events, "oom"), oomKills,
      };
      lastKills = oomKills;
      return sample;
    } catch (error) {
      return { level: "unavailable", error: error instanceof Error ? error.message : String(error) };
    }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const sample = createMemoryProbe();
  const log = () => {
    const record = sample();
    // systemd strips the syslog prefix and indexes PRIORITY for journalctl -p.
    const priority = record.level === "critical" ? 2 : record.level === "ok" ? 6 : 4;
    process.stdout.write(`<${priority}>${JSON.stringify(record)}\n`);
  };
  log();
  setInterval(log, 15_000);
}
