# Filedrop

```bash
pnpm --filter @ofc-gm/example-filedrop dev      # 开发
pnpm --filter @ofc-gm/example-filedrop build    # 产出 dist/
pnpm --filter @ofc-gm/example-filedrop preview  # 本地预览 dist
```

**上线只部署 `examples/filedrop/dist/`**，不要挂源码里的 `index.html`（里面是 `/src/main.tsx`，静态服务器会回 HTML → MIME 报错）。

联通后两端会**各自独立**在 DataChannel 上测一次上下行（单方向最多 8 MB / 1.5 秒，5 秒超时兜底），结果以 Chip 显示在「传文件」页标题旁：`↑ 上行 / ↓ 下行 Mbps`，悬停可看样本量。不依赖「谁先发、谁反向」的链式触发，任一端晚 open 也能测到下行。测速期间文件传输会短暂排队。

测速前先做 `speed-hello` 握手：两端都 open 且互相确认后才开测，避免早开的一端在晚开的一端开始监听前把测速流发完、导致该端只测到一半（一端 done、一端 failed）。

### 网络：默认强制内网直连（host-only）

`iceServers` 默认为空，**不配置任何 STUN/TURN**，浏览器只收集 host 候选。两端在同一局域网内直接连通，速度就是局域网速度；**跨网将无法连接**——这是刻意取舍，终端用户零配置。

- WebRTC 的 ICE 本来就优先 host（`host > srflx > relay`），但配了 STUN 后仍会生成 srflx 候选，在 mDNS 组播不通时退回 STUN。去掉 STUN/TURN 从源头保证只走内网。
- 路径 Chip 显示 `直连 · host` 或 `直连 · prflx` 都是内网直连。host-only 下 prflx 是 mDNS 解析出的真实内网 IP（不是 STUN 打洞，文案已按模式区分）；连不上时提示「确认两端在同一局域网」。
- 界面**不展示网卡 IP**：浏览器默认对 host 候选做 mDNS 混淆（真实 IP 替换成 `xxx.local`），前端无法关闭，展示只会误导，故只保留直连状态与实测速率。

**开发者逃生舱**（跨网联调用，终端用户无需关心）：在控制台执行
```js
localStorage.setItem('ofc-filedrop-ice', 'full')          // 恢复内置 STUN + TURN
localStorage.setItem('ofc-filedrop-ice', JSON.stringify([{ urls: 'stun:stun.l.google.com:19302' }]))  // 自定义
localStorage.removeItem('ofc-filedrop-ice')               // 回到 host-only
```
（`src/lib/ice.ts` 的 `resolveIceServers()` 是唯一入口。）
