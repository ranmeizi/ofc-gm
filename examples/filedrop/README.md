# Filedrop

```bash
pnpm --filter @ofc-gm/example-filedrop dev      # 开发
pnpm --filter @ofc-gm/example-filedrop build    # 产出 dist/
pnpm --filter @ofc-gm/example-filedrop preview  # 本地预览 dist
```

**上线只部署 `examples/filedrop/dist/`**，不要挂源码里的 `index.html`（里面是 `/src/main.tsx`，静态服务器会回 HTML → MIME 报错）。

联通后两端会**各自独立**在 DataChannel 上测一次上下行（单方向最多 8 MB / 1.5 秒，5 秒超时兜底），结果以 Chip 显示在「传文件」页标题旁：`↑ 上行 / ↓ 下行 Mbps`，悬停可看样本量。不依赖「谁先发、谁反向」的链式触发，任一端晚 open 也能测到下行。测速期间文件传输会短暂排队。

ICE 路径 Chip 的tooltip 会显示候选组合（如「单端 NAT 映射 · 本端 host ↔ 对端 srflx」）。同一 WiFi 仍可能显示 STUN：常见于 AP 客户端隔离、mDNS host 候选不被对端解析、一端有 VPN/多网卡，或设备实际走了不同网络。

联通后还会单独显示一个 Chip，展示**本端实际使用的网卡 IP:端口**（等宽字体）；悬停可见对端地址、协议、候选类型。注意 Chrome 默认会对 host 候选做 mDNS 混淆，此时地址显示为 `xxx.local` 而非真实 IP，这是浏览器隐私行为，tooltip 会标注。
