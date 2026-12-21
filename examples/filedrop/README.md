# Filedrop

```bash
pnpm --filter @ofc-gm/example-filedrop dev      # 开发
pnpm --filter @ofc-gm/example-filedrop build    # 产出 dist/
pnpm --filter @ofc-gm/example-filedrop preview  # 本地预览 dist
```

**上线只部署 `examples/filedrop/dist/`**，不要挂源码里的 `index.html`（里面是 `/src/main.tsx`，静态服务器会回 HTML → MIME 报错）。

联通后会自动在 DataChannel 上做一次双向测速（单方向最多 8 MB / 1.5 秒），结果以 Chip 显示在「传文件」页标题旁：`↑ 上行 / ↓ 下行 Mbps`，悬停可看样本量。测速期间文件传输会短暂排队。
