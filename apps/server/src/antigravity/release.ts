import { z } from 'zod'

// Also imported directly by scripts/antigravity.sh under the workspace Node runtime.
export function manifestUrl(platform: NodeJS.Platform, arch: string) {
  if (
    !['linux', 'darwin', 'win32'].includes(platform) ||
    !['arm64', 'x64'].includes(arch) ||
    (platform === 'win32' && arch !== 'x64')
  )
    throw new Error('当前系统暂不支持安装 Antigravity。')
  const name = (platform === 'win32' ? 'windows' : platform) + '_' + (arch === 'x64' ? 'amd64' : arch)
  return 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/' + name + '.json'
}

export const cliRelease = z.object({
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,79}$/u),
  url: z
    .string()
    .regex(/^https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-cli\/[a-zA-Z0-9._+/-]+$/u)
    .refine((url) => new URL(url).href === url),
  sha512: z.string().regex(/^[a-f0-9]{128}$/u),
})

// Match the capabilities used by the driver, independent of the CLI release number.
export const acpHandshake = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({
    mcpCapabilities: z.object({ http: z.literal(true) }),
    sessionCapabilities: z.object({ close: z.object({}), resume: z.object({}) }),
    _meta: z.object({ antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }) }),
  }),
})
