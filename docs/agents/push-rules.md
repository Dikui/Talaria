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
packages/gateway/src/http-server.ts  token: (randomBytes\(24\)\.toString\("hex"\)|parsed\.token\.trim\(\)|nextToken),$
packages/gateway/src/http-server.ts  (externalAgentToken: this\.tokens\.EXTERNAL_AGENT,|const nextToken = randomBytes\(24\)\.toString\("hex"\);)$
apps/desktop/tests/external-ai-connect.test.tsx  externalAgentToken: ("(initial-token-abcdef1234567890|rotated-token-9999888877776666)"|longToken),$
apps/desktop/tests/vela-workspace-chrome.test.tsx  externalAgentToken: "tok-ext-1234567890abcdef",$
apps/desktop/tests/wakeup-collab.test.tsx  (humanToken: "human-token"|externalAgentToken: "token-1234567890abcdef"),$
packages/gateway/tests/wakeup-hub.test.ts  const webhookUrl = `http://127\.0\.0\.1:\$\{whAddr\.port\}/talaria-hook\?secret=topsecret`;$
apps/desktop/tests/tray-and-notifications.test.tsx  humanToken: "tok-(human|recovered)",$
apps/desktop/tests/part4-e2e.test.tsx  (const firstToken = daemon1\.descriptor\.tokens\.EXTERNAL_AGENT;|humanToken: daemon\.descriptor\.tokens\.HUMAN,)$
apps/desktop/tests/timeframe-switch-abort.test.tsx  humanToken: "test-token",$
packages/data-foundation/tests/proxy-support.test.ts  (expect\(normalizeHttpProxyUrl\("https://user:pass@proxy\.example\.com:8443/"\)\)\.toBe\(|"https://user:pass@proxy\.example\.com:8443",|expect\(normalizeProxyUrl\("socks5h://user:pw@127\.0\.0\.1:1080"\)\)\.toBe\(|"socks5://user:pw@127\.0\.0\.1:1080",|const agent = new ConnectProxyAgent\(`http://alice:secret@127\.0\.0\.1:\$\{addr\.port\}`\);|const agent = new ConnectSocks5ProxyAgent\(`socks5://bob:pw123@127\.0\.0\.1:\$\{socks\.port\}`\);)$
packages/vela/tests/candle-series-gaps.test.ts  return Promise\.resolve\(\{ language: 'gaps', inputs: \[\], meta: \{ title: 'Gaps', overlay: true \}, reactsToViewport: false, token: instanceId \}\);$
packages/vela/tests/orchestrator.test.ts  const token = (req\.prepared|prepared)\.token as \{ instanceId: string(; overlay: boolean(; runtimeBroken\?: 'sync' \| 'async' \| null)?)? \};$
packages/vela/tests/pane-management.test.ts  const token = req\.prepared\.token as \{ instanceId: string; overlay: boolean \};$
apps/desktop/tests/system-health-e2e.test.tsx  humanToken: daemon[12]\.descriptor\.tokens\.HUMAN,$
apps/desktop/tests/system-health-ui.test.tsx  humanToken: "(tok-human|human-tok)",$
apps/desktop/tests/unified-indicators-e2e.test.tsx  humanToken: daemon\.descriptor\.tokens\.HUMAN,$
packages/core/src/execution/binance-futures-adapter.ts  (this\.api(Key|Secret) = options\.api(Key|Secret);|"X-MBX-APIKEY": this\.apiKey,)$
packages/core/src/execution/okx-v5-adapter.ts  (this\.api(Key|Secret) = options\.api(Key|Secret);|"OK-ACCESS-KEY": this\.apiKey,)$
packages/core/tests/live-adapters-and-reconciliation.test.ts  (apiKey: "ABCDEF1234567890WXYZ"|apiSecret: "super-secret-hmac-key"),$
apps/desktop/src/electron/credential-vault.ts  (const api(Key|Secret) = input\.api(Key|Secret)\.trim\(\);|api(Key|Secret): decoded\.api(Key|Secret),)$
apps/desktop/tests/phase2-execution-workbench.test.tsx  (apiKey: "(secret-key|okx-api-1)"|apiSecret: "(secret-val|okx-sec-1)"),$
apps/desktop/src/renderer/components/AgentReplayLabView.tsx  \.\.\.\(llmApiKey\.trim\(\) \? \{ apiKey: llmApiKey\.trim\(\) \} : \{\}\),$
packages/gateway/tests/agent-replay-gateway.test.ts  (humanToken: started\.tokens\.HUMAN|agentToken: started\.tokens\.EXTERNAL_AGENT|apiKey: "sk-gw-secret-token"),$
packages/research/src/backtest/agent-replay-engine.ts  const \{ apiKey: _strippedKey, \.\.\.safeEndpoint \} = request\.llmEndpoint;$
packages/research/tests/agent-replay-engine.test.ts  (apiKey: "sk-(super-secret-do-not-leak|persist-secret)",|expect\(JSON\.stringify\(created\)\)\.not\.toContain\("sk-super-secret-do-not-leak"\);)$
packages/types/src/research.ts  apiKey: z\.string\(\)\.optional\(\),$
apps/desktop/tests/subaccount-switch-race.test.tsx  humanToken: "test-token",$
apps/desktop/tests/system-mode-bands.test.ts  humanToken: "test-token",$
apps/desktop/tests/agent-trajectory-trade.test.tsx  humanToken: "test-token",$
packages/core/src/deterministic-core.ts  const token = (list\.shift\(\)!|this\.takeOrCreateQueuedTickToken\(tick\));$
apps/desktop/tests/trim-rows-layout.test.tsx  externalAgentToken: "tok-ext-1234567890",$
apps/desktop/src/renderer/components/TaskBannerStack.tsx  (data-testid="task-banner-return-top-btn"|className=\{`task-banner-switcher-item\$\{isCurrent \? " is-current" : ""\}`\}|<span className="task-banner-switcher-(summary|current)">)
apps/desktop/src/renderer/styles.css  ^\.task-banner-switcher-(item|summary|current)
apps/desktop/tests/banners-unified.test.tsx  task-banner-(switch-(snapshot|wakeup)|return-top-btn)
apps/desktop/tests/vela-workbench-host.test.tsx  task-banner-switch-wakeup
apps/daemon/src/daemon.ts  authToken: marketHubConfig\.token,$
apps/daemon/src/market-data-hub.ts  (const envToken = env\.TALARIA_HUB_TOKEN\?\.trim\(\);|token: envToken,|const token = obj\.token\.trim\(\);)$
apps/daemon/tests/cloud-market-data-hub-e2e.test.ts  (const TOKEN = "e2e-cloud-hub-secret-2026";|authToken: (options\.authToken|"(invalid-token|bad-e2e-token)"),)$
apps/daemon/tests/market-data-hub.test.ts  (const TOKEN = "daemon-hub-token-777";|JSON\.stringify\(\{ url: "https://file-hub\.example\.com", token: "file-token", pingIntervalMs: 8000 \}\),|token: "(file|env)-token",|TALARIA_HUB_TOKEN: "env-token",)$
apps/market-hub/src/config.ts  (authToken: (z\.string\(\)\.min\(1\)|merged\.authToken\.trim\(\)),|\.\.\.\(tokenEnv \? \{ authToken: tokenEnv \} : \{\}\),)$
apps/market-hub/src/server.ts  (authToken: config\.authToken,|const token = extractBearerToken\(req\);)$
apps/market-hub/tests/feeds-entry-and-protocol.test.ts  authToken: "secret-no-duckdb",$
apps/market-hub/tests/market-hub.test.ts  const TOKEN = "test-hub-bearer-token-9f8e7d";$
packages/data-foundation/tests/remote-hub-market-feed.test.ts  (const TOKEN = "remote-hub-test-token-4242";|expect\(\(\) => normalizeHubEndpoints\("https://user:pass@hub\.example\.com"\)\)\.toThrow\(/credentials/i\);|authToken: "wrong-token",)$
```
