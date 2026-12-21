/**
 * ICE：默认强制 host-only（内网直连）
 *
 * 不提供任何 STUN / TURN 时，浏览器只会收集 host 候选。两端在同一局域网内
 * 靠 mDNS（.local）解析互相找到对方，速度就是局域网速度。代价是跨网无法连接
 * ——这是刻意取舍，终端用户零配置。
 *
 * 开发者跨网联调的逃生舱（控制台执行，不影响普通用户）：
 *   localStorage.setItem('ofc-filedrop-ice', 'full')        // 用内置 STUN + TURN
 *   localStorage.setItem('ofc-filedrop-ice', JSON.stringify([...]))  // 自定义列表
 *   localStorage.removeItem('ofc-filedrop-ice')              // 回到 host-only
 *
 * 逃生舱 'full' 用到的 TURN 账号走环境变量（仅 build / dev 注入）：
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

/** 完整的 STUN + TURN 列表，仅开发者逃生舱 'full' 时启用 */
const FULL_ICE_SERVERS: RTCIceServer[] = buildFullIceServers()

const STORAGE_ICE = 'ofc-filedrop-ice'

/**
 * 默认返回空数组 → 浏览器只收集 host 候选（内网直连）。
 * 只有显式设置 localStorage 逃生舱时才返回 STUN/TURN 列表。
 */
export function resolveIceServers(): RTCIceServer[] {
  try {
    const raw = localStorage.getItem(STORAGE_ICE)
    if (!raw) return []
    if (raw === 'full') return FULL_ICE_SERVERS
    const parsed = JSON.parse(raw) as RTCIceServer[]
    if (Array.isArray(parsed) && parsed.length) return parsed
  } catch {
    // 非法配置回落到 host-only
  }
  return []
}
