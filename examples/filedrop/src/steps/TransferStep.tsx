import { Box, Button, Chip, Stack, Typography } from '@mui/material'
import SpeedIcon from '@mui/icons-material/Speed'
import NetworkIcon from '@mui/icons-material/Public'
import { MinePanel } from '../components/MinePanel'
import { PeerPanel } from '../components/PeerPanel'
import { TransferProgress } from '../components/TransferProgress'
import type {
  FileMeta,
  IcePathInfo,
  LocalFile,
  SpeedInfo,
  TransferProgress as TransferProgressInfo,
} from '../lib/types'
import { fmtMbps, fmtSize } from '../lib/utils'

type Props = {
  mine: LocalFile[]
  peer: FileMeta[]
  icePath: IcePathInfo | null
  speed: SpeedInfo | null
  progress: TransferProgressInfo | null
  onAdd: (files: FileList) => void
  onRemove: (id: string) => void
  onDownload: (file: FileMeta) => void
  onLeave: () => void
}

function iceColor(kind: IcePathInfo['kind']) {
  if (kind === 'relay') return 'warning' as const
  if (kind === 'host') return 'success' as const
  if (kind === 'srflx' || kind === 'prflx') return 'info' as const
  return 'default' as const
}

export function TransferStep({
  mine,
  peer,
  icePath,
  speed,
  progress,
  onAdd,
  onRemove,
  onDownload,
  onLeave,
}: Props) {
  const busy = Boolean(progress && progress.pct < 100)
  return (
    <Box>
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        mb={2.5}
        gap={2}
        flexWrap="wrap"
      >
        <Stack direction="row" alignItems="center" spacing={1.5} flexWrap="wrap" useFlexGap>
          <Typography variant="h4" fontWeight={800}>
            传文件！
          </Typography>
          {icePath ? (
            <Chip
              size="small"
              color={iceColor(icePath.kind)}
              label={icePath.label}
              title={icePath.detail}
            />
          ) : (
            <Chip size="small" variant="outlined" label="检测路径中…" />
          )}
          {icePath && icePath.localAddress !== '-' ? (
            <Chip
              size="small"
              variant="outlined"
              icon={<NetworkIcon />}
              label={`${icePath.localAddress}${icePath.localPort ? `:${icePath.localPort}` : ''}`}
              title={icePath.mdns
                ? `本端网卡地址被浏览器 mDNS 隐藏（${icePath.localAddress}）。真实 IP 看不到，属正常隐私行为。`
                : `本端实际使用的网卡地址 · ${icePath.protocol.toUpperCase()}\n${icePath.detail}`}
              sx={{ fontFamily: '"IBM Plex Mono", monospace' }}
            />
          ) : null}
          {speed && speed.state !== 'idle' ? (
            <Chip
              size="small"
              variant="outlined"
              color={
                speed.state === 'done'
                  ? 'success'
                  : speed.state === 'failed'
                    ? 'error'
                    : 'warning'
              }
              icon={<SpeedIcon />}
              label={
                speed.state === 'testing'
                  ? '测速中…'
                  : speed.state === 'failed'
                    ? '测速未完成'
                    : `↑ ${fmtMbps(speed.sendMbps)} / ↓ ${fmtMbps(speed.recvMbps)} Mbps`
              }
              title={`P2P 实测 · 上行 ${fmtMbps(speed.sendMbps)} Mbps · 下行 ${fmtMbps(speed.recvMbps)} Mbps · 样本 ${fmtSize(speed.bytes)}`}
            />
          ) : null}
        </Stack>
        <Button variant="text" color="inherit" onClick={onLeave}>
          退出
        </Button>
      </Stack>

      {progress ? <TransferProgress progress={progress} /> : null}

      <Box
        sx={{
          display: 'grid',
          gap: 2.5,
          gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' },
          alignItems: 'stretch',
        }}
      >
        <MinePanel
          files={mine}
          disabled={busy}
          progress={progress?.direction === 'send' ? progress : null}
          onAdd={onAdd}
          onRemove={onRemove}
        />
        <PeerPanel
          files={peer}
          disabled={busy}
          progress={progress?.direction === 'recv' ? progress : null}
          onDownload={onDownload}
        />
      </Box>
    </Box>
  )
}
