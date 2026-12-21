/**
 * ICE：默认 STUN + TURN 兜底，内网优先
 *
 * WebRTC 的 ICE 天生就优先 host 候选（host > srflx > relay）：同网段只要 host
 * 能连通，一定先走内网直连，不会「放着内网不走」。STUN/TURN 只是 host 不通时
 * 的兜底——手机热点 AP 隔离、mDNS 组播被 VPN 拦、两端不同网段等场景，没有兜底
 * 就会彻底连不上。所以默认配齐 STUN + TURN，兼顾「同网走内网」与「总能连上」。
 *
 * 开发者逃生舱（控制台执行，不影响普通用户）：
 *   localStorage.setItem('ofc-filedrop-ice', 'host')            // 强制 host-only（调试用）
 *   localStorage.setItem('ofc-filedrop-ice', JSON.stringify([...]))  // 自定义列表
 *   localStorage.removeItem('ofc-filedrop-ice')                  // 回到默认 STUN + TURN
 *
 * TURN 账号走环境变量（仅 build / dev 注入）：
 *   VITE_TURN_USERNAME / VITE_TURN_PASSWORD / VITE_TURN_HOST（可选）
 */

const TURN_USER = import.meta.env.VITE_TURN_USERNAME as string | undefined
const TURN_PASS = import.meta.env.VITE_TURN_PASSWORD as string | undefined
const TURN_HOST =
  (import.meta.env.VITE_TURN_HOST as string | undefined) ||
  'asia.relay.metered.ca'

function buildFullIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.qq.com' },
    { urls: 'stun:stun.relay.metered.ca:80' },
  ]

  if (TURN_USER && TURN_PASS) {
    const auth = { username: TURN_USER, credential: TURN_PASS }
    servers.push(
      { urls: `turn:${TURN_HOST}:80`, ...auth },
      { urls: `turn:${TURN_HOST}:80?transport=tcp`, ...auth },
      { urls: `turn:${TURN_HOST}:443`, ...auth },
      { urls: `turns:${TURN_HOST}:443?transport=tcp`, ...auth },
    )
  }

  return servers
}

/** 默认启用的 STUN + TURN 列表 */
const FULL_ICE_SERVERS: RTCIceServer[] = buildFullIceServers()

const STORAGE_ICE = 'ofc-filedrop-ice'

/**
 * 默认返回 STUN + TURN（ICE 仍会优先 host 走内网）。
 * 只有显式设置逃生舱 'host' 时才返回空数组，强制只收集 host 候选。
 */
export function resolveIceServers(): RTCIceServer[] {
  try {
    const raw = localStorage.getItem(STORAGE_ICE)
    if (!raw) return FULL_ICE_SERVERS
    if (raw === 'host') return []
    if (raw === 'full') return FULL_ICE_SERVERS
    const parsed = JSON.parse(raw) as RTCIceServer[]
    if (Array.isArray(parsed) && parsed.length) return parsed
  } catch {
    // 非法配置回落到默认 STUN + TURN
  }
  return FULL_ICE_SERVERS
}
