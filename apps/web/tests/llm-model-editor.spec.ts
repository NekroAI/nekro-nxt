import { describe, expect, it } from 'vitest'
import {
  appendModels,
  emptyModelRow,
  enrichRows,
  matchesModelQuery,
  formatTokenCount,
  modelPayload,
  modelRowFromModel,
  modelRowsError,
  modelsById,
  modelsToAdd,
  thinkingLevelsSummary,
  visibleModelRowsIssue,
} from '../src/llm-model-editor.js'

describe('model list editor', () => {
  it('orders display copies by id without changing the stored model order', () => {
    const models = [{ id: 'zeta-1' }, { id: 'alpha-10' }, { id: 'Alpha-2' }, { id: 'beta' }]
    expect(modelsById(models).map((model) => model.id)).toEqual(['Alpha-2', 'alpha-10', 'beta', 'zeta-1'])
    expect(models[0]?.id).toBe('zeta-1')
  })
  it('round-trips a vision model and states text-only models explicitly', () => {
    const vision = modelRowFromModel({
      id: 'synthetic-flash',
      name: 'Synthetic Flash',
      contextWindow: 1_000_000,
      inputModalities: ['text', 'image'],
    })
    const text = modelRowFromModel({ id: 'synthetic-pro', name: 'synthetic-pro' })
    expect(vision).toMatchObject({ name: 'Synthetic Flash', contextWindow: '1000000', image: true })
    expect(text).toMatchObject({ name: '', image: false })
    expect(modelPayload([vision, text])).toEqual([
      { id: 'synthetic-flash', name: 'Synthetic Flash', contextWindow: 1_000_000, inputModalities: ['text', 'image'] },
      { id: 'synthetic-pro', inputModalities: ['text'] },
    ])
  })

  it('explains invalid rows before saving', () => {
    expect(modelRowsError([])).toBe('请至少添加一个模型。')
    expect(modelRowsError([emptyModelRow()])).toBe('模型 ID 不能为空。')
    const row = modelRowFromModel({ id: 'same' })
    expect(modelRowsError([row, { ...row, key: 'other' }])).toBe('模型 ID same 重复。')
    expect(modelRowsError([{ ...row, contextWindow: '12.5' }])).toContain('正整数')
    expect(modelRowsError([row])).toBeUndefined()
  })

  it('waits for an edit or a save attempt before complaining about a blank row', () => {
    const listed = modelRowFromModel({ id: 'listed' })
    const blank = emptyModelRow()
    const quiet = { revealAll: false, listTouched: false }
    expect(visibleModelRowsIssue([listed, blank], new Set(), quiet)).toBeUndefined()
    expect(visibleModelRowsIssue([], new Set(), quiet)).toBeUndefined()
    expect(visibleModelRowsIssue([listed, blank], new Set([blank.key]), quiet)).toEqual({
      message: '模型 ID 不能为空。',
      key: blank.key,
    })
    expect(visibleModelRowsIssue([listed, blank], new Set(), { ...quiet, revealAll: true })).toEqual({
      message: '模型 ID 不能为空。',
      key: blank.key,
    })
    expect(visibleModelRowsIssue([], new Set(), { ...quiet, listTouched: true })).toEqual({
      message: '请至少添加一个模型。',
    })
    expect(visibleModelRowsIssue([listed, { ...listed, key: 'other' }], new Set(), quiet)).toEqual({
      message: '模型 ID listed 重复。',
      key: 'other',
    })
  })

  it('offers only discovered models that are not already listed', () => {
    const rows = [modelRowFromModel({ id: 'listed' })]
    expect(modelsToAdd(rows, [{ id: 'listed' }, { id: 'new-model', inputModalities: ['text', 'image'] }])).toEqual([
      { id: 'new-model', inputModalities: ['text', 'image'] },
    ])
  })

  it('offers a model the provider lists twice only once', () => {
    expect(modelsToAdd([], [{ id: 'twice' }, { id: 'once' }, { id: 'twice', name: 'Twice' }])).toEqual([
      { id: 'twice' },
      { id: 'once' },
    ])
  })

  it('matches every word of a search against the id or display name', () => {
    expect(matchesModelQuery('', 'synthetic-flash')).toBe(true)
    expect(matchesModelQuery('FLASH', 'synthetic-flash')).toBe(true)
    expect(matchesModelQuery('synthetic 快速', 'synthetic-flash', '快速模型')).toBe(true)
    expect(matchesModelQuery('synthetic pro', 'synthetic-flash')).toBe(false)
  })

  it('appends picked models and counts the ones already listed', () => {
    const listed = modelRowFromModel({ id: 'listed' })
    const result = appendModels([listed], [{ id: 'listed' }, { id: 'fresh', contextWindow: 8192 }])
    expect(result.added).toBe(1)
    expect(result.skipped).toBe(1)
    expect(result.rows.map((row) => row.id)).toEqual(['listed', 'fresh'])
    expect(result.rows[1]).toMatchObject({ contextWindow: '8192' })
  })

  it('round-trips thinking levels and states every chosen level wire value', () => {
    const row = modelRowFromModel({
      id: 'sample-gateway',
      reasoningEfforts: ['high', 'off', 'low'],
      reasoningEffortValues: { low: 'think-lite', off: 'disabled' },
    })
    expect(row).toMatchObject({
      reasoningEfforts: ['off', 'low', 'high'],
      reasoningEffortValues: { low: 'think-lite', off: 'disabled' },
    })
    expect(thinkingLevelsSummary(row.reasoningEfforts)).toBe('关闭 · 低 · 高')
    expect(thinkingLevelsSummary(undefined)).toBe('未设置')
    // A cleared field goes back to the default: the level's own id, and nothing for 关闭.
    const cleared = { ...row, reasoningEffortValues: { low: ' ', off: '' } }
    expect(modelPayload([cleared])[0]).toMatchObject({
      reasoningEfforts: ['off', 'low', 'high'],
      reasoningEffortValues: { off: null, low: 'low', high: 'high' },
    })
    expect(modelPayload([{ ...row, reasoningEfforts: undefined }])[0]).not.toHaveProperty('reasoningEfforts')
  })

  it('refuses a model whose only thinking level is 关闭', () => {
    const row = modelRowFromModel({ id: 'sample-gateway', reasoningEfforts: ['off'] })
    expect(modelRowsError([row])).toBe('模型 sample-gateway 的思考档位至少选一个关闭以外的档位。')
  })

  it('fills thinking levels from discovery only when the row has none', () => {
    const manual = modelRowFromModel({
      id: 'manual',
      reasoningEfforts: ['low'],
      reasoningEffortValues: { low: 'lite' },
    })
    const empty = modelRowFromModel({ id: 'empty' })
    const discovered = [
      { id: 'manual', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'empty', reasoningEfforts: ['medium', 'low'] },
    ]
    const [kept, filled] = enrichRows([manual, empty], discovered)
    expect(kept).toMatchObject({ reasoningEfforts: ['low'], reasoningEffortValues: { low: 'lite' } })
    expect(filled?.reasoningEfforts).toEqual(['low', 'medium'])
  })

  it('reads token counts the way people say them', () => {
    expect(formatTokenCount(1_000_000)).toBe('100 万')
    expect(formatTokenCount('262144')).toBe('26.2 万')
    expect(formatTokenCount(8192)).toBe('8,192')
    expect(formatTokenCount('')).toBe('')
    expect(formatTokenCount('abc')).toBe('')
  })
})
