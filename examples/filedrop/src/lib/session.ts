import { resolveIceServers } from './ice'
import type {
  FileMeta,
  IcePathInfo,
  IcePathKind,
  LocalFile,
  Role,
  SpeedInfo,
  TransferProgress,
} from './types'
import { fmtSize, uid } from './utils'

type ServerMessage =
  | { type: 'welcome'; peerId: string }
  | {
      type: 'joined'
      roomId: string
      peerId: string
      role?: Role
      peers: Array<{ peerId: string; role?: Role }>
    }
  | { type: 'peer-joined'; peerId: string; role?: Role }
  | { type: 'peer-left'; peerId: string }
  | { type: 'signal'; from: string; sdp: unknown }
  | { type: 'error'; message: string }
  | { type: 'pong' }

type SignalPayload =
  | { type: 'offer' | 'answer'; sdp: string }
  | {
      type: 'candidate'
      candidate: RTCIceCandidateInit | null
    }

export type SessionHandlers = {
  onStatus: (text: string, kind?: 'info' | 'ok' | 'warn' | 'err') => void
  onChannelOpen: () => void
  onChannelClose: () => void
  onPeerList: (files: FileMeta[]) => void
  onProgress?: (progress: TransferProgress | null) => void
  onIcePath?: (info: IcePathInfo) => void
  onSpeed?: (info: SpeedInfo) => void
}

type IncomingSlot = {
  meta: FileMeta
  received: number
  parts: BlobPart[]
  writable: FileSystemWritableFileStream | null
}

/** 测速发送端：单方向最多发 SPEED_MAX_BYTES 或 SPEED_MAX_MS，先到为准 */
type SpeedSend = {
  id: string
  sent: number
  startedAt: number
  buffer: ArrayBuffer
}

/** 测速接收端：按收到的字节数与耗时算实际吞吐 */
type SpeedRecv = {
  peerId: string
  received: number
  startedAt: number
}

function labelForIce(kind: IcePathKind, hostOnly: boolean): string {
  switch (kind) {
    case 'host':
      return '直连 · host'
    case 'srflx':
      return 'STUN 打洞'
    case 'prflx':
      // host-only 下 prflx 是 mDNS 解析出的真实内网 IP，本质仍是局域网直连
      return hostOnly ? '直连 · prflx' : '打洞 · prflx'
    case 'relay':
      return 'TURN 中继'
    default:
      return '未知路径'
  }
}

/** 候选组合的可读说明，帮助判断「同网却走 STUN」的原因 */
function iceDetail(local: string, remote: string, hostOnly: boolean): string {
  const combo = `本端 ${local} ↔ 对端 ${remote}`
  if (local === 'host' && remote === 'host') return `局域网直连 · ${combo}`
  if (local === 'relay' || remote === 'relay') return `中继转发 · ${combo}`
  if (local === 'srflx' && remote === 'srflx') return `双向 STUN 映射 · ${combo}`
  if (hostOnly && (local === 'prflx' || remote === 'prflx')) {
    return `局域网直连（mDNS 解析出内网地址）· ${combo}`
  }
  if (local === 'host' || remote === 'host') return `单端 NAT 映射 · ${combo}`
  return `NAT 打洞 · ${combo}`
}

/** 单条 SCTP 消息大小；整文件按片 slice，不进内存 */
const CHUNK = 64 * 1024
/** 发送缓冲超过此值就等 drained，避免撑爆 DataChannel */
const MAX_BUFFERED = 2 * 1024 * 1024
const LOW_THRESHOLD = 512 * 1024
/** 超过此大小走 File System Access 直写磁盘 */
const LARGE_FILE = 256 * 1024 * 1024

/** 测速：单方向最多 8 MB / 1.5 秒，避免拖慢进入传文件 */
const SPEED_MAX_BYTES = 8 * 1024 * 1024
const SPEED_MAX_MS = 1500
const SPEED_CHUNK = 64 * 1024

const IDLE_SPEED: SpeedInfo = {
  state: 'idle',
  sendMbps: null,
  recvMbps: null,
  bytes: 0,
}

