import {
  InstanceDescriptorSchema,
  ManagementDeviceEnrollmentRequestSchema,
  ManagementDeviceEnrollmentResponseSchema,
  ManagementDeviceIdSchema,
  ManagementSessionRequestSchema,
  ManagementSessionResponseSchema,
  ManagementSignInViewSchema,
  ServerInstanceIdSchema,
  managementPairProofMessage,
  parseJsonValue,
  type InstanceDescriptor,
  type ManagementDeviceId,
  type ServerInstanceId,
} from '@nekro-nxt/contracts'
import type { SqliteHostSecurityRepository } from '@nekro-nxt/storage-sqlite'
import { X509Certificate, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { BlockList, connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { z } from 'zod'
import { managementLoginPage } from './management-login-page.js'
import { LoginRequests } from './login-requests.js'
import { arrivedThroughProxy } from './proxy-guard.js'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import QRCode from 'qrcode'
import { isIP } from 'node:net'
import { startHttpListener } from './http-listener.js'
import path from 'node:path'
import { generate } from 'selfsigned'
import { VIEWER_HEADER } from './viewer.js'
import { monotonicFactory } from 'ulid'

const SESSION_COOKIE = 'nxt_session'
const CSRF_COOKIE = 'nxt_csrf'
/** A browser's device credential `<deviceId>.<secret>`; HttpOnly, so page and extension scripts cannot read it. */
const DEVICE_COOKIE = 'nxt_device'
const BROWSER_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1_000
/** Last activity is written at most once a minute per device. */
const ACTIVITY_WRITE_INTERVAL_MS = 60_000
const CHALLENGE_TTL_MS = 60_000
const SESSION_TTL_MS = 12 * 60 * 60 * 1_000
const MAX_JSON_BYTES = 64 * 1_024
const MAX_PENDING_CHALLENGES = 256
const CHALLENGES_PER_ADDRESS_PER_MINUTE = 10
const CHALLENGE_RATE_WINDOW_MS = 60_000
const LOGIN_CODES_PER_ADDRESS_PER_MINUTE = 20
const nextUlid = monotonicFactory()

interface ChallengeRecord {
  readonly serverNonce: string
  readonly expiresAt: number
}

interface SessionRecord {
  readonly deviceId: ManagementDeviceId
  readonly csrfToken: string
  readonly expiresAt: number
}

export const managementLoginRequestSchema = z
  .object({
    managementKey: z.string().min(1).max(4096),
    acknowledgeInsecure: z.boolean().default(false),
    /** The recovery entry, used when browser sign-in with the key is off. */
    recovery: z.boolean().default(false),
  })
  .strict()

const passkeyLoginSchema = z
  .object({ challengeId: z.string().min(1).max(128), response: z.record(z.string(), z.unknown()) })
  .strict()
const loginCodeSchema = z
  .object({ code: z.string().min(1).max(16), acknowledgeInsecure: z.boolean().default(false) })
  .strict()
const loginPollSchema = z.object({ secret: z.string().min(1).max(128) }).strict()
const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1_000

const base64Url = z
  .string()
  .regex(/^[A-Za-z0-9_-]*$/u)
  .max(65_536)
const credentialBase = {
  id: base64Url,
  rawId: base64Url,
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
}
/** What a browser sends back from `navigator.credentials.get`, in the JSON form the verifier reads. */
const AuthenticationResponseSchema = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: base64Url,
    authenticatorData: base64Url,
    signature: base64Url,
    userHandle: base64Url.optional(),
  }),
})
/** What a browser sends back from `navigator.credentials.create`. */
const RegistrationResponseSchema = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: base64Url,
    attestationObject: base64Url,
    transports: z.array(z.string()).optional(),
  }),
})

const authenticationResponse = (input: unknown): AuthenticationResponseJSON => {
  const parsed = AuthenticationResponseSchema.parse(input)
  return {
    id: parsed.id,
    rawId: parsed.rawId,
    type: parsed.type,
    clientExtensionResults: {},
    ...(parsed.authenticatorAttachment === undefined
      ? {}
      : { authenticatorAttachment: parsed.authenticatorAttachment }),
    response: {
      clientDataJSON: parsed.response.clientDataJSON,
      authenticatorData: parsed.response.authenticatorData,
      signature: parsed.response.signature,
      ...(parsed.response.userHandle === undefined ? {} : { userHandle: parsed.response.userHandle }),
    },
  }
}

const registrationResponse = (input: unknown): RegistrationResponseJSON => {
  const parsed = RegistrationResponseSchema.parse(input)
  return {
    id: parsed.id,
    rawId: parsed.rawId,
    type: parsed.type,
    clientExtensionResults: {},
    ...(parsed.authenticatorAttachment === undefined
      ? {}
      : { authenticatorAttachment: parsed.authenticatorAttachment }),
    response: {
      clientDataJSON: parsed.response.clientDataJSON,
      attestationObject: parsed.response.attestationObject,
      ...(parsed.response.transports === undefined ? {} : { transports: parsed.response.transports }),
    },
  }
}

export interface ManagementEdgeOptions {
  readonly host: '127.0.0.1' | '0.0.0.0'
  readonly port: number
  readonly internalPort: number
  readonly dataRoot: string
  readonly managementKey: string
  readonly releaseId: string
  readonly productVersion: string
  readonly repository: SqliteHostSecurityRepository
  /**
   * Trust `X-Forwarded-*` from a reverse proxy that terminates HTTPS in front of plain HTTP: `true` from every
   * connection, a list of addresses or CIDR ranges only from those. Anyone who can reach the port directly can write
   * these headers, so the list is the safe form whenever more than the proxy can connect.
   */
  readonly trustProxy?: boolean | readonly string[]
  /**
   * The Vite dev server of a source checkout, e.g. `http://127.0.0.1:4961`. Pages, modules and hot updates go there
   * after sign-in; the Server's own paths still go to the product server.
   */
  readonly developmentWebOrigin?: string
  /** The instance's access address; codes for other devices to scan point there when it is set. */
  readonly publicOrigin?: () => string | undefined
  /**
   * With `developmentWebOrigin`: requests that came through the trusted reverse proxy get the built pages from the
   * product server instead of the dev server. A phone far away then loads a few compressed bundles, not hundreds of
   * unbundled modules; hot updates stay on the direct address.
   */
  readonly developmentBuiltPagesForProxy?: boolean
  readonly now?: () => number
}

export interface ManagementEdgeHandle {
  readonly port: number
  readonly instanceId: ServerInstanceId
  readonly spkiSha256: string
  stop(): Promise<void>
}

