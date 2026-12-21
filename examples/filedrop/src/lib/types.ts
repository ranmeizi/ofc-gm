export type Role = 'answer' | 'offer'

export type FileMeta = {
  id: string
  name: string
  size: number
  mime: string
}

export type LocalFile = FileMeta & {
  blob: Blob
}

export type StatusKind = 'idle' | 'info' | 'ok' | 'warn' | 'err'

export type AppStatus = {
  text: string
  kind: StatusKind
}

/** 单文件传输进度（发送或接收） */
export type TransferProgress = {
  id: string
  name: string
  direction: 'send' | 'recv'
  transferred: number
  total: number
  /** 0–100 */
  pct: number
}

/** 实际选用的 ICE 路径（本端候选类型） */
export type IcePathKind = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown'

export type IcePathInfo = {
  kind: IcePathKind
  /** 给人看的短标签 */
  label: string
  localType: string
  remoteType: string
  /** 候选组合说明，例如「本端 host ↔ 对端 srflx」 */
  detail: string
  /** 本端实际使用的候选地址（host 即网卡 IP；mDNS 时是 xxx.local） */
  localAddress: string
  /** 本端端口 */
  localPort: number | null
  /** 对端实际使用的候选地址 */
  remoteAddress: string
  /** 对端端口 */
  remotePort: number | null
  /** 传输协议：udp / tcp */
  protocol: string
  /** 地址是否被浏览器 mDNS 隐藏 */
  mdns: boolean
}

/** 联通后通过 DataChannel 实测的 P2P 速率 */
export type SpeedInfo = {
  state: 'idle' | 'testing' | 'done' | 'failed'
  /** 本端发送方向 Mbps（对端接收统计） */
  sendMbps: number | null
  /** 本端接收方向 Mbps（本端接收统计） */
  recvMbps: number | null
  /** 最后一次测速实际传输的字节数 */
  bytes: number
}