function progressOf(
  id: string,
  name: string,
  direction: TransferProgress['direction'],
  transferred: number,
  total: number,
): TransferProgress {
  const safeTotal = Math.max(0, total)
  const pct =
    safeTotal <= 0 ? 100 : Math.min(100, Math.floor((transferred / safeTotal) * 100))
  return { id, name, direction, transferred, total: safeTotal, pct }
}

type SavePick =
  | { ok: true; writable: FileSystemWritableFileStream }
  | { ok: false; reason: 'cancelled' | 'unsupported' }

async function pickWritable(name: string): Promise<SavePick> {
  const showSaveFilePicker = (
    window as Window & {
      showSaveFilePicker?: (opts: {
        suggestedName?: string
      }) => Promise<FileSystemFileHandle>
    }
  ).showSaveFilePicker
  if (typeof showSaveFilePicker !== 'function') {
    return { ok: false, reason: 'unsupported' }
  }
  try {
    const handle = await showSaveFilePicker({ suggestedName: name })
    return { ok: true, writable: await handle.createWritable() }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { ok: false, reason: 'cancelled' }
    }
    return { ok: false, reason: 'unsupported' }
  }
}

export class FiledropSession {
  private ws: WebSocket | null = null
  private pc: RTCPeerConnection | null = null
  private channel: RTCDataChannel | null = null
  private role: Role | null = null
  /** 默认 host-only；逃生舱启用 STUN/TURN 时为 false */
  private hostOnly = true
  private roomId = ''
  private offerSent = false
  private answerSent = false
  private remoteDescSet = false
  private pendingCandidates: RTCIceCandidateInit[] = []
  private mine = new Map<string, LocalFile>()
  private incoming = new Map<string, IncomingSlot>()
  /** 当前二进制块归属的接收文件（有序通道，单路流） */
  private activeRecvId: string | null = null
  private sending = false
  private progressGen = 0
  private lastProgressAt = 0
  /** 串行处理收到的消息，避免 write 交错 */
  private recvQueue: Promise<void> = Promise.resolve()
  private speedSend: SpeedSend | null = null
  private speedRecv: SpeedRecv | null = null
  private speed: SpeedInfo = { ...IDLE_SPEED }
  /** 测速代次，重置/重连后丢弃在途回调 */
  private speedGen = 0
  private speedTimer: ReturnType<typeof setTimeout> | null = null
  private speedSendDone = false
  private speedRecvDone = false
  /** 测速就绪握手：两端都 open 且互相确认后才开测，避免早开端的流打在晚开端身上丢失 */
  private speedHelloSent = false
  private speedPeerReady = false
  private handlers: SessionHandlers

  constructor(handlers: SessionHandlers) {
    this.handlers = handlers
  }

  /** 连接中的提示：host-only 说内网直连，逃生舱模式说打洞 */
  private connectingText() {
    return this.hostOnly ? '内网直连中…' : '打洞中…'
  }

  private failureText() {
    return this.hostOnly
      ? '直连失败，确认两端在同一局域网'
      : '打洞失败，换个网络或稍后重试'
  }

  getRoomId() {
    return this.roomId
  }

  getMine(): LocalFile[] {
    return [...this.mine.values()]
  }

  isChannelOpen() {
    return this.channel?.readyState === 'open'
  }

