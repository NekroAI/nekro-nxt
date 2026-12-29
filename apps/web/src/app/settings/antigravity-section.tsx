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
  Skeleton,
} from '../../ui-kit/index.js'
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
      if (input.action === 'finish' || input.action === 'cancel' || input.action === 'logout') {
        setView(await request({ action: 'status' }).catch(() => undefined))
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
        subtitle="此实例中使用 Antigravity 的智能体共用一个 Google 账号和额度。"
        actions={
          !auth && (
            <Button
              size="small"
              icon={<RefreshCw size={14} />}
              disabled={!!busy}
              onClick={() => void run({ action: 'status' })}
            >
              刷新状态
            </Button>
          )
        }
      />
      {error && <Banner tone="bad">{error}</Banner>}
      {!view && !error && <Skeleton height={88} />}
      {view && (
        <PropertyGroup title="独立账号">
          <PropertyList>
            {auth ? (
              <>
                <PropertyRow
                  label="1. 在 Google 授权"
                  layout="stacked"
                  description="在新页面选择账号并完成授权，复制 Google 提供的授权码后回到这里。"
                >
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
                  description={'链接有效至 ' + time(new Date(auth.expiresAt)) + '。离开此页会取消授权。'}
                >
                  <div className={styles.adapterName}>
                    <Input
                      id="agy-code"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={4096}
                      placeholder="授权码或完整回调地址"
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
              <PropertyRow label={signedIn.account} badge={<Chip tone="ok">已登录</Chip>} layout="stacked">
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
              <PropertyRow
                label="Google 账号"
                badge={<Chip>未登录</Chip>}
                layout="stacked"
                description="登录信息保存在服务端，与系统 agy 和试验账号分开。"
              >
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
        </PropertyGroup>
      )}
      {signedIn && (
        <>
          <PropertyGroup title="剩余额度">
            <PropertyList>
              <PropertyRow label="账号额度" description="查询额度不消耗模型用量。">
                <Button
                  disabled={!!busy}
                  busy={busy === 'usage'}
                  onClick={() => void run({ action: 'usage', account: signedIn.account })}
                >
                  {signedIn.quotas ? '刷新额度' : '查询额度'}
                </Button>
              </PropertyRow>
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
          </PropertyGroup>
          <PropertyGroup title="使用账号">
            <PropertyList>
              <PropertyRow
                label="智能体"
                description="在「模型 → 运行引擎」选择 Antigravity。已打开的编辑页可点「重新连接」。"
              >
                <Link className={styles.link} to="/agents/new">
                  新建智能体
                </Link>
              </PropertyRow>
            </PropertyList>
          </PropertyGroup>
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
              将退出 {signedIn.account}。所有使用 Antigravity 的智能体会暂停响应，直到重新登录。
              {confirm === 'switch' ? '取消新账号授权也会保留退出状态。' : ''}
              重新登录后，已有频道的消息和历史可能会发送给新账号。
            </p>
          </ConfirmDialog>
        </>
      )}
    </>
  )
}