const digest = (prefix: string, value: string): string =>
  createHash('sha256').update(prefix).update('\0').update(value).digest('base64url')

const safeEqual = (left: string, right: string): boolean => {
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
}

const writeJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string | string[]>,
): void => {
  const encoded = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(encoded),
    ...headers,
  })
  response.end(encoded)
}

const writeProblem = (response: ServerResponse, status: number, code: string, message: string): void =>
  writeJson(response, status, { error: { code, message } })

const readJson = (request: IncomingMessage): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    request.on('data', (chunk: Uint8Array) => {
      size += chunk.length
      if (size > MAX_JSON_BYTES) {
        reject(new Error('请求正文过大。'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(text.length === 0 ? undefined : parseJsonValue(JSON.parse(text)))
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    request.on('error', reject)
  })

const parseCookies = (request: IncomingMessage): ReadonlyMap<string, string> => {
  const cookies = new Map<string, string>()
  for (const item of (request.headers.cookie ?? '').split(';')) {
    const separator = item.indexOf('=')
    if (separator < 1) continue
    cookies.set(item.slice(0, separator).trim(), item.slice(separator + 1).trim())
  }
  return cookies
}

/**
 * `Secure` only over HTTPS, or browsers drop the cookie on plain HTTP. `Lax` keeps a login across links opened from
 * elsewhere; mutations stay protected by the same-origin and CSRF checks.
 */
const cookie = (
  name: string,
  value: string,
  maxAgeSeconds: number,
  options: { readonly httpOnly: boolean; readonly secure: boolean },
): string =>
  `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; ${options.httpOnly ? 'HttpOnly; ' : ''}${options.secure ? 'Secure; ' : ''}SameSite=Lax`

/**
 * Anonymous pages passed to the product server: health, the brand icon the login page shows, the web app manifest
 * with its icons (browsers fetch the manifest without cookies), and the community sign-in callback. The callback
 * completes only a sign-in this instance started, matched by a one-time state; the browser that returns from the
 * community (often the system browser of a Desktop user) carries no session here.
 */
const publicProxyPath = (pathname: string): boolean =>
  pathname === '/health/live' ||
  pathname === '/health/ready' ||
  pathname === '/favicon.svg' ||
  pathname === '/brand/mark.svg' ||
  pathname === '/site.webmanifest' ||
  pathname === '/pwa-192.png' ||
  pathname === '/pwa-512.png' ||
  pathname === '/pwa-maskable-512.png' ||
  pathname === '/community/callback'

/** Paths the product server answers in development; Vite answers the rest. vite.config.ts proxies these and `/login`. */
const serverOwnedPath = (pathname: string): boolean =>
  pathname.startsWith('/api/') || pathname.startsWith('/health/') || pathname === '/community/callback'

/** Only a dev server on this machine; anything else would send signed-in traffic elsewhere. */
export const parseDevelopmentWebOrigin = (input: string | undefined): string | undefined => {
  if (input === undefined || input.trim() === '') return undefined
  const url = new URL(input.trim())
  if (
    url.protocol !== 'http:' ||
    (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') ||
    url.port === '' ||
    url.pathname !== '/' ||
    url.search ||
    url.username
  ) {
    throw new TypeError(`NEKRO_DEV_WEB_ORIGIN 只能是本机的 http 地址，例如 http://127.0.0.1:4961：${input}`)
  }
  return `http://127.0.0.1:${url.port}`
}

/** A short device name from the browser's User-Agent, e.g. 「浏览器 · Chrome · macOS」. */
export const browserDeviceLabel = (userAgent: string | undefined): string => {
  const agent = userAgent ?? ''
  const browser = /Edg\//u.test(agent)
    ? 'Edge'
    : /Firefox\//u.test(agent)
      ? 'Firefox'
      : /Chrome\//u.test(agent)
        ? 'Chrome'
        : /Safari\//u.test(agent)
          ? 'Safari'
          : undefined
  const system = /iPhone|iPad/u.test(agent)
    ? 'iOS'
    : /Android/u.test(agent)
      ? 'Android'
      : /Mac OS X|Macintosh/u.test(agent)
        ? 'macOS'
        : /Windows/u.test(agent)
          ? 'Windows'
          : /Linux/u.test(agent)
            ? 'Linux'
            : undefined
  return ['浏览器', browser, system].filter((part) => part !== undefined).join(' · ')
}

/** Whether a connection from this address may speak for its clients through `X-Forwarded-*`. */
export const proxyTrust = (
  trustProxy: boolean | readonly string[] | undefined,
): ((address: string | undefined) => boolean) => {
  if (trustProxy === undefined || typeof trustProxy === 'boolean') return () => trustProxy === true
  const trusted = new BlockList()
  for (const entry of trustProxy) {
    const [address = '', prefix] = entry.split('/')
    const family = isIP(address) === 6 ? 'ipv6' : 'ipv4'
    if (prefix === undefined) trusted.addAddress(address, family)
    else trusted.addSubnet(address, Number(prefix), family)
  }
  return (address) => {
    if (address === undefined) return false
    // Node reports IPv4 peers of a dual-stack socket with a `::ffff:` prefix.
    const plain = address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address
    return isIP(plain) !== 0 && trusted.check(plain, isIP(plain) === 6 ? 'ipv6' : 'ipv4')
  }
}

/** Where the login page loads the QR decoder from when it scans with the camera. */
export const LOGIN_QR_DECODER_PATH = '/login/qr-decode.js'

/** jsqr's browser build (it defines `window.jsQR`), read once and kept with its gzip form. */
let qrDecoderScript: Promise<{ readonly plain: Buffer; readonly gzip: Buffer }> | undefined
const loadQrDecoderScript = () =>
  (qrDecoderScript ??= readFile(createRequire(import.meta.url).resolve('jsqr')).then((plain) => ({
    plain,
    gzip: gzipSync(plain),
  })))

/** Relative path inside this site to return to after login; anything else falls back to the root. */
const safeNext = (value: string | null): string => {
  if (
    value === null ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    return '/'
  // Browsers normalize backslashes, controls and dot segments before navigating.
  const base = 'https://nxt.test'
  const target = new URL(value, base)
  return target.origin === base && !target.pathname.startsWith('//') && !target.pathname.startsWith('/login')
    ? `${target.pathname}${target.search}${target.hash}`
    : '/'
}

const wantsPage = (request: IncomingMessage, pathname: string): boolean =>
  (request.method === 'GET' || request.method === 'HEAD') &&
  !pathname.startsWith('/api/') &&
  (request.headers.accept ?? '').includes('text/html')

const methodIsSafe = (method: string | undefined): boolean =>
  method === 'GET' || method === 'HEAD' || method === 'OPTIONS'

export const loadOrCreateCertificate = async (
  dataRoot: string,
  instanceId: ServerInstanceId | 'recovery',
): Promise<{ readonly key: string; readonly cert: string; readonly spkiSha256: string }> => {
  const tlsRoot = path.join(dataRoot, 'host', 'tls')
  const keyPath = path.join(tlsRoot, 'server-key.pem')
  const certPath = path.join(tlsRoot, 'server-cert.pem')
  await mkdir(tlsRoot, { recursive: true, mode: 0o700 })
  let key: string
  let cert: string
  try {
    ;[key, cert] = await Promise.all([readFile(keyPath, 'utf8'), readFile(certPath, 'utf8')])
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code !== 'ENOENT') throw error
    const generated = await generate([{ name: 'commonName', value: `NekroNxt ${instanceId}` }], {
      keyType: 'ec',
      curve: 'P-256',
      algorithm: 'sha256',
      notAfterDate: new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1_000),
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, keyAgreement: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        {
          name: 'subjectAltName',
          altNames: [
            { type: 2, value: 'localhost' },
            { type: 7, ip: '127.0.0.1' },
            { type: 7, ip: '::1' },
          ],
        },
      ],
    })
    key = generated.private
    cert = generated.cert
    const suffix = randomBytes(8).toString('hex')
    const temporaryKey = `${keyPath}.${suffix}.tmp`
    const temporaryCert = `${certPath}.${suffix}.tmp`
    await writeFile(temporaryKey, key, { mode: 0o600, flag: 'wx' })
    await writeFile(temporaryCert, cert, { mode: 0o600, flag: 'wx' })
    await rename(temporaryKey, keyPath)
    await rename(temporaryCert, certPath)
  }
  await Promise.all([chmod(keyPath, 0o600), chmod(certPath, 0o600)])
  const certificate = new X509Certificate(cert)
  const publicKey = certificate.publicKey.export({ type: 'spki', format: 'der' })
  return { key, cert, spkiSha256: createHash('sha256').update(publicKey).digest('base64url') }
}

export const initializeServerIdentity = (
  repository: SqliteHostSecurityRepository,
  managementKey: string | undefined,
  now: number,
): ServerInstanceId => {
  const keyDigest = digest(
    managementKey === undefined ? 'nxt-management-key-unconfigured-v1' : 'nxt-management-key-v1',
    managementKey ?? '',
  )
  const current = repository.getMetadata()
  if (current !== undefined) {
    if (!safeEqual(current.managementKeyDigest, keyDigest)) {
      repository.revokeAllDevices(now)
      repository.putMetadata({ ...current, managementKeyDigest: keyDigest, updatedAt: now })
    }
    return current.instanceId
  }
  const instanceId = ServerInstanceIdSchema.parse(`nxt_instance_${nextUlid()}`)
  repository.putMetadata({ instanceId, managementKeyDigest: keyDigest, createdAt: now, updatedAt: now })
  return instanceId
}

export const startManagementEdge = async (options: ManagementEdgeOptions): Promise<ManagementEdgeHandle> => {
  const now = options.now ?? Date.now
  const instanceId = initializeServerIdentity(options.repository, options.managementKey, now())
  const certificate = await loadOrCreateCertificate(options.dataRoot, instanceId)
  const descriptor: InstanceDescriptor = InstanceDescriptorSchema.parse({
    format: 'nxt.instance-descriptor',
    descriptorVersion: 1,
    instanceId,
    releaseId: options.releaseId,
    productVersion: options.productVersion,
    managementProtocol: 1,
    desktopChromeProtocol: 1,
    transport: 'auto-tls-pinned-v1',
  })
  const challenges = new Map<string, ChallengeRecord>()
  const sessions = new Map<string, SessionRecord>()
  const challengeRequests = new Map<string, number[]>()
  const loginCodeRequests = new Map<string, number[]>()
  const lastActivityWrite = new Map<ManagementDeviceId, number>()
  const upstreamRequests = new Set<ClientRequest>()
  let stopping = false
  let stopPromise: Promise<void> | undefined

  /** Pairing challenges and browser logins share one per-address budget of attempts per minute. */
  const allowAttempt = (address: string): boolean => {
    cleanExpired()
    const recent = challengeRequests.get(address) ?? []
    if (recent.length >= CHALLENGES_PER_ADDRESS_PER_MINUTE) return false
    challengeRequests.set(address, [...recent, now()])
    return true
  }

  /** A paired device (Desktop or the Android app): its secret is returned once and only its digest is kept. */
  const enrollDevice = (label: string): { readonly deviceId: ManagementDeviceId; readonly deviceSecret: string } => {
    const deviceId = ManagementDeviceIdSchema.parse(`nxt_device_${nextUlid()}`)
    const deviceSecret = randomBytes(32).toString('base64url')
    options.repository.putDevice({
      id: deviceId,
      label,
      secretDigest: digest('nxt-device-secret-v1', deviceSecret),
      createdAt: now(),
    })
    return { deviceId, deviceSecret }
  }

  /**
   * Showing a sign-in code is not a guess at anything, and the login page asks for one every time it opens, so it
   * has its own budget and reloading the page cannot lock key or passkey sign-in out.
   */
  const allowLoginCode = (address: string): boolean => {
    cleanExpired()
    const recent = loginCodeRequests.get(address) ?? []
    if (recent.length >= LOGIN_CODES_PER_ADDRESS_PER_MINUTE) return false
    loginCodeRequests.set(address, [...recent, now()])
    return true
  }

  const cleanExpired = (): void => {
    const timestamp = now()
    for (const [id, challenge] of challenges) if (challenge.expiresAt <= timestamp) challenges.delete(id)
    for (const [id, session] of sessions) if (session.expiresAt <= timestamp) sessions.delete(id)
    for (const budget of [challengeRequests, loginCodeRequests]) {
      for (const [address, requests] of budget) {
        const retained = requests.filter((requestedAt) => requestedAt > timestamp - CHALLENGE_RATE_WINDOW_MS)
        if (retained.length === 0) budget.delete(address)
        else budget.set(address, retained)
      }
    }
  }

  const header = (request: IncomingMessage, name: string): string | undefined => {
    const value = request.headers[name]
    const first = Array.isArray(value) ? value[0] : value
    return first?.split(',')[0]?.trim() || undefined
  }

  const trustedProxyAddress = proxyTrust(options.trustProxy)
  const viaTrustedProxy = (request: IncomingMessage): boolean => trustedProxyAddress(request.socket.remoteAddress)

  /** HTTPS on this socket, or a trusted reverse proxy that terminated HTTPS in front of it. */
  const secureRequest = (request: IncomingMessage): boolean =>
    ('encrypted' in request.socket && request.socket.encrypted === true) ||
    (viaTrustedProxy(request) && header(request, 'x-forwarded-proto') === 'https')

  /**
   * Who is asking, for rate limits. Behind a trusted proxy every connection comes from the proxy, so the address the
   * proxy appended last to `X-Forwarded-For` names the client; earlier entries are whatever the client sent.
   */
  const clientAddress = (request: IncomingMessage): string => {
    if (viaTrustedProxy(request)) {
      const forwarded = request.headers['x-forwarded-for']
      const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').at(-1)?.trim()
      if (last) return last
    }
    return request.socket.remoteAddress ?? 'unknown'
  }

  const publicHost = (request: IncomingMessage): string | undefined =>
    (viaTrustedProxy(request) ? header(request, 'x-forwarded-host') : undefined) ?? request.headers.host

  const touchActivity = (deviceId: ManagementDeviceId): void => {
    const timestamp = now()
    if (timestamp - (lastActivityWrite.get(deviceId) ?? 0) < ACTIVITY_WRITE_INTERVAL_MS) return
    lastActivityWrite.set(deviceId, timestamp)
    options.repository.touchDevice(deviceId, timestamp)
  }

  const openSession = (
    request: IncomingMessage,
    deviceId: ManagementDeviceId,
  ): { readonly token: string; readonly session: SessionRecord; readonly cookies: readonly string[] } => {
    const token = randomBytes(32).toString('base64url')
    const csrfToken = randomBytes(24).toString('base64url')
    const session = { deviceId, csrfToken, expiresAt: now() + SESSION_TTL_MS }
    sessions.set(token, session)
    touchActivity(deviceId)
    const secure = secureRequest(request)
    return {
      token,
      session,
      cookies: [
        cookie(SESSION_COOKIE, token, SESSION_TTL_MS / 1_000, { httpOnly: true, secure }),
        cookie(CSRF_COOKIE, csrfToken, SESSION_TTL_MS / 1_000, { httpOnly: false, secure }),
      ],
    }
  }

  const deviceFromCookie = (request: IncomingMessage): ManagementDeviceId | undefined => {
    const value = parseCookies(request).get(DEVICE_COOKIE)
    const separator = value?.indexOf('.') ?? -1
    if (value === undefined || separator < 1) return undefined
    const deviceId = ManagementDeviceIdSchema.safeParse(value.slice(0, separator))
    if (!deviceId.success) return undefined
    const device = options.repository.getActiveDevice(deviceId.data)
    return device !== undefined &&
      safeEqual(device.secretDigest, digest('nxt-device-secret-v1', value.slice(separator + 1)))
      ? device.id
      : undefined
  }

  /**
   * The request's live session; a browser whose session expired but still carries its device cookie gets a new one,
   * with the cookies queued on `response`.
   */
  const authenticatedSession = (
    request: IncomingMessage,
    response?: ServerResponse,
  ): { readonly token: string; readonly session: SessionRecord } | undefined => {
    cleanExpired()
    const token = parseCookies(request).get(SESSION_COOKIE)
    const session = token === undefined ? undefined : sessions.get(token)
    if (token !== undefined && session !== undefined && options.repository.getActiveDevice(session.deviceId)) {
      touchActivity(session.deviceId)
      return { token, session }
    }
    const deviceId = response === undefined ? undefined : deviceFromCookie(request)
    if (deviceId === undefined || response === undefined) return undefined
    const opened = openSession(request, deviceId)
    // A device in use keeps its cookie: the 30 days start again from this session.
    const renewedDevice = cookie(
      DEVICE_COOKIE,
      parseCookies(request).get(DEVICE_COOKIE)!,
      BROWSER_DEVICE_TTL_MS / 1_000,
      {
        httpOnly: true,
        secure: secureRequest(request),
      },
    )
    response.setHeader('set-cookie', [renewedDevice, ...opened.cookies])
    return opened
  }

  const mutationProblem = (request: IncomingMessage, session: SessionRecord): string | undefined => {
    if (methodIsSafe(request.method)) return undefined
    const host = publicHost(request)
    const origin = request.headers.origin
    // The address the browser shows: the request's own, or the access address when the proxy rewrites `Host`.
    const sameOrigin = host !== undefined && origin === `${secureRequest(request) ? 'https' : 'http'}://${host}`
    if (!sameOrigin && (origin === undefined || origin !== options.publicOrigin?.())) {
      return '请求来源验证失败。请核对「设置 → 登录与访问」中的访问地址。使用反向代理或内网穿透时，检查 NEKRO_TRUST_PROXY 和转发的协议、域名与端口。'
    }
    const cookieToken = parseCookies(request).get(CSRF_COOKIE)
    const headerToken = request.headers['x-nxt-csrf']
    if (
      typeof headerToken !== 'string' ||
      cookieToken !== session.csrfToken ||
      !safeEqual(headerToken, session.csrfToken)
    ) {
      return '登录验证信息不匹配。请刷新页面后重试，仍然失败时请重新登录。'
    }
    return undefined
  }

  const loginRequests = new LoginRequests(now)
  /** Registration challenges per session token; sign-in challenges per one-time id. */
  const registrationChallenges = new Map<string, { readonly challenge: string; readonly expiresAt: number }>()
  const signInChallenges = new Map<string, { readonly challenge: string; readonly expiresAt: number }>()

  /** The address the browser is using, as WebAuthn sees it. */
  const requestOrigin = (request: IncomingMessage): string =>
    `${secureRequest(request) ? 'https' : 'http'}://${publicHost(request) ?? '127.0.0.1'}`
  const rpIdOf = (request: IncomingMessage): string => new URL(requestOrigin(request)).hostname
  /** Browsers allow passkeys on HTTPS with a domain name, or on `localhost`. */
  const passkeysAvailable = (request: IncomingMessage): boolean => {
    const rpId = rpIdOf(request)
    return rpId === 'localhost' || (secureRequest(request) && isIP(rpId) === 0)
  }
  /** Codes shown for another device point at the access address when there is one. */
  const shareOrigin = (request: IncomingMessage): string => options.publicOrigin?.() ?? requestOrigin(request)
  const qrSvg = (url: string): Promise<string> =>
    QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })

  const cleanChallenges = (): void => {
    const timestamp = now()
    for (const store of [registrationChallenges, signInChallenges]) {
      for (const [key, entry] of store) if (entry.expiresAt <= timestamp) store.delete(key)
    }
  }

  /** A new browser device with its session: the same result whichever way the browser signed in. */
  const signInBrowser = (request: IncomingMessage, response: ServerResponse, body: Record<string, unknown> = {}) => {
    const deviceId = ManagementDeviceIdSchema.parse(`nxt_device_${nextUlid()}`)
    const deviceSecret = randomBytes(32).toString('base64url')
    options.repository.putDevice({
      id: deviceId,
      label: browserDeviceLabel(request.headers['user-agent']),
      secretDigest: digest('nxt-device-secret-v1', deviceSecret),
      createdAt: now(),
    })
    const opened = openSession(request, deviceId)
    writeJson(
      response,
      200,
      { authenticated: true, deviceId, ...body },
      {
        'set-cookie': [
          cookie(DEVICE_COOKIE, `${deviceId}.${deviceSecret}`, BROWSER_DEVICE_TTL_MS / 1_000, {
            httpOnly: true,
            secure: secureRequest(request),
          }),
          ...opened.cookies,
        ],
      },
    )
  }

  const signInView = (request: IncomingMessage) =>
    ManagementSignInViewSchema.parse({
      keySignIn: options.repository.keySignIn(),
      rpId: rpIdOf(request),
      passkeysAvailable: passkeysAvailable(request),
      passkeys: options.repository.listPasskeys().map((passkey) => ({
        id: passkey.id,
        label: passkey.label,
        rpId: passkey.rpId,
        createdAt: passkey.createdAt,
        ...(passkey.lastUsedAt === undefined ? {} : { lastUsedAt: passkey.lastUsedAt }),
      })),
    })

  /** Public sign-in routes besides the management key: passkeys and one-time codes. */
  const handlePublicSignIn = async (
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<boolean> => {
    if (request.method !== 'POST') return false
    if (pathname === '/api/management/passkey-login/options') {
      cleanChallenges()
      if (!passkeysAvailable(request)) {
        writeProblem(response, 400, 'passkeys_unavailable', '通行密钥需要通过 HTTPS 的域名访问。')
        return true
      }
      const optionsJson = await generateAuthenticationOptions({ rpID: rpIdOf(request), userVerification: 'required' })
      const challengeId = randomBytes(24).toString('base64url')
      signInChallenges.set(challengeId, {
        challenge: optionsJson.challenge,
        expiresAt: now() + PASSKEY_CHALLENGE_TTL_MS,
      })
      writeJson(response, 200, { challengeId, options: optionsJson })
      return true
    }
    if (pathname === '/api/management/passkey-login') {
      if (!allowAttempt(clientAddress(request))) {
        writeProblem(response, 429, 'login_rate_limited', '登录尝试过于频繁，请一分钟后再试。')
        return true
      }
      cleanChallenges()
      const input = passkeyLoginSchema.parse(await readJson(request))
      const pending = signInChallenges.get(input.challengeId)
      signInChallenges.delete(input.challengeId)
      const credentialId = typeof input.response['id'] === 'string' ? input.response['id'] : ''
      const passkey = options.repository.getPasskey(credentialId)
      if (pending === undefined || passkey === undefined || passkey.rpId !== rpIdOf(request)) {
        writeProblem(response, 401, 'passkey_invalid', '这个通行密钥不能登录这个地址，请换一种方式登录。')
        return true
      }
      const verification = await verifyAuthenticationResponse({
        response: authenticationResponse(input.response),
        expectedChallenge: pending.challenge,
        expectedOrigin: requestOrigin(request),
        expectedRPID: passkey.rpId,
        credential: {
          id: passkey.id,
          publicKey: Buffer.from(passkey.publicKey, 'base64url'),
          counter: passkey.counter,
          ...(passkey.transports === undefined ? {} : { transports: [...passkey.transports] }),
        },
        requireUserVerification: true,
      }).catch(() => ({ verified: false, authenticationInfo: undefined }))
      if (!verification.verified || verification.authenticationInfo === undefined) {
        writeProblem(response, 401, 'passkey_invalid', '通行密钥验证没有通过，请重试。')
        return true
      }
      options.repository.usePasskey(passkey.id, verification.authenticationInfo.newCounter, now())
      signInBrowser(request, response)
      return true
    }
    if (pathname === '/api/management/login-requests') {
      if (!allowLoginCode(clientAddress(request))) {
        writeProblem(response, 429, 'login_rate_limited', '登录码申请过于频繁，请一分钟后再试。')
        return true
      }
      const input = z
        .object({ acknowledgeInsecure: z.boolean().default(false) })
        .strict()
        .parse(await readJson(request))
      if (!secureRequest(request) && !input.acknowledgeInsecure) {
        writeProblem(response, 400, 'insecure_not_acknowledged', '当前连接未加密，请先确认了解风险。')
        return true
      }
      const created = loginRequests.createRequest(browserDeviceLabel(request.headers['user-agent']))
      const url = `${shareOrigin(request)}/settings/access?approve=${created.code}`
      writeJson(response, 200, {
        code: created.code,
        secret: created.secret,
        expiresAt: created.expiresAt,
        url,
        qrSvg: await qrSvg(url),
      })
      return true
    }
    if (pathname === '/api/management/login-requests/claim') {
      if (!allowAttempt(clientAddress(request))) {
        writeProblem(response, 429, 'login_rate_limited', '登录尝试过于频繁，请一分钟后再试。')
        return true
      }
      const input = loginCodeSchema.parse(await readJson(request))
      if (!secureRequest(request) && !input.acknowledgeInsecure) {
        writeProblem(response, 400, 'insecure_not_acknowledged', '当前连接未加密，请先确认了解风险。')
        return true
      }
      const claimed = loginRequests.claim(input.code, browserDeviceLabel(request.headers['user-agent']))
      if (claimed === undefined) {
        writeProblem(response, 404, 'login_code_invalid', '登录码无效或已过期，请在已登录的设备上重新生成。')
        return true
      }
      writeJson(response, 200, {
        secret: claimed.secret,
        expiresAt: claimed.expiresAt,
        requesterLabel: claimed.requesterLabel,
      })
      return true
    }
    if (pathname === '/api/management/login-requests/poll') {
      const input = loginPollSchema.parse(await readJson(request))
      const state = loginRequests.poll(input.secret)
      if (state !== 'approved') {
        writeJson(response, 200, { state })
        return true
      }
      signInBrowser(request, response, { state })
      return true
    }
    return false
  }

  /** Signed-in routes for passkeys, sign-in codes and the key sign-in switch. */
  const handleSignInSettings = async (
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    session: { readonly token: string; readonly session: SessionRecord },
  ): Promise<boolean> => {
    if (pathname === '/api/management/sign-in') {
      if (request.method === 'PUT') {
        const input = z
          .object({ keySignIn: z.boolean() })
          .strict()
          .parse(await readJson(request))
        options.repository.setKeySignIn(input.keySignIn, now())
      } else if (request.method !== 'GET') return false
      writeJson(response, 200, signInView(request))
      return true
    }
    if (request.method === 'POST' && pathname === '/api/management/passkeys/options') {
      cleanChallenges()
      if (!passkeysAvailable(request)) {
        writeProblem(
          response,
          400,
          'passkeys_unavailable',
          '通行密钥需要通过 HTTPS 的域名访问，或在本机用 localhost 打开。',
        )
        return true
      }
      const rpID = rpIdOf(request)
      const optionsJson = await generateRegistrationOptions({
        rpName: 'NekroNXT',
        rpID,
        userName: 'NekroNXT 管理员',
        userDisplayName: 'NekroNXT 管理员',
        userID: new TextEncoder().encode(instanceId),
        attestationType: 'none',
        excludeCredentials: options.repository.listPasskeys(rpID).map((passkey) => ({
          id: passkey.id,
          ...(passkey.transports === undefined ? {} : { transports: [...passkey.transports] }),
        })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      })
      registrationChallenges.set(session.token, {
        challenge: optionsJson.challenge,
        expiresAt: now() + PASSKEY_CHALLENGE_TTL_MS,
      })
      writeJson(response, 200, optionsJson)
      return true
    }
    if (request.method === 'POST' && pathname === '/api/management/passkeys') {
      cleanChallenges()
      const input = z
        .object({ response: z.record(z.string(), z.unknown()), label: z.string().trim().min(1).max(80) })
        .strict()
        .parse(await readJson(request))
      const pending = registrationChallenges.get(session.token)
      registrationChallenges.delete(session.token)
      if (pending === undefined) {
        writeProblem(response, 400, 'passkey_challenge_missing', '添加超时了，请重新添加。')
        return true
      }
      const rpID = rpIdOf(request)
      const verification = await verifyRegistrationResponse({
        response: registrationResponse(input.response),
        expectedChallenge: pending.challenge,
        expectedOrigin: requestOrigin(request),
        expectedRPID: rpID,
        requireUserVerification: true,
      }).catch(() => ({ verified: false as const, registrationInfo: undefined }))
      if (!verification.verified) {
        writeProblem(response, 400, 'passkey_invalid', '通行密钥没有添加成功，请重试。')
        return true
      }
      const credential = verification.registrationInfo.credential
      const record = options.repository.putPasskey({
        id: credential.id,
        rpId: rpID,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        ...(credential.transports === undefined ? {} : { transports: [...credential.transports] }),
        label: input.label,
        createdAt: now(),
      })
      writeJson(response, 200, { id: record.id, label: record.label, rpId: record.rpId, createdAt: record.createdAt })
      return true
    }
    const passkeyMatch = /^\/api\/management\/passkeys\/([^/]+)$/u.exec(pathname)
    if (request.method === 'DELETE' && passkeyMatch?.[1] !== undefined) {
      if (!options.repository.deletePasskey(decodeURIComponent(passkeyMatch[1]))) {
        writeProblem(response, 404, 'not_found', '这个通行密钥已经不存在。')
        return true
      }
      writeJson(response, 200, { deleted: true })
      return true
    }
    if (request.method === 'POST' && pathname === '/api/management/login-invites') {
      const invite = loginRequests.createInvite()
      const url = `${shareOrigin(request)}/login?code=${invite.code}`
      writeJson(response, 200, { code: invite.code, url, qrSvg: await qrSvg(url), expiresAt: invite.expiresAt })
      return true
    }
    if (request.method === 'POST' && pathname === '/api/management/pairing-codes') {
      const pairing = loginRequests.createPairing()
      const origin = shareOrigin(request)
      const link = `nekronxt://pair?${new URLSearchParams({ origin, code: pairing.code, spki: certificate.spkiSha256 })}`
      writeJson(response, 200, {
        code: pairing.code,
        origin,
        link,
        qrSvg: await qrSvg(link),
        expiresAt: pairing.expiresAt,
      })
      return true
    }
    const requestMatch = /^\/api\/management\/login-requests\/([^/]+)(\/decision)?$/u.exec(pathname)
    if (requestMatch?.[1] !== undefined) {
      const code = decodeURIComponent(requestMatch[1])
      if (request.method === 'GET' && requestMatch[2] === undefined) {
        const view = loginRequests.get(code)
        if (view === undefined) writeProblem(response, 404, 'login_code_invalid', '登录码无效或已过期。')
        else writeJson(response, 200, view)
        return true
      }
      if (request.method === 'POST' && requestMatch[2] !== undefined) {
        const input = z
          .object({ approve: z.boolean() })
          .strict()
          .parse(await readJson(request))
        const decided = loginRequests.decide(code, input.approve, session.session.deviceId)
        if (decided === undefined)
          writeProblem(response, 409, 'login_code_not_waiting', '这个登录码没有在等待确认，可能已经过期或处理过了。')
        else writeJson(response, 200, decided)
        return true
      }
    }
    return false
  }

  const developmentWebPort =
    options.developmentWebOrigin === undefined ? undefined : Number(new URL(options.developmentWebOrigin).port)
  const builtPages = (request: IncomingMessage): boolean =>
    options.developmentBuiltPagesForProxy === true && arrivedThroughProxy(request) && viaTrustedProxy(request)
  const upstreamPort = (request: IncomingMessage): number =>
    developmentWebPort !== undefined &&
    !builtPages(request) &&
    !serverOwnedPath(new URL(request.url ?? '/', 'http://edge.invalid').pathname)
      ? developmentWebPort
      : options.internalPort

  /**
   * Hot updates of the dev server, for a signed-in browser only. The product server has no upgrade routes, so
   * outside development every upgrade is refused.
   */
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    cleanExpired()
    const token = parseCookies(request).get(SESSION_COOKIE)
    const session = token === undefined ? undefined : sessions.get(token)
    const signedIn =
      (session !== undefined && options.repository.getActiveDevice(session.deviceId) !== undefined) ||
      deviceFromCookie(request) !== undefined
    const pathname = new URL(request.url ?? '/', 'http://edge.invalid').pathname
    if (stopping || developmentWebPort === undefined || !signedIn || serverOwnedPath(pathname) || builtPages(request)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n')
      return
    }
    const upstream = connect(developmentWebPort, '127.0.0.1', () => {
      const headers = Object.entries(request.headers)
        .filter(([name]) => name !== VIEWER_HEADER && name !== 'host')
        .flatMap(([name, value]) => (Array.isArray(value) ? value : [value ?? '']).map((item) => `${name}: ${item}`))
      upstream.write(
        [
          `${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/1.1`,
          `host: 127.0.0.1:${developmentWebPort}`,
          ...headers,
        ]
          .join('\r\n')
          .concat('\r\n\r\n'),
      )
      if (head.length > 0) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    const close = (): void => {
      upstream.destroy()
      socket.destroy()
    }
    upstream.once('error', close)
    socket.once('error', close)
    upstream.once('close', close)
    socket.once('close', close)
  }

  const proxy = (request: IncomingMessage, response: ServerResponse, viewer: string | undefined): void => {
    if (stopping) {
      writeProblem(response, 503, 'server_stopping', '服务实例正在关闭。')
      return
    }
    const port = upstreamPort(request)
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: request.method,
        path: request.url,
        headers: {
          ...Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== VIEWER_HEADER)),
          host: `127.0.0.1:${port}`,
          'x-forwarded-proto': secureRequest(request) ? 'https' : 'http',
          // The edge is the only place that knows the paired device; clients cannot claim another viewer.
          ...(viewer === undefined ? {} : { [VIEWER_HEADER]: viewer }),
        },
      },
      (upstreamResponse) => {
        // Keep a session the edge just renewed from the device cookie alongside the product server's own cookies.
        const renewed = response.getHeader('set-cookie')
        const upstreamCookies = upstreamResponse.headers['set-cookie'] ?? []
        response.writeHead(upstreamResponse.statusCode ?? 502, {
          ...upstreamResponse.headers,
          ...(Array.isArray(renewed) ? { 'set-cookie': [...renewed, ...upstreamCookies] } : {}),
        })
        upstreamResponse.once('aborted', () => response.destroy(new Error('上游响应提前中断。')))
        upstreamResponse.once('error', (error) => response.destroy(error))
        upstreamResponse.pipe(response)
      },
    )
    upstreamRequests.add(upstream)
    const detach = (): void => {
      upstreamRequests.delete(upstream)
      request.off('aborted', abortUpstream)
      response.off('close', abortUpstream)
    }
    const abortUpstream = (): void => {
      if (!upstream.destroyed) upstream.destroy(new Error('下游连接已经关闭。'))
    }
    request.once('aborted', abortUpstream)
    response.once('close', abortUpstream)
    upstream.once('close', detach)
    upstream.on('error', () => {
      if (response.headersSent) response.destroy()
      else writeProblem(response, 502, 'upstream_unavailable', '服务实例正在启动，请稍后重试。')
    })
    request.pipe(upstream)
  }

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://edge.invalid')
      if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/.well-known/nekro-nxt') {
        writeJson(response, 200, descriptor)
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/management/pairing/challenge') {
        cleanExpired()
        const address = clientAddress(request)
        const recent = challengeRequests.get(address) ?? []
        if (challenges.size >= MAX_PENDING_CHALLENGES || recent.length >= CHALLENGES_PER_ADDRESS_PER_MINUTE) {
          writeProblem(response, 429, 'pairing_rate_limited', '配对请求过于频繁，请稍后重试。')
          return
        }
        challengeRequests.set(address, [...recent, now()])
        const challengeId = randomBytes(24).toString('base64url')
        const serverNonce = randomBytes(32).toString('base64url')
        const expiresAt = now() + CHALLENGE_TTL_MS
        challenges.set(challengeId, { serverNonce, expiresAt })
        writeJson(response, 200, {
          challengeId,
          serverNonce,
          instanceId,
          spkiSha256: certificate.spkiSha256,
          expiresAt,
        })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/management/devices/enroll') {
        const input = ManagementDeviceEnrollmentRequestSchema.parse(await readJson(request))
        if ('pairingCode' in input) {
          // Typed codes can be guessed at; they share the sign-in budget per address.
          if (!allowAttempt(clientAddress(request))) {
            writeProblem(response, 429, 'pairing_rate_limited', '配对请求过于频繁，请稍后重试。')
            return
          }
          if (!loginRequests.usePairing(input.pairingCode, input.label)) {
            writeProblem(response, 401, 'pairing_code_invalid', '配对码无效或已过期，请在已登录的设备上重新生成。')
            return
          }
          writeJson(response, 201, ManagementDeviceEnrollmentResponseSchema.parse(enrollDevice(input.label)))
          return
        }
        const challenge = challenges.get(input.challengeId)
        challenges.delete(input.challengeId)
        if (challenge === undefined || challenge.expiresAt <= now()) {
          writeProblem(response, 401, 'challenge_invalid', '配对挑战已失效，请重新连接。')
          return
        }
        const message = managementPairProofMessage({
          challengeId: input.challengeId,
          serverNonce: challenge.serverNonce,
          clientNonce: input.clientNonce,
          instanceId,
          spkiSha256: certificate.spkiSha256,
        })
        const expected = createHmac('sha256', options.managementKey).update(message).digest('base64url')
        if (!safeEqual(expected, input.proof)) {
          writeProblem(response, 401, 'management_key_invalid', '管理密钥不正确。')
          return
        }
        writeJson(response, 201, ManagementDeviceEnrollmentResponseSchema.parse(enrollDevice(input.label)))
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/management/session') {
        cleanExpired()
        const input = ManagementSessionRequestSchema.parse(await readJson(request))
        const device = options.repository.getActiveDevice(input.deviceId)
        if (
          device === undefined ||
          !safeEqual(device.secretDigest, digest('nxt-device-secret-v1', input.deviceSecret))
        ) {
          writeProblem(response, 401, 'device_credential_invalid', '设备会话已经失效，请重新认证。')
          return
        }
        const opened = openSession(request, device.id)
        writeJson(
          response,
          200,
          ManagementSessionResponseSchema.parse({
            authenticated: true,
            deviceId: device.id,
            csrfToken: opened.session.csrfToken,
          }),
          { 'set-cookie': [...opened.cookies] },
        )
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/management/login') {
        if (!allowAttempt(clientAddress(request))) {
          writeProblem(response, 429, 'login_rate_limited', '登录尝试过于频繁，请一分钟后再试。')
          return
        }
        const input = managementLoginRequestSchema.parse(await readJson(request))
        const secure = secureRequest(request)
        if (!secure && !input.acknowledgeInsecure) {
          writeProblem(response, 400, 'insecure_not_acknowledged', '当前连接未加密，请先确认了解风险。')
          return
        }
        if (!options.repository.keySignIn() && !input.recovery) {
          writeProblem(
            response,
            403,
            'key_sign_in_off',
            '这个实例关闭了管理密钥登录，请用通行密钥或扫码登录，或使用找回入口。',
          )
          return
        }
        if (!safeEqual(digest('nxt-login-key', input.managementKey), digest('nxt-login-key', options.managementKey))) {
          writeProblem(response, 401, 'management_key_invalid', '管理密钥不正确。')
          return
        }
        // After recovery the browser lands where it can add a passkey or approve other devices.
        signInBrowser(request, response, input.recovery ? { next: '/settings/access?recovered=1' } : {})
        return
      }
      if (await handlePublicSignIn(request, response, url.pathname)) return
      if (request.method === 'GET' && url.pathname === LOGIN_QR_DECODER_PATH) {
        const script = await loadQrDecoderScript()
        const gzip = /\bgzip\b/u.test(String(request.headers['accept-encoding'] ?? ''))
        const body = gzip ? script.gzip : script.plain
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'public, max-age=86400',
          'content-length': body.length,
          'x-content-type-options': 'nosniff',
          vary: 'accept-encoding',
          ...(gzip ? { 'content-encoding': 'gzip' } : {}),
        })
        response.end(body)
        return
      }
      if (request.method === 'GET' && url.pathname === '/login') {
        const next = safeNext(url.searchParams.get('next'))
        if (authenticatedSession(request, response) !== undefined) {
          response.writeHead(302, { location: next, 'cache-control': 'no-store' })
          response.end()
          return
        }
        const rpId = rpIdOf(request)
        const page = managementLoginPage({
          secure: secureRequest(request),
          next,
          qrDecoder: LOGIN_QR_DECODER_PATH,
          keySignIn: options.repository.keySignIn(),
          passkeys: passkeysAvailable(request) && options.repository.listPasskeys(rpId).length > 0,
          ...(url.searchParams.get('code') === null ? {} : { code: url.searchParams.get('code')! }),
        })
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(page),
          'x-frame-options': 'DENY',
          'content-security-policy':
            "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
        })
        response.end(page)
        return
      }

      const authenticated = authenticatedSession(request, response)
      if (request.method === 'GET' && url.pathname === '/api/management/session') {
        if (authenticated === undefined) {
          writeProblem(response, 401, 'authentication_required', '请先建立设备会话。')
          return
        }
        writeJson(response, 200, {
          authenticated: true,
          deviceId: authenticated.session.deviceId,
          csrfToken: authenticated.session.csrfToken,
        })
        return
      }
      if (authenticated === undefined && !publicProxyPath(url.pathname)) {
        if (wantsPage(request, url.pathname)) {
          response.writeHead(302, {
            location: `/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
            'cache-control': 'no-store',
          })
          response.end()
          return
        }
        writeProblem(response, 401, 'authentication_required', '请先登录。')
        return
      }
      const problem = authenticated === undefined ? undefined : mutationProblem(request, authenticated.session)
      if (problem !== undefined) {
        writeProblem(response, 403, 'request_origin_invalid', problem)
        return
      }
      if (request.method === 'DELETE' && url.pathname === '/api/management/session') {
        const session = authenticated!.session
        sessions.delete(authenticated!.token)
        // A browser logs out for good: its device is revoked with the session. Desktop keeps its paired device.
        const browserDevice = deviceFromCookie(request)
        if (browserDevice !== undefined && browserDevice === session.deviceId) {
          options.repository.revokeDevice(browserDevice, now())
          for (const [token, other] of sessions) if (other.deviceId === browserDevice) sessions.delete(token)
        }
        const secure = secureRequest(request)
        writeJson(
          response,
          200,
          { authenticated: false },
          {
            'set-cookie': [
              cookie(SESSION_COOKIE, '', 0, { httpOnly: true, secure }),
              cookie(CSRF_COOKIE, '', 0, { httpOnly: false, secure }),
              ...(browserDevice === undefined ? [] : [cookie(DEVICE_COOKIE, '', 0, { httpOnly: true, secure })]),
            ],
          },
        )
        return
      }
      if (authenticated !== undefined && (await handleSignInSettings(request, response, url.pathname, authenticated)))
        return
      if (request.method === 'GET' && url.pathname === '/api/management/devices') {
        writeJson(response, 200, {
          devices: options.repository.listDevices().map((device) => ({
            id: device.id,
            label: device.label,
            current: device.id === authenticated!.session.deviceId,
            createdAt: device.createdAt,
            ...(device.lastUsedAt === undefined ? {} : { lastUsedAt: device.lastUsedAt }),
            ...(device.revokedAt === undefined ? {} : { revokedAt: device.revokedAt }),
          })),
        })
        return
      }
      const revokeMatch = /^\/api\/management\/devices\/([^/]+)$/u.exec(url.pathname)
      if (request.method === 'DELETE' && revokeMatch?.[1] !== undefined) {
        const deviceId = ManagementDeviceIdSchema.parse(decodeURIComponent(revokeMatch[1]))
        const revoked = options.repository.revokeDevice(deviceId, now())
        for (const [token, session] of sessions) if (session.deviceId === deviceId) sessions.delete(token)
        writeJson(response, revoked ? 200 : 404, { revoked })
        return
      }
      proxy(request, response, authenticated === undefined ? undefined : `device:${authenticated.session.deviceId}`)
    })().catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : undefined)
        return
      }
      const message = error instanceof Error ? error.message : '请求格式无效。'
      writeProblem(response, 400, 'invalid_request', message)
    })
  }

  const listener = await startHttpListener({
    host: options.host,
    port: options.port,
    handler: handle,
    upgrade,
    tls: certificate,
  })
  return {
    port: listener.port,
    instanceId,
    spkiSha256: certificate.spkiSha256,
    stop: () => {
      if (stopPromise) return stopPromise
      stopping = true
      stopPromise = (async () => {
        for (const upstream of upstreamRequests) upstream.destroy(new Error('Management Edge 正在关闭。'))
        try {
          await listener.stop()
        } finally {
          upstreamRequests.clear()
        }
      })()
      return stopPromise
    },
  }
}