  async connect(wsUrl: string, roomId: string, role: Role) {
    this.close(false)
    this.role = role
    this.roomId = roomId
    this.offerSent = false
    this.answerSent = false
    this.remoteDescSet = false
    this.pendingCandidates = []
    const iceServers = resolveIceServers()
    this.hostOnly = iceServers.length === 0
    this.handlers.onStatus(role === 'answer' ? '生成中…' : '输入中…', 'warn')

    this.pc = new RTCPeerConnection({
      iceServers,
      // host-only 无需预收集（只有 host 候选，连接时即时生成）
      iceCandidatePoolSize: this.hostOnly ? 0 : 4,
    })

    this.pc.onicecandidate = (ev) => {
      this.wsSend({
        type: 'signal',
        sdp: {
          type: 'candidate',
          candidate: ev.candidate ? ev.candidate.toJSON() : null,
        } satisfies SignalPayload,
      })
    }

    this.pc.oniceconnectionstatechange = () => {
      const s = this.pc?.iceConnectionState
      if (s === 'checking') this.handlers.onStatus(this.connectingText(), 'warn')
      if (s === 'failed') {
        this.handlers.onStatus(this.failureText(), 'err')
      }
      if (s === 'disconnected') {
        this.handlers.onStatus('连接不稳…', 'warn')
      }
    }

    this.pc.onconnectionstatechange = () => {
      if (this.pc?.connectionState === 'failed') {
        this.handlers.onStatus(this.failureText(), 'err')
      }
    }

    if (role === 'offer') {
      this.bindChannel(this.pc.createDataChannel('filedrop', { ordered: true }))
    }
    this.pc.ondatachannel = (ev) => this.bindChannel(ev.channel)

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl)
      this.ws = ws
      ws.onopen = () => {
        this.wsSend({ type: 'join', roomId, role })
        this.handlers.onStatus(
          role === 'answer' ? '等对方输入…' : '连接中…',
          'warn',
        )
        resolve()
      }
      ws.onerror = () => {
        this.handlers.onStatus('连不上，稍后再试', 'err')
        reject(new Error('ws error'))
      }
      ws.onclose = () => {
        if (this.ws === ws) this.handlers.onStatus('断开了', 'warn')
      }
      ws.onmessage = (ev) => {
        void this.onWsMessage(ev.data)
      }
    })
  }

  addFiles(files: FileList | File[]) {
    const list = Array.from(files)
    for (const file of list) {
      const id = uid()
      this.mine.set(id, {
        id,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        blob: file,
      })
    }
    this.sendList()
    return this.getMine()
  }

  removeFile(id: string) {
    this.mine.delete(id)
    this.sendList()
    return this.getMine()
  }

  clearMine() {
    this.mine.clear()
    this.sendList()
    return this.getMine()
  }

  async detectIcePath(): Promise<IcePathInfo | null> {
    if (!this.pc) return null
    const stats = await this.pc.getStats()
    let pair: RTCStats | undefined

    // 优先取 nominated + succeeded 的候选对，避免误选到旧的 succeeded 记录
    stats.forEach((r) => {
      const p = r as RTCStats & { nominated?: boolean; state?: string }
      if (
        r.type === 'candidate-pair' &&
        p.nominated === true &&
        p.state === 'succeeded'
      ) {
        pair = r
      }
    })
    if (!pair) {
      stats.forEach((r) => {
        if (r.type === 'transport') {
          const id = (r as RTCStats & { selectedCandidatePairId?: string })
            .selectedCandidatePairId
          if (id) pair = stats.get(id)
        }
      })
    }
    if (!pair) {
      stats.forEach((r) => {
        const p = r as RTCStats & { selected?: boolean; state?: string }
        if (
          r.type === 'candidate-pair' &&
          (p.selected === true || p.state === 'succeeded')
        ) {
          if (!pair) pair = r
        }
      })
    }
    if (!pair) {
      return {
        kind: 'unknown',
        label: labelForIce('unknown', this.hostOnly),
        localType: '-',
        remoteType: '-',
        detail: '尚无可用候选对',
      }
    }

    const p = pair as RTCStats & {
      localCandidateId?: string
      remoteCandidateId?: string
    }
    const local = p.localCandidateId
      ? (stats.get(p.localCandidateId) as
          | (RTCStats & { candidateType?: string })
          | undefined)
      : undefined
    const remote = p.remoteCandidateId
      ? (stats.get(p.remoteCandidateId) as
          | (RTCStats & { candidateType?: string })
          | undefined)
      : undefined

    const localType = local?.candidateType ?? 'unknown'
    const remoteType = remote?.candidateType ?? 'unknown'
    const kind: IcePathKind =
      localType === 'relay' || remoteType === 'relay'
        ? 'relay'
        : localType === 'srflx' || remoteType === 'srflx'
          ? 'srflx'
          : localType === 'prflx' || remoteType === 'prflx'
            ? 'prflx'
            : localType === 'host' && remoteType === 'host'
              ? 'host'
              : (localType as IcePathKind) || 'unknown'

    const finalKind: IcePathKind = ['host', 'srflx', 'prflx', 'relay'].includes(
      kind,
    )
      ? kind
      : 'unknown'
    const detail = iceDetail(localType, remoteType, this.hostOnly)

    return {
      kind: finalKind,
      label: labelForIce(finalKind, this.hostOnly),
      localType,
      remoteType,
      detail,
    }
  }

  /** 测速期间不跑文件传输，避免两条流互相干扰 */
  private isSpeedActive() {
    return this.speed.state === 'testing'
  }

  private emitSpeed(gen = this.speedGen) {
    if (gen !== this.speedGen) return
    this.handlers.onSpeed?.({ ...this.speed })
  }

  private resetSpeed() {
    this.speedGen += 1
    if (this.speedTimer) {
      clearTimeout(this.speedTimer)
      this.speedTimer = null
    }
    this.speedSend = null
    this.speedRecv = null
    this.speedSendDone = false
    this.speedRecvDone = false
    this.speedHelloSent = false
    this.speedPeerReady = false
    this.speed = { ...IDLE_SPEED }
    this.emitSpeed()
  }

  /** 本端 open 后广播 hello；收到对端 hello/ack 后标记对端就绪 */
  private sendSpeedHello() {
    if (this.speedHelloSent) return
    this.speedHelloSent = true
    this.dcSendJson({ type: 'speed-hello' })
    this.maybeStartSpeed()
  }

  private onSpeedHello(ack: boolean) {
    this.speedPeerReady = true
    if (!ack) this.dcSendJson({ type: 'speed-hello', ack: true })
    this.maybeStartSpeed()
  }

  /** 两端都就绪且通道已开才开测，从源头避免流打在尚未监听的对端身上 */
  private maybeStartSpeed() {
    if (this.speed.state !== 'idle') return
    if (!this.speedHelloSent || !this.speedPeerReady) return
    if (!this.channel || this.channel.readyState !== 'open') return
    this.startSpeedTest()
  }

  /**
   * 联通后两端各自独立测一次：一边发样本、一边收对端样本。
   * 不再依赖「谁先发、谁反向」的链式触发，避免任一端卡住导致下行测不到。
   */
  private startSpeedTest() {
    if (this.speed.state !== 'idle') return
    if (!this.channel || this.channel.readyState !== 'open') return

    const gen = this.speedGen
    const id = uid()
    const buf = new Uint8Array(SPEED_CHUNK)
    for (let i = 0; i < buf.length; i += 1) buf[i] = i & 0xff

    this.speed = { state: 'testing', sendMbps: null, recvMbps: null, bytes: 0 }
    this.speedSendDone = false
    this.speedRecvDone = false
    this.emitSpeed(gen)

    this.speedSend = {
      id,
      sent: 0,
      startedAt: performance.now(),
      buffer: buf.buffer,
    }
    this.dcSendJson({ type: 'speed-start', id, bytes: SPEED_MAX_BYTES })
    void this.runSpeedSend(gen)

    // 兜底：对端不配合或链路异常时，别让 UI 永远停在「测速中」
    this.speedTimer = setTimeout(() => {
      if (gen !== this.speedGen) return
      this.speedSend = null
      this.speedRecv = null
      if (this.speed.sendMbps == null) this.speed.sendMbps = 0
      if (this.speed.recvMbps == null) this.speed.recvMbps = 0
      this.speed.state =
        (this.speed.sendMbps ?? 0) > 0 && (this.speed.recvMbps ?? 0) > 0
          ? 'done'
          : 'failed'
      this.speedTimer = null
      this.emitSpeed(gen)
    }, 5000)
  }

  private checkSpeedDone(gen: number) {
    if (gen !== this.speedGen) return
    if (!this.speedSendDone || !this.speedRecvDone) return
    if (this.speedTimer) {
      clearTimeout(this.speedTimer)
      this.speedTimer = null
    }
    const ok = (this.speed.sendMbps ?? 0) > 0 && (this.speed.recvMbps ?? 0) > 0
    this.speed.state = ok ? 'done' : 'failed'
    this.emitSpeed(gen)
  }

  private async runSpeedSend(gen: number) {
    const st = this.speedSend
    const ch = this.channel
    if (!st || !ch) return
    try {
      while (
        st.sent < SPEED_MAX_BYTES &&
        performance.now() - st.startedAt < SPEED_MAX_MS
      ) {
        if (ch.readyState !== 'open') break
        while (ch.bufferedAmount > MAX_BUFFERED) {
          await Promise.race([
            this.waitBufferedLow(),
            new Promise<void>((resolve) => setTimeout(resolve, 500)),
          ])
          if (ch.readyState !== 'open') break
        }
        if (ch.readyState !== 'open') break
        const remain = Math.min(SPEED_CHUNK, SPEED_MAX_BYTES - st.sent)
        ch.send(remain === SPEED_CHUNK ? st.buffer : st.buffer.slice(0, remain))
        st.sent += remain
      }
      if (gen !== this.speedGen) return
      this.speedSend = null
      const ms = Math.max(1, performance.now() - st.startedAt)
      this.speed.sendMbps = (st.sent * 8) / ms / 1000
      this.speed.bytes = st.sent
      this.speedSendDone = true
      this.checkSpeedDone(gen)
      this.dcSendJson({ type: 'speed-end', id: st.id, bytes: st.sent, ms })
    } catch {
      if (gen === this.speedGen) {
        this.speedSend = null
        this.speedSendDone = true
        this.checkSpeedDone(gen)
      }
    }
  }

  private beginSpeedRecv(id: string) {
    // 收到对端测速流说明它已就绪；若握手包先丢了，这里补标就绪再补启动
    this.speedPeerReady = true
    if (this.speed.state === 'idle') this.maybeStartSpeed()
    if (this.speed.state !== 'testing') return
    if (!this.speedRecv) {
      this.speedRecv = { peerId: id, received: 0, startedAt: performance.now() }
    }
  }

  private onSpeedChunk(buf: ArrayBuffer) {
    const st = this.speedRecv
    if (!st) return
    st.received += buf.byteLength
  }

  private finishSpeedRecv(id: string, fallbackBytes: number) {
    const gen = this.speedGen
    const st = this.speedRecv
    if (!st || st.peerId !== id) return
    this.speedRecv = null
    const bytes = st.received || fallbackBytes
    const ms = Math.max(1, performance.now() - st.startedAt)
    this.speed.recvMbps = (bytes * 8) / ms / 1000
    if (!this.speed.bytes) this.speed.bytes = bytes
    this.speedRecvDone = true
    this.checkSpeedDone(gen)
  }

  async requestDownload(meta: FileMeta) {
    if (!this.isChannelOpen()) {
      this.handlers.onStatus('还没连上', 'err')
      return
    }
    if (this.incoming.size > 0 || this.activeRecvId || this.sending) {
      this.handlers.onStatus('已有传输在进行', 'warn')
      return
    }
    if (this.isSpeedActive()) {
      this.handlers.onStatus('测速中，稍等一下', 'warn')
      return
    }

    let writable: FileSystemWritableFileStream | null = null
    if (meta.size >= LARGE_FILE) {
      const picked = await pickWritable(meta.name)
      if (!picked.ok) {
        this.handlers.onStatus(
          picked.reason === 'cancelled'
            ? '已取消'
            : '当前浏览器不能直接写大文件，请用 Chrome 或 Edge',
          picked.reason === 'cancelled' ? 'warn' : 'err',
        )
        return
      }
      writable = picked.writable
    }

    this.incoming.set(meta.id, {
      meta,
      received: 0,
      parts: [],
      writable,
    })
    this.handlers.onStatus(`准备下载 ${meta.name}…`, 'warn')
    this.emitProgress(progressOf(meta.id, meta.name, 'recv', 0, meta.size), true)
    this.dcSendJson({ type: 'get', id: meta.id })
  }

  close(resetRoom = true) {
    void this.abortIncoming()
    try {
      this.channel?.close()
    } catch {
      //
    }
    try {
      this.pc?.close()
    } catch {
      //
    }
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.wsSend({ type: 'leave' })
      }
      this.ws?.close()
    } catch {
      //
    }
    this.ws = null
    this.pc = null
    this.channel = null
    this.role = null
    this.remoteDescSet = false
    this.pendingCandidates = []
    this.sending = false
    this.activeRecvId = null
    this.recvQueue = Promise.resolve()
    this.progressGen += 1
    this.resetSpeed()
    this.handlers.onProgress?.(null)
    if (resetRoom) this.roomId = ''
    this.handlers.onPeerList([])
  }

  private wsSend(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg))
    }
  }

  private dcSendJson(msg: unknown) {
    if (this.channel?.readyState === 'open') {
      this.channel.send(JSON.stringify(msg))
    }
  }

  private sendList() {
    const files = this.getMine().map(({ id, name, size, mime }) => ({
      id,
      name,
      size,
      mime,
    }))
    this.dcSendJson({ type: 'list', files })
  }

  private bindChannel(channel: RTCDataChannel) {
    this.channel = channel
    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = LOW_THRESHOLD
    channel.onopen = () => {
      this.handlers.onStatus('可以传文件了', 'ok')
      this.handlers.onChannelOpen()
      this.sendList()
      this.sendSpeedHello()
      void this.detectIcePath().then((info) => {
        if (info) this.handlers.onIcePath?.(info)
      })
      setTimeout(() => {
        void this.detectIcePath().then((info) => {
          if (info) this.handlers.onIcePath?.(info)
        })
      }, 1200)
    }
    channel.onclose = () => {
      void this.abortIncoming()
      this.sending = false
      this.resetSpeed()
      this.handlers.onStatus('断开了', 'warn')
      this.handlers.onChannelClose()
      this.handlers.onPeerList([])
      this.handlers.onProgress?.(null)
    }
    channel.onerror = () => {
      this.handlers.onStatus('通道出错', 'err')
    }
    channel.onmessage = (ev) => {
      const data = ev.data
      this.recvQueue = this.recvQueue
        .then(() => this.onChannelMessage(data))
        .catch(() => {
          this.handlers.onStatus('接收失败', 'err')
        })
    }
  }

  private waitBufferedLow(): Promise<void> {
    const ch = this.channel
    if (!ch || ch.readyState !== 'open') return Promise.resolve()
    if (ch.bufferedAmount <= LOW_THRESHOLD) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        ch.removeEventListener('bufferedamountlow', done)
        ch.removeEventListener('close', done)
        resolve()
      }
      ch.addEventListener('bufferedamountlow', done)
      ch.addEventListener('close', done)
    })
  }

  private emitProgress(progress: TransferProgress, force = false) {
    const now = performance.now()
    if (!force && progress.pct < 100 && now - this.lastProgressAt < 200) return
    this.lastProgressAt = now
    this.progressGen += 1
    const gen = this.progressGen
    this.handlers.onProgress?.(progress)
    if (progress.pct >= 100) {
      setTimeout(() => {
        if (this.progressGen === gen) this.handlers.onProgress?.(null)
      }, 1600)
    }
  }

  private async flushCandidates() {
    if (!this.pc) return
    const list = this.pendingCandidates.splice(0)
    for (const c of list) {
      try {
        await this.pc.addIceCandidate(c)
      } catch {
        // ignore bad/stale
      }
    }
  }

  private async addRemoteCandidate(init: RTCIceCandidateInit | null) {
    if (!init) return
    if (!this.pc || !this.remoteDescSet) {
      this.pendingCandidates.push(init)
      return
    }
    try {
      await this.pc.addIceCandidate(init)
    } catch {
      //
    }
  }

  private async sendOffer() {
    if (this.offerSent || this.role !== 'offer' || !this.pc) return
    this.offerSent = true
    try {
      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)
      this.wsSend({
        type: 'signal',
        sdp: {
          type: this.pc.localDescription!.type,
          sdp: this.pc.localDescription!.sdp,
        },
      })
      this.handlers.onStatus(this.connectingText(), 'warn')
    } catch {
      this.offerSent = false
      this.handlers.onStatus('连不上，稍后再试', 'err')
    }
  }

  private async handleSignal(raw: unknown) {
    if (!this.pc || !this.role) return
    const parsed =
      typeof raw === 'string' ? (JSON.parse(raw) as SignalPayload) : (raw as SignalPayload)

    if (parsed.type === 'candidate') {
      await this.addRemoteCandidate(parsed.candidate)
      return
    }

    const init: RTCSessionDescriptionInit = {
      type: parsed.type,
      sdp: parsed.sdp,
    }

    if (this.role === 'answer' && init.type === 'offer') {
      if (this.answerSent) return
      this.answerSent = true
      await this.pc.setRemoteDescription(init)
      this.remoteDescSet = true
      await this.flushCandidates()
      const answer = await this.pc.createAnswer()
      await this.pc.setLocalDescription(answer)
      this.wsSend({
        type: 'signal',
        sdp: {
          type: this.pc.localDescription!.type,
          sdp: this.pc.localDescription!.sdp,
        },
      })
      this.handlers.onStatus(this.connectingText(), 'warn')
    } else if (this.role === 'offer' && init.type === 'answer') {
      await this.pc.setRemoteDescription(init)
      this.remoteDescSet = true
      await this.flushCandidates()
      this.handlers.onStatus(this.connectingText(), 'warn')
    }
  }

  private async onWsMessage(raw: unknown) {
    let msg: ServerMessage
    try {
      msg = JSON.parse(String(raw)) as ServerMessage
    } catch {
      return
    }
    if (msg.type === 'joined') {
      if (this.role === 'offer' && msg.peers.length >= 1) await this.sendOffer()
      return
    }
    if (msg.type === 'peer-joined') {
      if (this.role === 'offer') await this.sendOffer()
      else this.handlers.onStatus('对方来了，连接中…', 'warn')
      return
    }
    if (msg.type === 'signal') {
      try {
        await this.handleSignal(msg.sdp)
      } catch {
        this.handlers.onStatus('连不上，稍后再试', 'err')
      }
      return
    }
    if (msg.type === 'error') {
      this.handlers.onStatus('连不上，稍后再试', 'err')
      return
    }
    if (msg.type === 'peer-left') {
      this.handlers.onStatus('对方走了', 'warn')
      this.handlers.onPeerList([])
      this.progressGen += 1
      this.handlers.onProgress?.(null)
    }
  }

  private async onChannelMessage(data: unknown) {
    if (data instanceof ArrayBuffer) {
      if (this.speedRecv) this.onSpeedChunk(data)
      else await this.onBinaryChunk(data)
      return
    }
    if (ArrayBuffer.isView(data)) {
      const view = data as ArrayBufferView
      const copy = new Uint8Array(view.byteLength)
      copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
      if (this.speedRecv) this.onSpeedChunk(copy.buffer)
      else await this.onBinaryChunk(copy.buffer)
      return
    }

    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(String(data)) as Record<string, unknown>
    } catch {
      return
    }

    if (msg.type === 'speed-hello') {
      this.onSpeedHello(msg.ack === true)
      return
    }
    if (msg.type === 'speed-start' && typeof msg.id === 'string') {
      this.beginSpeedRecv(msg.id)
      return
    }
    if (msg.type === 'speed-end' && typeof msg.id === 'string') {
      this.finishSpeedRecv(msg.id, Number(msg.bytes) || 0)
      return
    }
    if (msg.type === 'list' && Array.isArray(msg.files)) {
      this.handlers.onPeerList(msg.files as FileMeta[])
      return
    }
    if (msg.type === 'get' && typeof msg.id === 'string') {
      void this.fulfillGet(msg.id)
      return
    }
    if (msg.type === 'file-start') {
      await this.beginIncoming(msg)
      return
    }
    if (msg.type === 'file-end' && typeof msg.id === 'string') {
      await this.finishIncoming(msg.id)
      return
    }
    if (msg.type === 'error') {
      const id = typeof msg.id === 'string' ? msg.id : this.activeRecvId
      if (id) await this.dropIncoming(id)
      this.progressGen += 1
      this.handlers.onProgress?.(null)
      this.handlers.onStatus(String(msg.message || '传输失败'), 'err')
    }
  }

  private async beginIncoming(msg: Record<string, unknown>) {
    const id = String(msg.id)
    const name = String(msg.name || 'download')
    const size = Number(msg.size) || 0
    const mime = String(msg.mime || 'application/octet-stream')
    const meta: FileMeta = { id, name, size, mime }

    let slot = this.incoming.get(id)
    if (!slot) {
      slot = { meta, received: 0, parts: [], writable: null }
      this.incoming.set(id, slot)
    } else {
      slot.meta = meta
    }

    this.activeRecvId = id
    this.handlers.onStatus(`下载中 ${name}`, 'warn')
    this.emitProgress(progressOf(id, name, 'recv', slot.received, size), true)
  }

  private async onBinaryChunk(buf: ArrayBuffer) {
    const id = this.activeRecvId
    if (!id) return
    const slot = this.incoming.get(id)
    if (!slot) return

    if (slot.writable) {
      await slot.writable.write(buf)
    } else {
      slot.parts.push(buf)
    }
    slot.received += buf.byteLength
    this.emitProgress(
      progressOf(id, slot.meta.name, 'recv', slot.received, slot.meta.size),
    )
  }

  private async finishIncoming(id: string) {
    const slot = this.incoming.get(id)
    if (!slot) return
    if (this.activeRecvId === id) this.activeRecvId = null

    try {
      if (slot.writable) {
        await slot.writable.close()
        slot.writable = null
      } else {
        const blob = new Blob(slot.parts, { type: slot.meta.mime })
        slot.parts = []
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = slot.meta.name
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
      this.emitProgress(
        progressOf(id, slot.meta.name, 'recv', slot.meta.size, slot.meta.size),
        true,
      )
      this.handlers.onStatus(
        `下载完成 · ${slot.meta.name}（${fmtSize(slot.meta.size)}）`,
        'ok',
      )
    } catch {
      this.handlers.onStatus('保存失败', 'err')
    } finally {
      this.incoming.delete(id)
    }
  }

  private async dropIncoming(id: string) {
    const slot = this.incoming.get(id)
    if (!slot) return
    if (slot.writable) {
      try {
        await slot.writable.abort()
      } catch {
        //
      }
    }
    this.incoming.delete(id)
    if (this.activeRecvId === id) this.activeRecvId = null
  }

  private async abortIncoming() {
    for (const id of [...this.incoming.keys()]) {
      await this.dropIncoming(id)
    }
  }

  private async fulfillGet(id: string) {
    const f = this.mine.get(id)
    if (!f) {
      this.dcSendJson({ type: 'error', message: 'file not found', id })
      return
    }
    if (this.sending || this.isSpeedActive()) {
      this.dcSendJson({ type: 'error', message: 'busy', id })
      return
    }
    if (!this.channel || this.channel.readyState !== 'open') return

    this.sending = true
    const ch = this.channel
    const total = f.size
    let offset = 0

    try {
      this.dcSendJson({
        type: 'file-start',
        id: f.id,
        name: f.name,
        size: f.size,
        mime: f.mime,
      })
      this.handlers.onStatus(`发送中 ${f.name}`, 'warn')
      this.emitProgress(progressOf(f.id, f.name, 'send', 0, total), true)

      while (offset < total) {
        if (ch.readyState !== 'open') throw new Error('channel closed')
        while (ch.bufferedAmount > MAX_BUFFERED) {
          await this.waitBufferedLow()
          if (ch.readyState !== 'open') throw new Error('channel closed')
        }

        const end = Math.min(offset + CHUNK, total)
        const buf = await f.blob.slice(offset, end).arrayBuffer()
        ch.send(buf)
        offset = end
        this.emitProgress(progressOf(f.id, f.name, 'send', offset, total))
      }

      this.dcSendJson({ type: 'file-end', id: f.id })
      this.emitProgress(progressOf(f.id, f.name, 'send', total, total), true)
      this.handlers.onStatus(`发送完成 · ${f.name}（${fmtSize(f.size)}）`, 'ok')
    } catch {
      this.dcSendJson({ type: 'error', message: 'send failed', id: f.id })
      this.progressGen += 1
      this.handlers.onProgress?.(null)
      this.handlers.onStatus('发送失败', 'err')
    } finally {
      this.sending = false
    }
  }
}
