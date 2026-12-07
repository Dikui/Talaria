# Push Rules

`safe-push` 的受限豁免。只覆盖已人工核对为假的测试令牌、桥接配置字段和 token 变量标识；真实凭据（AWS/GitHub/私钥等）仍由扫描器的固定规则拦截。

```safe-push-allow
docs/agents/push-rules.md  ^.*$
packages/gateway/src/http-server.ts  const token = this\.extractBearerFromHeader\(req\)( \?\? url\.searchParams\.get\("token"\))?;$
apps/desktop/src/electron/daemon-manager.ts  humanToken: (descriptor|daemon\.descriptor)\.tokens\.HUMAN,$
apps/desktop/src/electron/main.ts  token: connection\.humanToken,$
apps/desktop/src/renderer/lib/connection.ts  (const token = params\.get\("token"\) \?\? params\.get\("humanToken"\);|humanToken: json\.humanToken,)$
apps/desktop/tests/five-part-e2e.test.ts  const agentToken = daemon\.descriptor\.tokens\.EXTERNAL_AGENT;$
apps/desktop/vite.config.ts  humanToken: (envToken|raw\.tokens\.HUMAN),$
apps/desktop/tests/part3-e2e.test.tsx  humanToken: daemon\.descriptor\.tokens\.HUMAN,$
apps/desktop/tests/vela-workbench-host.test.tsx  humanToken: "test-token",$
apps/desktop/tests/vela-workspace-chrome.test.tsx  humanToken: "test-token",$
apps/desktop/tests/vela-cell-bridge.test.ts  humanToken: "test-token",$
apps/desktop/tests/vela-core-projections.test.ts  humanToken: "test-token",$
```
