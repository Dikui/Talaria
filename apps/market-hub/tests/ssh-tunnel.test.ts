// ADR-0017: inspect the macOS launch agent without opening a network connection.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe.runIf(process.platform === "darwin")("local Hub SSH tunnel", () => {
  const template = fileURLToPath(
    new URL("../deploy/com.talaria.market-hub-tunnel.plist", import.meta.url),
  );

  function launchAgent() {
    const json = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", template]);
    return JSON.parse(json.toString()) as {
      ProgramArguments: string[];
      KeepAlive: boolean;
      ThrottleInterval: number;
    };
  }

  it("lets launchd restart a single foreground SSH process", () => {
    const agent = launchAgent();
    expect(agent.ProgramArguments[0]).toBe("/usr/bin/ssh");
    expect(agent.KeepAlive).toBe(true);
    expect(agent.ThrottleInterval).toBeGreaterThan(0);
    expect(agent.ProgramArguments).not.toContain("-f");
  });

  it("forwards only the loopback Hub through the dedicated IEPL proxy", () => {
    const args = launchAgent().ProgramArguments.slice(1);
    expect(args.slice(0, 2)).toEqual(["-F", "/dev/null"]);
    const identity = args.indexOf("-i") + 1;
    expect(identity).toBeGreaterThan(0);
    // Use a synthetic identity path for ssh -G. No real key or user config is needed.
    args[identity] = "/dev/null";
    const options = execFileSync("/usr/bin/ssh", ["-G", ...args], { encoding: "utf8" }).split("\n");
    expect(options.filter((line) => line.startsWith("localforward "))).toEqual([
      "localforward [127.0.0.1]:8787 [127.0.0.1]:8787",
    ]);
    expect(options).toContain(
      "proxycommand /usr/bin/nc -G 8 -X connect -x 127.0.0.1:17987 %h %p",
    );
    expect(options).toContain("exitonforwardfailure yes");
    expect(options).toContain("batchmode yes");
    expect(options).toContain("stricthostkeychecking true");
    expect(options).toContain("identitiesonly yes");
    expect(options).toContain("serveraliveinterval 5");
    expect(options).toContain("serveralivecountmax 2");
  });
});
