import { Box, LinearProgress, Stack, Typography } from '@mui/material'
import type { TransferProgress as TransferProgressInfo } from '../lib/types'
import { fmtSize } from '../lib/utils'

export function TransferProgress({ progress }: { progress: TransferProgressInfo }) {
  const label = progress.direction === 'send' ? '发送' : '下载'
  return (
    <Box
      sx={{
        mb: 2.5,
        px: 2,
        py: 1.5,
        borderRadius: 3,
        border: '1px solid rgba(255,255,255,0.12)',
        background: 'rgba(255,255,255,0.04)',
      }}
    >
      <Stack direction="row" justifyContent="space-between" alignItems="baseline" gap={2} mb={1}>
        <Typography noWrap fontWeight={700} sx={{ minWidth: 0 }}>
          {label} · {progress.name}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ flexShrink: 0 }}>
          {progress.pct}% · {fmtSize(progress.transferred)} / {fmtSize(progress.total)}
        </Typography>
      </Stack>
      <LinearProgress
        variant="determinate"
        value={progress.pct}
        sx={{ height: 8, borderRadius: 99 }}
      />
    </Box>
  )
}
