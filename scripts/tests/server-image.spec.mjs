import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { assertServerImageIndex, serverArchitectureImage } from '../lib/server-image.mjs'

const digest = `sha256:${'a'.repeat(64)}`
const entry = (architecture, os = 'linux') => ({
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  digest: `sha256:${'b'.repeat(64)}`,
  platform: { os, architecture },
})
const index = (manifests) => ({ mediaType: 'application/vnd.oci.image.index.v1+json', digest, manifests })

test('a published Server image is an index carrying every Linux architecture', () => {
  assert.equal(assertServerImageIndex(index([entry('amd64'), entry('arm64')]), 'image'), digest)
  // Attestation entries carry an unknown platform and are not architectures.
  assert.equal(
    assertServerImageIndex(index([entry('amd64'), entry('arm64'), entry('unknown', 'unknown')]), 'image'),
    digest,
  )
  assert.equal(
    assertServerImageIndex(
      {
        ...index([entry('amd64'), entry('arm64')]),
        mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
      },
      'image',
    ),
    digest,
  )
})

test('a single-architecture or incomplete Server image is refused', () => {
  assert.throws(() => assertServerImageIndex(index([entry('amd64')]), 'image'), /缺少架构：arm64/u)
  assert.throws(() => assertServerImageIndex(index([entry('arm64', 'windows'), entry('amd64')]), 'image'), /arm64/u)
  assert.throws(
    () => assertServerImageIndex({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest }, 'image'),
    /不是多架构镜像/u,
  )
  assert.throws(() =>
    assertServerImageIndex({ ...index([entry('amd64'), entry('arm64')]), digest: 'sha256:1' }, 'image'),
  )
})

test('per-architecture candidates are named after the merged image', () => {
  assert.equal(
    serverArchitectureImage('ghcr.io/nekroai/nekro-nxt:preview-abc', 'arm64'),
    'ghcr.io/nekroai/nekro-nxt:preview-abc-arm64',
  )
})

test('the container enables the Node proxy only on request and always bypasses loopback', (t) => {
  const entrypoint = readFileSync(new URL('../../docker/entrypoint.sh', import.meta.url), 'utf8').replaceAll(
    '\r\n',
    '\n',
  )
  const run = (env) =>
    spawnSync('sh', ['-s', '--', 'env'], {
      // Exercise the unprivileged entrypoint path even when the test runner is root.
      input: `id() { echo 10001; }\n${entrypoint}`,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], ...env },
    })
  const direct = run({})
  if (process.platform === 'win32' && direct.error && 'code' in direct.error && direct.error.code === 'ENOENT') {
    return t.skip('No POSIX shell available')
  }
  assert.equal(direct.status, 0, direct.stderr)
  assert.doesNotMatch(direct.stdout, /^NODE_USE_ENV_PROXY=/mu)
  const proxy = 'http://proxy.example.test:7890'
  for (const settings of [
    { HTTPS_PROXY: proxy, NO_PROXY: 'model.example.test' },
    { http_proxy: proxy, no_proxy: 'model.example.test' },
  ]) {
    const result = run(settings)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^NODE_USE_ENV_PROXY=1$/mu)
    assert.match(result.stdout, /^NO_PROXY=localhost,127\.0\.0\.1,\[::1\],model\.example\.test$/mu)
    assert.match(result.stdout, /^no_proxy=localhost,127\.0\.0\.1,\[::1\],model\.example\.test$/mu)
  }
})
