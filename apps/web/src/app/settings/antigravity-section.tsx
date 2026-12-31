import { useEffect, useRef, useState } from 'react'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { Link } from 'react-router-dom'
import { HostApiContracts, type HostApiRequest, type HostApiResponse } from '@nekro-nxt/contracts'
import { callHostApi } from '../../host-api-client.js'
import {
  Banner,
  Button,
  Chip,
  ConfirmDialog,
  Input,
  PropertyGroup,
  PropertyList,
  PropertyRow,
  Select,
} from '../../ui-kit/index.js'
import { effortName } from '../agents/effort-slider.js'
import { SectionHead } from './section-head.js'
import styles from './settings.module.css'

type View = HostApiResponse<'antigravityAccount'>
type Request = HostApiRequest<'antigravityAccount'>
const request = (body: Request) => callHostApi(HostApiContracts.antigravityAccount, {}, body)
const time = (date: Date) =>
  date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function AntigravitySection() {
  const [view, setView] = useState<View>()
  const [busy, setBusy] = useState<Request['action']>()
  const [error, setError] = useState('')
  const [code, setCode] = useState('')
  const [confirm, setConfirm] = useState<'logout' | 'switch'>()
  const active = useRef(false)
  const pending = useRef<string>()
  const install = view?.state === 'not-installed' ? view : undefined
  const signedIn = view?.state === 'signed-in' ? view : undefined
  const auth = view?.state === 'pending' ? view : undefined
  async function run(input: Request, relogin = false) {
    setError('')
    setBusy(input.action)
    if (input.action === 'finish' || input.action === 'cancel') {
      pending.current = undefined
      setCode('')
    }
    try {
      let result = await request(input)
      if (input.action === 'status' && result.state === 'signed-in' && result.recheck && active.current) {
        setView(result)
        result = await request({ action: 'status', refresh: true })
      }
      if (relogin && active.current && result.state === 'signed-out') {
        setView(result)
        setBusy('start')
        result = await request({ action: 'start' })
      }
      if (result.state === 'pending') {
        if (!active.current) {
          await request({ action: 'cancel', id: result.id }).catch(() => undefined)
          return
        }
        pending.current = result.id
      }
      if (active.current) setView(result)
    } catch (e) {
      if (!active.current) return
      if (input.action === 'status') setView(undefined)
      if (input.action === 'finish' || input.action === 'cancel' || input.action === 'logout') {
        setView(await request({ action: 'status', refresh: true }).catch(() => undefined))
      }
      setError(e instanceof Error ? e.message : '无法读取账号状态。')
    } finally {
      if (active.current) setBusy(undefined)
    }
  }
  useEffect(() => {
    active.current = true
    const timer = setTimeout(() => void run({ action: 'status' }), 0)
    return () => {
      clearTimeout(timer)
      active.current = false
      if (pending.current) void request({ action: 'cancel', id: pending.current }).catch(() => undefined)
    }
  }, [])
  useEffect(() => {
    if (!install?.installing || busy) return
    const timer = setTimeout(() => void run({ action: 'status' }), 1500)
    return () => clearTimeout(timer)
  }, [install, busy])
  useEffect(() => {
    if (!auth || busy) return
    const timer = setTimeout(
      () => {
        pending.current = undefined
        setCode('')
        setView({ state: 'signed-out' })
        setError('授权链接已过期，请重新登录。')
        void request({ action: 'cancel', id: auth.id }).catch(() => undefined)
      },
      Math.max(0, auth.expiresAt - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [auth, busy])
  return (
    <>
      <SectionHead
        title="Antigravity"
        actions={
          signedIn && (
            <Link className={styles.link} to="/agents/new">
              新建智能体
            </Link>
          )
        }
      />
      <PropertyGroup
        title={install ? '首次使用' : 'Google 账号'}
        description={
          install ? '从 Google 下载到当前实例，安装后登录 Google 账号。' : '使用 Antigravity 的智能体共用此账号和额度。'
        }
        actions={
          !auth &&
          !install?.installing && (
            <Button
              size="small"
              icon={<RefreshCw size={14} />}
              disabled={!!busy}
              busy={busy === 'status' && !!view}
              onClick={() => void run({ action: 'status', refresh: true })}
            >
              刷新状态
            </Button>
          )
        }
      >
        {error && <Banner tone="bad">{error}</Banner>}
        {(view || !error) && (
          <PropertyList>
            {!view ? (
              <PropertyRow label="登录状态">
                <span role="status">正在查询…</span>
              </PropertyRow>
            ) : install ? (
              <PropertyRow
                label={install.version ? 'Antigravity CLI ' + install.version : 'Antigravity CLI'}
                description={
                  install.bytes ? '下载约 ' + Math.ceil(install.bytes / 1024 / 1024) + ' MiB' : '安装时获取最新版本。'
                }
                layout="stacked"
              >
                {install.failed && (
                  <Banner tone="bad">{install.detail ?? '安装失败，请检查网络和可用空间后重试。'}</Banner>
                )}
                <div className={styles.actions}>
                  {install.installing ? (
                    <span role="status">
                      {!install.bytes
                        ? install.version
                          ? '正在下载…'
                          : '正在查询版本…'
                        : install.received >= install.bytes
                          ? '正在校验并安装…'
                          : '正在下载 ' + Math.floor((100 * install.received) / install.bytes) + '%'}
                    </span>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={!!busy}
                      busy={busy === 'install'}
                      onClick={() => void run({ action: 'install' })}
                    >
                      {install.failed ? '重新安装' : '安装 Antigravity'}
                    </Button>
                  )}
                </div>
              </PropertyRow>
            ) : auth ? (
              <>
                <PropertyRow label="1. 在 Google 授权" layout="stacked" description="选择账号并授权，再复制授权码。">
                  <div className={styles.actions}>
                    <Button
                      variant="primary"
                      icon={<ExternalLink size={16} />}
                      disabled={!!busy}
                      onClick={() => window.open(auth.url, '_blank', 'noopener,noreferrer')}
                    >
                      打开 Google 授权页
                    </Button>
                  </div>
                </PropertyRow>
                <PropertyRow
                  label="2. 粘贴授权码"
                  layout="stacked"
                  htmlFor="agy-code"
                  description={'授权链接有效至 ' + time(new Date(auth.expiresAt)) + '。离开此页会取消授权。'}
                >
                  <div className={styles.adapterName}>
                    <Input
                      id="agy-code"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={4096}
                      placeholder="授权码或授权后的完整网址"
                      value={code}
                      disabled={!!busy}
                      onChange={(e) => setCode(e.target.value)}
                    />

                    <div className={styles.actions}>
                      <Button
                        variant="primary"
                        disabled={!!busy || !code.trim() || /\s/.test(code.trim())}
                        busy={busy === 'finish'}
                        onClick={() => void run({ action: 'finish', id: auth.id, code: code.trim() })}
                      >
                        完成登录
                      </Button>
                      <Button
                        disabled={!!busy}
                        busy={busy === 'cancel'}
                        onClick={() => void run({ action: 'cancel', id: auth.id })}
                      >
                        取消登录
                      </Button>
                    </div>
                  </div>
                </PropertyRow>
              </>
            ) : signedIn ? (
              <PropertyRow
                label={signedIn.account}
                badge={signedIn.recheck ? <Chip>正在确认…</Chip> : <Chip tone="ok">已登录</Chip>}
                layout="stacked"
              >
                <div className={styles.actions}>
                  <Button disabled={!!busy} onClick={() => setConfirm('switch')}>
                    切换账号
                  </Button>
                  <Button disabled={!!busy} variant="danger" onClick={() => setConfirm('logout')}>
                    退出登录
                  </Button>
                </div>
              </PropertyRow>
            ) : (
              <PropertyRow label="登录状态" badge={<Chip>未登录</Chip>} layout="stacked">
                <div className={styles.actions}>
                  <Button
                    variant="primary"
                    disabled={!!busy}
                    busy={busy === 'start'}
                    onClick={() => void run({ action: 'start' })}
                  >
                    登录 Antigravity
                  </Button>
                </div>
              </PropertyRow>
            )}
          </PropertyList>
        )}
      </PropertyGroup>
      {signedIn && (
        <>
          <PropertyGroup
            title="剩余额度"
            description={
              signedIn.checkedAt
                ? (signedIn.stale ? '查询失败，显示上次结果 · ' : '更新于 ') + time(new Date(signedIn.checkedAt))
                : undefined
            }
            actions={
              <Button
                size="small"
                disabled={!!busy}
                busy={busy === 'usage'}
                onClick={() => void run({ action: 'usage', account: signedIn.account })}
              >
                {signedIn.quotas ? '刷新额度' : '查询额度'}
              </Button>
            }
          >
            {signedIn.quotas && (
              <PropertyList>
                {signedIn.quotas?.map((q, i) => (
                  <PropertyRow
                    key={i}
                    label={[q.group, q.name].filter(Boolean).join(' · ')}
                    description={Number.isFinite(Date.parse(q.reset)) ? time(new Date(q.reset)) + ' 重置' : undefined}
                  >
                    <Chip tone={q.remaining > 0 ? 'ok' : 'warn'}>{Math.round(q.remaining * 1000) / 10}%</Chip>
                  </PropertyRow>
                ))}
                {signedIn.quotas?.length === 0 && <PropertyRow label="Google 暂未提供额度明细。" />}
              </PropertyList>
            )}
          </PropertyGroup>
          <EngineDiagnostics key={signedIn.account} />
          <ConfirmDialog
            open={!!confirm}
            onOpenChange={(open) => {
              if (!open) setConfirm(undefined)
            }}
            title={confirm === 'switch' ? '切换 Antigravity 账号' : '退出 Antigravity 账号'}
            danger
            confirmLabel={confirm === 'switch' ? '退出并重新登录' : '退出账号'}
            onConfirm={() => run({ action: 'logout', account: signedIn.account }, confirm === 'switch')}
          >
            <p>
              退出 {signedIn.account} 后，使用 Antigravity 的智能体将暂停回复，直到重新登录。
              {confirm === 'switch' ? '取消切换后仍需重新登录。' : ''}
              使用其他账号登录后，频道消息和历史可能会发送给新账号。
            </p>
          </ConfirmDialog>
        </>
      )}
    </>
  )
}

function EngineDiagnostics() {
  const [options, setOptions] = useState<HostApiResponse<'antigravityOptions'>>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function check(model?: string) {
    setBusy(true)
    setError('')
    try {
      setOptions(
        await callHostApi(HostApiContracts.antigravityOptions, {}, { ...(model ? { model } : {}), refresh: true }),
      )
    } catch (e) {
      setOptions(undefined)
      setError(e instanceof Error ? e.message : '无法读取模型，请重试。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <PropertyGroup
      title="模型"
      tip="选择模型可查看它支持的输入类型和思考强度。"
      actions={
        <Button size="small" busy={busy} disabled={busy} onClick={() => void check()}>
          {options ? '刷新模型' : '查看模型'}
        </Button>
      }
    >
      {error && <Banner tone="warn">{error}</Banner>}
      {options && (
        <PropertyList>
          <PropertyRow label="可用模型" layout="stacked">
            <Select
              aria-label="可用模型"
              value={options.model}
              disabled={busy}
              onValueChange={(value) => void check(value)}
              options={options.models.map((value) => ({ value, label: value }))}
            />
          </PropertyRow>
          <PropertyRow label="思考强度">
            {options.efforts.map((id) => effortName({ id, name: id })).join('、') || '模型默认'}
          </PropertyRow>
          <PropertyRow label="输入类型">
            {['文本', ...(options.image ? ['图片'] : []), ...(options.audio ? ['音频'] : [])].join('、')}
          </PropertyRow>
        </PropertyList>
      )}
    </PropertyGroup>
  )
}
