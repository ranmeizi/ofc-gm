# Filedrop

```bash
pnpm --filter @ofc-gm/example-filedrop dev      # 开发
pnpm --filter @ofc-gm/example-filedrop build    # 产出 dist/
pnpm --filter @ofc-gm/example-filedrop preview  # 本地预览 dist
```

**上线只部署 `examples/filedrop/dist/`**，不要挂源码里的 `index.html`（里面是 `/src/main.tsx`，静态服务器会回 HTML → MIME 报错）。

联通后两端会**各自独立**在 DataChannel 上测一次上下行（单方向最多 8 MB / 1.5 秒，5 秒超时兜底），结果以 Chip 显示在「传文件」页标题旁：`↑ 上行 / ↓ 下行 Mbps`，悬停可看样本量。不依赖「谁先发、谁反向」的链式触发，任一端晚 open 也能测到下行。测速期间文件传输会短暂排队。

测速前先做 `speed-hello` 握手：两端都 open 且互相确认后才开测，避免早开的一端在晚开的一端开始监听前把测速流发完、导致该端只测到一半（一端 done、一端 failed）。

### 网络：内网优先 + STUN/TURN 兜底

默认配置内置 STUN（填了 TURN 账号则含 TURN）。**ICE 原生就优先 host 候选**（`host > srflx > relay`）：两端同网段、host 能连通时一定走内网直连，速度就是局域网速度；只有 host 候选连不上（手机热点 AP 隔离、mDNS 组播被 VPN 拦、两端不同网段等）才退回 STUN/TURN。这样既不牺牲内网优先，又不会在 mDNS 失效时彻底连不上。

> 曾经试过强制 host-only（不配 STUN/TURN），但手机热点 + VPN 下 mDNS 组播不稳，会出现「偶尔能连、之后全连不上」——因为没了兜底。所以恢复为默认带兜底。

- 路径 Chip：`直连 · host` / `直连 · prflx` 是 P2P 直连（prflx 不经过中继，本质是两端直连）；`STUN 打洞`、`TURN 中继` 是兜底路径。悬停看候选组合。
- 界面**不展示网卡 IP**：浏览器默认对 host 候选做 mDNS 混淆（真实 IP 替换成 `xxx.local`），前端无法关闭，展示只会误导，故只保留直连状态与实测速率。
- 想要更稳的跨网连接，建议填 `VITE_TURN_USERNAME/PASSWORD`（见 `.env.example`），否则对称 NAT 等场景没有中继兜底。

**开发者逃生舱**（终端用户无需关心）：在控制台执行
```js
localStorage.setItem('ofc-filedrop-ice', 'host')          // 强制 host-only（调试内网直连）
localStorage.setItem('ofc-filedrop-ice', JSON.stringify([{ urls: 'stun:stun.l.google.com:19302' }]))  // 自定义
localStorage.removeItem('ofc-filedrop-ice')               // 回到默认 STUN + TURN
```
（`src/lib/ice.ts` 的 `resolveIceServers()` 是唯一入口。）
