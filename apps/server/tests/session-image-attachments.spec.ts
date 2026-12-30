import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  AttachmentId,
  ImageVariantId,
  requestImageDimensions,
  type RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { requestImageVariantId } from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_FILE_EXPIRY_SECONDS,
  DEFAULT_FILE_QUOTA_CLEANUP_BATCH,
  DEFAULT_FILE_REFRESH_MARGIN_SECONDS,
  DeepSeekFileStore,
  DeepSeekUploadIndex,
} from '@deepseek-ai/dsh-llm-deepseek'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { AssetService } from '@nekro-nxt/core'
import { ChannelIdSchema } from '@nekro-nxt/contracts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openMigratedCoreDatabase, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  collectVisibleImageResidency,
  SessionImageContext,
  NekroAssetAttachmentStore,
  parseNekroImageAttachmentId,
  stillRequestImage,
} from '../src/session-image-context.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('quote preview context', () => {
  it('labels platform-provided quote text separately from the current utterance', async () => {
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const projection = new SessionImageContext(new Context(), new SessionRegistry(), repository, repository)
      const blocks = await projection.projectMessageParts(
        SessionId('fixture-quote'),
        ChannelIdSchema.parse('chn_QUOTE'),
        [
          { type: 'text', text: '当前发言' },
          {
            type: 'rich',
            adapterKey: 'qq-openclaw',
            kind: 'quote-preview',
            title: '引用消息',
            summary: '原消息未记录，以下为平台提供的引用预览。',
            extension: { items: [{ sender: '虚构成员', text: '引用正文' }] },
          },
        ],
        new Set(),
      )
      expect(blocks[0]).toEqual({ type: 'text', text: '当前发言' })
      const quoted = blocks[1]
      expect(quoted?.type).toBe('text')
      const text = quoted?.type === 'text' ? quoted.text : ''
      expect(text).toContain('收到引用预览（来自平台的引用内容）')
      expect(text).toContain('虚构成员：引用正文')
    } finally {
      database.close()
    }
  })
})

describe('NekroAssetAttachmentStore', () => {
  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', {}],
    ['invalid id type', { attachmentId: 42 }],
    ['foreign id', { attachmentId: '/synthetic/private/image.png' }],
  ])('reports a classified, redacted error for a %s reference', async (_label, input) => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-store-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService: new AssetService(repository, path.join(root, 'assets')),
        requestImageRoot: path.join(root, 'request-images'),
      })
      const expected = {
        name: 'AttachmentError',
        code: 'INVALID_ATTACHMENT_REF',
        message: 'Image attachment reference is missing or invalid.',
      }
      await expect(store.readImage(input)).rejects.toMatchObject(expected)
      await expect(store.readImageRequest(input, { width: 512, height: 512, maxBytes: 1024 })).rejects.toMatchObject(
        expected,
      )
      const controller = new AbortController()
      controller.abort(new Error('fixture cancellation'))
      await expect(
        store.readImageRequest(input, { width: 512, height: 512, maxBytes: 1024 }, controller.signal),
      ).rejects.toThrow('fixture cancellation')
    } finally {
      database.close()
    }
  })

  it('ignores malformed historical images while retaining valid and legacy image references', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-residency-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const assets = new AssetService(repository, path.join(root, 'assets'))
      const { asset } = await assets.prepare({
        bytes: await sharp({ create: { width: 2, height: 2, channels: 3, background: '#4a7' } })
          .png()
          .toBuffer(),
        declaredMediaType: 'image/png',
      })
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService: assets,
        requestImageRoot: path.join(root, 'request-images'),
      })
      const ref = await store.refForAsset(asset, undefined, 'low')
      const malformed: ContentBlock[] = [
        undefined,
        null,
        {},
        { attachmentId: 42 },
        { attachmentId: 'foreign-image' },
      ].map((attachment) => {
        const block = { type: 'image' as const, attachment: ref }
        // Simulate already-persisted or extension-provided content without weakening the public schema.
        Reflect.set(block, 'attachment', attachment)
        return block
      })
      const session = Session.create(SessionId('synthetic-image-residency'))
      const content = [...malformed, { type: 'image' as const, attachment: ref }]
      const messages = [
        {
          ...createUserMessage({
            content: [],
            source: { kind: 'nekro-nxt-channel', admissionId: 'adm_fixture', channelEventIds: [] },
          }),
          content,
        },
      ]
      vi.spyOn(session, 'deriveMessages').mockReturnValue(messages)
      expect(collectVisibleImageResidency({ session }, repository)).toEqual(new Map([[asset.contentDigest, 'low']]))
      content.splice(malformed.length, 1, {
        type: 'image',
        attachment: { ...ref, attachmentId: AttachmentId(asset.id) },
      })
      expect(collectVisibleImageResidency({ session }, repository, 'high')).toEqual(
        new Map([[asset.contentDigest, 'auto']]),
      )
      expect(messages[0]?.content).toEqual(content)
      for (const value of [undefined, null, 42, {}, '', 'foreign-image'])
        expect(parseNekroImageAttachmentId(value)).toBeUndefined()
    } finally {
      database.close()
    }
  })

  it('bounds the encoded pixels of tall historical images even when the saved dimensions are stale', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-history-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const bytes = await sharp({ create: { width: 1077, height: 11982, channels: 3, background: '#4a7' } })
        .png({ compressionLevel: 1 })
        .toBuffer()
      const { asset } = await assetService.prepare({ bytes, declaredMediaType: 'image/png' })
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      // Old history can reference an asset directly, without going through refForAsset on this host.
      const legacy = { attachmentId: AttachmentId(asset.id), mediaType: 'image/png' as const, bytes: bytes.byteLength }
      for (const [width, height] of [
        [90, 1000],
        [11982, 1077],
        [40, 1000],
        [1077, 11982],
      ] as const) {
        const ref = Object.freeze({ ...legacy, width, height })
        // pi-ai budgets total pixels. With accurate dimensions the target is still 614 x 6831.
        const target = { ...requestImageDimensions(width, height, 2048 * 2048), maxBytes: 1024 * 1024 }
        const first = await store.readImageRequest(ref, target)
        const encoded = await sharp(first.data).metadata()
        expect([first.width, first.height]).toEqual([encoded.width, encoded.height])
        expect(first.width).toBeLessThanOrEqual(Math.min(target.width, 2000))
        expect(first.height).toBeLessThanOrEqual(Math.min(target.height, 2000))
        expect(first.attachment).toMatchObject({ attachmentId: asset.contentDigest, width: 1077, height: 11982 })
        if (width === 1077) expect([first.width, first.height]).toEqual([180, 2000])
        if (width === 90) expect(first.variantId).not.toBe(requestImageVariantId(ref, target))
        const repeated = await store.readImageRequest(ref, target)
        expect(repeated.variantId).toBe(first.variantId)
      }
    } finally {
      database.close()
    }
  })

  it('hands provider adapters the content digest so their upload index keeps the record', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-store-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(path.join(root, 'core.sqlite'))
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const data = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#4a7' } })
        .png()
        .toBuffer()
      const { asset } = await assetService.prepare({ bytes: data, declaredMediaType: 'image/png' })
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      const ref = await store.refForAsset(asset, 'cat.png')
      const target = { width: 2048, height: 2048, maxBytes: 8 * 1024 * 1024 }

      const first = await store.readImageRequest(ref, target)
      const second = await store.readImageRequest(ref, target)

      expect(String(ref.attachmentId)).toMatch(/^nxt-asset:/u)
      expect(first.attachment.attachmentId).toBe(asset.contentDigest)
      expect(first.attachment).toMatchObject({ name: 'cat.png', width: 64, height: 48 })
      expect(second.variantId).toBe(first.variantId)
    } finally {
      database.close()
    }
  })

  // DSH reads its whole upload index as empty when one record fails its id checks, so a single nonconforming image
  // makes every later request upload every image again. Run every format and detail through DSH's own store.
  it('lets the DeepSeek upload index reuse every image kind on the next request', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-upload-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(path.join(root, 'core.sqlite'))
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      const image = sharp({ create: { width: 640, height: 480, channels: 3, background: '#4a7' } })
      const sources = [
        { bytes: await image.clone().png().toBuffer(), declaredMediaType: 'image/png' },
        { bytes: await image.clone().jpeg().toBuffer(), declaredMediaType: 'image/jpeg' },
        { bytes: await image.clone().webp().toBuffer(), declaredMediaType: 'image/webp' },
        { bytes: await image.clone().gif().toBuffer(), declaredMediaType: 'image/gif' },
      ] as const
      const target = { width: 2048, height: 2048, maxBytes: 8 * 1024 * 1024 }
      const versions: RequestImageAttachment[] = []
      const blobPaths: string[] = []
      for (const source of sources) {
        const { asset } = await assetService.prepare(source)
        blobPaths.push(assetService.blobPath(asset))
        for (const detail of ['low', 'auto'] as const) {
          versions.push(await store.readImageRequest(await store.refForAsset(asset, undefined, detail), target))
        }
        versions.push(await store.readImageRequest(await store.refForHighDetail(asset), target))
      }

      let uploads = 0
      const fetch = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const file = init?.body instanceof FormData ? init.body.get('file') : null
        if (!(file instanceof File)) throw new Error('The fixture only serves image uploads.')
        uploads += 1
        return Promise.resolve(
          Response.json({
            id: `file-fixture-${uploads}`,
            type: 'file',
            mime_type: file.type,
            size_bytes: file.size,
            created_at: new Date().toISOString(),
            filename: file.name,
          }),
        )
      }
      const connection = { baseURL: 'https://deepseek.invalid', headers: { authorization: 'Bearer fixture' } }
      const policy = {
        expiresAfterSeconds: DEFAULT_FILE_EXPIRY_SECONDS,
        refreshMarginSeconds: DEFAULT_FILE_REFRESH_MARGIN_SECONDS,
        quotaCleanupBatch: DEFAULT_FILE_QUOTA_CLEANUP_BATCH,
      }
      const indexPath = path.join(root, 'files-v3.json')
      const request = async () => {
        const files = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(indexPath), fetch })
        for (const version of versions) await files.ensureUploaded(version, connection, policy)
      }

      await request()
      const firstUploads = uploads
      await request()

      expect(firstUploads).toBe(new Set(versions.map((version) => version.variantId)).size)
      expect(uploads - firstUploads).toBe(0)
      // Metadata reads and uploads must release every source blob before callers can delete it.
      await Promise.all(blobPaths.map((blobPath) => rm(blobPath)))
    } finally {
      database.close()
    }
  })

  it('rejects oversized or changed image blobs before reading their metadata', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-size-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const { asset } = await assetService.prepare({
        bytes: await sharp({ create: { width: 2, height: 2, channels: 3, background: '#4a7' } })
          .png()
          .toBuffer(),
      })
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      await expect(store.refForAsset({ ...asset, byteSize: store.imageLimits.maxImageBytes + 1 })).rejects.toThrow(
        '图片超过 128 MB',
      )
      const blobPath = assetService.blobPath(asset)
      await writeFile(blobPath, 'changed fixture image')
      await expect(store.refForAsset(asset)).rejects.toThrow('图片文件大小与资源记录不一致')
      await rm(blobPath)
    } finally {
      database.close()
    }
  })

  it('reads each picture once for its size and reuses it on later steps', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-size-cache-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const { asset } = await assetService.prepare({
        bytes: await sharp({ create: { width: 3, height: 2, channels: 3, background: '#4a7' } })
          .png()
          .toBuffer(),
      })
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      const first = await store.refForAsset(asset)
      const apng = await store.refForAsset({ ...asset, mediaType: 'image/apng' })
      expect(apng.mediaType).toBe('image/png')
      expect(await store.projectImage({ ...asset, mediaType: 'image/bmp' })).toMatchObject({
        type: 'text',
        text: `[图片 ${asset.id}，暂时无法读取]`,
      })
      await rm(assetService.blobPath(asset))
      expect(await store.projectImage(asset)).toMatchObject({
        type: 'text',
        text: `[图片 ${asset.id}，文件已丢失]`,
      })
      await expect(store.refForAsset(asset, undefined, 'low')).resolves.toMatchObject({
        width: first.width,
        height: first.height,
      })
    } finally {
      database.close()
    }
  })

  it('validates and saves session-only images without granting any channel access', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-image-save-'))
    roots.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const store = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      const pngBytes = new Uint8Array(
        await sharp({ create: { width: 4, height: 3, channels: 3, background: '#3a7' } })
          .png()
          .toBuffer(),
      )
      const gifBytes = new Uint8Array(Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'))
      const channelId = ChannelIdSchema.parse('chn_SESSIONONLY')

      const pngRef = await store.saveImage({ data: pngBytes, mediaType: 'image/png', name: 'nested/sample.png' })
      expect(pngRef).toMatchObject({ mediaType: 'image/png', width: 4, height: 3, name: 'sample.png' })
      const decodedPng = parseNekroImageAttachmentId(pngRef.attachmentId)
      expect(decodedPng).toMatchObject({ detail: 'auto' })
      expect(repository.canAccessAsset(decodedPng!.assetId, channelId)).toBe(false)
      expect((await store.readImage(pngRef)).data).toEqual(pngBytes)

      const gifRef = await store.saveImage({ data: gifBytes, mediaType: 'image/gif', name: 'anim.gif' })
      expect(gifRef).toMatchObject({ mediaType: 'image/gif', width: 1, height: 1, name: 'anim.gif' })
      const decodedGif = parseNekroImageAttachmentId(gifRef.attachmentId)
      expect(repository.canAccessAsset(decodedGif!.assetId, channelId)).toBe(false)

      await expect(store.saveImage({ data: new Uint8Array(), mediaType: 'image/png' })).rejects.toMatchObject({
        name: 'AttachmentError',
        code: 'INVALID_IMAGE',
      })
      await expect(
        store.saveImage({ data: new TextEncoder().encode('not-a-png'), mediaType: 'image/png' }),
      ).rejects.toMatchObject({
        name: 'AttachmentError',
        code: 'INVALID_IMAGE',
      })
      await expect(store.saveImage({ data: pngBytes.subarray(0, 24), mediaType: 'image/png' })).rejects.toMatchObject({
        name: 'AttachmentError',
        code: 'INVALID_IMAGE',
      })
      await expect(store.saveImage({ data: pngBytes, mediaType: 'image/jpeg' })).rejects.toMatchObject({
        name: 'AttachmentError',
        code: 'IMAGE_TYPE_MISMATCH',
      })
      const unsupported: Parameters<typeof store.saveImage>[0] = { data: pngBytes, mediaType: 'image/png' }
      Reflect.set(unsupported, 'mediaType', 'image/svg+xml')
      await expect(store.saveImage(unsupported)).rejects.toMatchObject({
        name: 'AttachmentError',
        code: 'UNSUPPORTED_IMAGE_TYPE',
      })
    } finally {
      database.close()
    }
  })
})

describe('request images', () => {
  const version = (data: Uint8Array, mediaType: RequestImageAttachment['mediaType']): RequestImageAttachment => ({
    variantId: ImageVariantId('variant-fixture'),
    attachment: {
      attachmentId: AttachmentId('attachment-fixture'),
      mediaType,
      bytes: data.byteLength,
      width: 8,
      height: 8,
    },
    data,
    mediaType,
    bytes: data.byteLength,
    width: 8,
    height: 8,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: false,
  })
  const pixels = (format: 'gif' | 'png') => {
    const image = sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } })
    return (format === 'gif' ? image.gif() : image.png()).toBuffer()
  }

  it('sends a GIF as a still first frame under its own variant', async () => {
    const still = await stillRequestImage(version(new Uint8Array(await pixels('gif')), 'image/gif'), {
      width: 1024,
      height: 1024,
      maxBytes: 1024 * 1024,
    })
    expect(still).toMatchObject({
      mediaType: 'image/png',
      width: 8,
      height: 8,
      variantId: `sha256:${createHash('sha256').update('variant-fixture:still-png').digest('hex')}`,
    })
    expect((await sharp(still.data).metadata()).format).toBe('png')
    expect(still.bytes).toBe(still.data.byteLength)
  })

  it('leaves formats every route accepts unchanged', async () => {
    const png = version(new Uint8Array(await pixels('png')), 'image/png')
    expect(await stillRequestImage(png, { width: 1024, height: 1024, maxBytes: 1024 })).toBe(png)
  })
})
