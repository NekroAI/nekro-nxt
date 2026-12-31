import { ChevronRight, Plus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  Checkbox,
  DataTable,
  Field,
  IconButton,
  Input,
  Popover,
  Pressable,
  SearchField,
  Switch,
  ToggleChip,
  toast,
  type Column,
} from './ui-kit/index.js'
import styles from './llm-settings.module.css'
import { sortThinkingLevels, THINKING_LEVEL_IDS, thinkingLevelName } from './thinking-levels.js'

export interface EditableModel {
  readonly id: string
  readonly name?: string | undefined
  readonly contextWindow?: number | undefined
  readonly maxTokens?: number | undefined
  readonly inputModalities?: ('text' | 'image')[] | undefined
  /** Thinking levels the model offers, least to most. */
  readonly reasoningEfforts?: string[] | undefined
  /** Wire value per level; a level left out sends its own id, and `off` sends nothing. */
  readonly reasoningEffortValues?: Record<string, string | null> | undefined
}

/** One editable model row; numeric fields stay as typed text until the row is submitted. */
export interface ModelRow {
  readonly key: string
  /** Stable while editing so typing into the id field never moves its row. */
  readonly initialId: string
  readonly id: string
  readonly name: string
  readonly contextWindow: string
  readonly maxTokens: string
  readonly image: boolean
  readonly reasoningEfforts?: readonly string[] | undefined
  /** Wire values as typed, by level; empty means the default. Kept while a level is unchecked. */
  readonly reasoningEffortValues?: Readonly<Record<string, string>> | undefined
}

/** What a level sends when its value is left empty: its own id, and nothing for `off`. */
const defaultEffortValue = (level: string): string | null => (level === 'off' ? null : level)

/** Stored wire values as the editor shows them; a value equal to the default shows as empty. */
const typedEffortValues = (values: Readonly<Record<string, string | null>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(values).flatMap(([level, value]) =>
      value === null || value === defaultEffortValue(level) ? [] : [[level, value]],
    ),
  )

/** Whether the row offers only 关闭, which is no thinking choice at all. */
const offOnly = (row: ModelRow): boolean =>
  (row.reasoningEfforts?.length ?? 0) > 0 && row.reasoningEfforts?.every((level) => level === 'off') === true

const OFF_ONLY_ERROR = '至少选一个关闭以外的档位'

let nextRowKey = 0
const rowKey = (): string => `model-row-${(nextRowKey += 1)}`

export const modelRowFromModel = (model: EditableModel): ModelRow => ({
  key: rowKey(),
  initialId: model.id,
  id: model.id,
  name: model.name && model.name !== model.id ? model.name : '',
  contextWindow: model.contextWindow === undefined ? '' : String(model.contextWindow),
  maxTokens: model.maxTokens === undefined ? '' : String(model.maxTokens),
  image: model.inputModalities?.includes('image') === true,
  ...(model.reasoningEfforts?.length ? { reasoningEfforts: sortThinkingLevels(model.reasoningEfforts) } : {}),
  ...(model.reasoningEffortValues ? { reasoningEffortValues: typedEffortValues(model.reasoningEffortValues) } : {}),
})

export const emptyModelRow = (): ModelRow => ({
  key: rowKey(),
  initialId: '',
  id: '',
  name: '',
  contextWindow: '',
  maxTokens: '',
  image: false,
})

const positiveInteger = (value: string): number | undefined | null => {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

interface ModelRowsIssue {
  readonly message: string
  readonly key?: string
}

/** Keep the row key so even an error in a collapsed or filtered model can be found again. */
const modelRowsIssue = (rows: readonly ModelRow[]): ModelRowsIssue | undefined => {
  if (rows.length === 0) return { message: '请至少添加一个模型。' }
  const blank = rows.find((row) => !row.id.trim())
  if (blank) return { message: '模型 ID 不能为空。', key: blank.key }
  const seen = new Set<string>()
  for (const row of rows) {
    const id = row.id.trim()
    if (seen.has(id)) return { message: `模型 ID ${id} 重复。`, key: row.key }
    seen.add(id)
  }
  const invalid = rows.find(
    (row) => positiveInteger(row.contextWindow) === null || positiveInteger(row.maxTokens) === null,
  )
  if (invalid) return { message: `模型 ${invalid.id.trim()} 的上下文长度和最大输出需要填写正整数。`, key: invalid.key }
  const thinking = rows.find(offOnly)
  if (thinking) return { message: `模型 ${thinking.id.trim()} 的思考档位${OFF_ONLY_ERROR}。`, key: thinking.key }
  return undefined
}

export const modelRowsError = (rows: readonly ModelRow[]): string | undefined => modelRowsIssue(rows)?.message

/**
 * Submitted model entries; the image switch always states the modalities explicitly, and every chosen thinking level
 * states its wire value, so clearing a field really returns it to the default.
 */
export const modelPayload = (rows: readonly ModelRow[]): EditableModel[] =>
  rows.map((row) => {
    const contextWindow = positiveInteger(row.contextWindow)
    const maxTokens = positiveInteger(row.maxTokens)
    const levels = sortThinkingLevels(row.reasoningEfforts ?? [])
    return {
      id: row.id.trim(),
      ...(row.name.trim() ? { name: row.name.trim() } : {}),
      ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
      ...(typeof maxTokens === 'number' ? { maxTokens } : {}),
      inputModalities: row.image ? ['text', 'image'] : ['text'],
      ...(levels.length > 0
        ? {
            reasoningEfforts: levels,
            reasoningEffortValues: Object.fromEntries(
              levels.map((level) => [level, row.reasoningEffortValues?.[level]?.trim() || defaultEffortValue(level)]),
            ),
          }
        : {}),
    }
  })

/**
 * Listed models the discovery describes better: thinking levels the row lacks, and a context length left empty.
 * What the person set in the table is kept.
 */
export const enrichRows = (rows: readonly ModelRow[], discovered: readonly EditableModel[]): ModelRow[] =>
  rows.map((row) => {
    const found = discovered.find((model) => model.id === row.id.trim())
    if (!found) return row
    return {
      ...row,
      ...(!row.reasoningEfforts?.length && found.reasoningEfforts?.length
        ? {
            reasoningEfforts: sortThinkingLevels(found.reasoningEfforts),
            reasoningEffortValues: typedEffortValues(found.reasoningEffortValues ?? {}),
          }
        : {}),
      ...(!row.contextWindow && found.contextWindow !== undefined
        ? { contextWindow: String(found.contextWindow) }
        : {}),
    }
  })

/** Discovered models not yet in the list, in discovery order; an id the provider repeats is offered once. */
export const modelsToAdd = (rows: readonly ModelRow[], discovered: readonly EditableModel[]): EditableModel[] => {
  const seen = new Set(rows.map((row) => row.id.trim()))
  return discovered.filter((model) => {
    if (seen.has(model.id)) return false
    seen.add(model.id)
    return true
  })
}

const idOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Sort copies for display, preserving the provider's stored order and chosen defaults. */
export const modelsById = <T extends { readonly id: string }>(models: readonly T[]): T[] =>
  [...models].sort((left, right) => idOrder.compare(left.id, right.id))

/** Whether a model id or display name contains every space-separated word of the query, ignoring case. */
export const matchesModelQuery = (query: string, id: string, name?: string): boolean => {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  if (words.length === 0) return true
  const text = `${id} ${name ?? ''}`.toLowerCase()
  return words.every((word) => text.includes(word))
}

/** Rows with the chosen models appended; models whose id is already listed are skipped and counted. */
export const appendModels = (
  rows: readonly ModelRow[],
  models: readonly EditableModel[],
): { readonly rows: readonly ModelRow[]; readonly added: number; readonly skipped: number } => {
  const fresh = modelsToAdd(rows, models)
  return {
    rows: [...rows, ...fresh.map(modelRowFromModel)],
    added: fresh.length,
    skipped: models.length - fresh.length,
  }
}

/** Lists of this size also offer bulk selection. */
export const BULK_TOOLS_FROM = 10
/** Most matches drawn at once; long catalogs ask for a narrower search instead. */
export const SHOWN_MATCHES = 200
const NARROW_HINT = `只显示前 ${SHOWN_MATCHES} 个，输入关键词缩小范围。`

/** Token counts the way people read them: 1000000 → 100 万, 8192 → 8,192. */
export const formatTokenCount = (value: number | string | undefined): string => {
  const count = typeof value === 'string' ? Number(value.trim()) : value
  if (count === undefined || !Number.isFinite(count) || count <= 0) return ''
  if (count >= 10_000) {
    const tenThousands = count / 10_000
    return `${Number.isInteger(tenThousands) ? tenThousands : tenThousands.toFixed(1)} 万`
  }
  return count.toLocaleString('zh-CN')
}

const label = (row: ModelRow): string => row.id.trim() || '新模型'

/**
 * The error worth showing right now. Rows the user has not touched yet (for example the blank row "添加模型" just
 * appended) only count once the form was submitted, so adding a row never greets the user with a complaint.
 */
export const visibleModelRowsIssue = (
  rows: readonly ModelRow[],
  touched: ReadonlySet<string>,
  options: { readonly revealAll: boolean; readonly listTouched: boolean },
): ModelRowsIssue | undefined => {
  if (options.revealAll) return modelRowsIssue(rows)
  if (rows.length === 0) return options.listTouched ? modelRowsIssue(rows) : undefined
  const relevant = rows.filter((row) => touched.has(row.key) || row.id.trim() !== '')
  return relevant.length > 0 ? modelRowsIssue(relevant) : undefined
}

/** The chosen levels by name, least to most, or 未设置 when the model declares none (it then follows its catalog). */
export const thinkingLevelsSummary = (levels: readonly string[] | undefined): string =>
  levels?.length ? sortThinkingLevels(levels).map(thinkingLevelName).join(' · ') : '未设置'

/**
 * The thinking levels one model offers, edited in a popover: a checkbox per level and the value sent upstream for it.
 * Edits apply to the row as they are made; the levels DSH knows are always listed, plus any other level the row has.
 */
function ThinkingLevelsCell({
  row,
  disabled,
  onChange,
}: {
  readonly row: ModelRow
  readonly disabled: boolean
  readonly onChange: (patch: Pick<ModelRow, 'reasoningEfforts' | 'reasoningEffortValues'>) => void
}): ReactNode {
  const chosen = row.reasoningEfforts ?? []
  const values = row.reasoningEffortValues ?? {}
  const levels = sortThinkingLevels([...THINKING_LEVEL_IDS, ...chosen])
  const summary = thinkingLevelsSummary(chosen)
  const toggle = (level: string, on: boolean): void => {
    const next = sortThinkingLevels(on ? [...chosen, level] : chosen.filter((candidate) => candidate !== level))
    onChange({ reasoningEfforts: next.length > 0 ? next : undefined, reasoningEffortValues: values })
  }
  return (
    <Popover
      label={`${label(row)}的思考档位`}
      align="start"
      trigger={
        <Button
          size="small"
          variant="ghost"
          className={styles.effortTrigger}
          disabled={disabled}
          aria-label={`${label(row)}的思考档位：${summary}`}
          title={summary}
        >
          <span className={styles.effortSummary}>{summary}</span>
        </Button>
      }
    >
      <div className={styles.effortEditor}>
        <div className={styles.effortRow}>
          <span className={styles.effortHead}>档位</span>
          <span className={styles.effortHead}>上游参数值</span>
        </div>
        {levels.map((level) => {
          const on = chosen.includes(level)
          const name = thinkingLevelName(level)
          return (
            <div key={level} className={styles.effortRow}>
              <label className={styles.effortLevel}>
                <Checkbox label={name} checked={on} disabled={disabled} onChange={(next) => toggle(level, next)} />
                <span>{name}</span>
              </label>
              <Input
                aria-label={`${name}的上游参数值`}
                value={values[level] ?? ''}
                placeholder={level === 'off' ? '不发送' : level}
                spellCheck={false}
                disabled={disabled || !on}
                onChange={(event) =>
                  onChange({
                    reasoningEfforts: chosen,
                    reasoningEffortValues: { ...values, [level]: event.target.value },
                  })
                }
              />
            </div>
          )
        })}
        <p className={styles.muted}>留空时发送档位名。</p>
        {offOnly(row) ? (
          <p className={styles.fieldError} role="alert">
            {OFF_ONLY_ERROR}
          </p>
        ) : null}
      </div>
    </Popover>
  )
}

const notifyAdded = (added: number, skipped: number): void => {
  const skippedText = skipped > 0 ? `，跳过 ${skipped} 个已在列表中的模型` : ''
  toast(`已加入 ${added} 个模型${skippedText}，保存后生效。`, { group: 'llm-model-add' })
}

/**
 * Discovered models the list does not have yet. Nothing is added until the person picks: chips toggle a selection that
 * survives a new search, and "全部加入" takes every current match. Only the first matches are drawn.
 */
function ModelCandidates({
  rows,
  addable,
  disabled,
  onChange,
  onPickedChange,
}: {
  readonly rows: readonly ModelRow[]
  readonly addable: readonly EditableModel[]
  readonly disabled: boolean
  readonly onChange: (rows: readonly ModelRow[]) => void
  readonly onPickedChange?: ((models: readonly EditableModel[]) => void) | undefined
}): ReactNode {
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set())
  const matches = useMemo(
    () => addable.filter((model) => matchesModelQuery(query, model.id, model.name)),
    [addable, query],
  )
  // Picks the list gained in the meantime, or a refresh no longer offers, drop out of the selection.
  const selected = addable.filter((model) => chosen.has(model.id))
  const selectedKey = selected.map((model) => model.id).join('\n')
  // The form saves picks nobody moved into the list yet, so it has to know them.
  useEffect(() => {
    onPickedChange?.(selected)
  }, [selectedKey])
  useEffect(() => () => onPickedChange?.([]), [])
  const add = (models: readonly EditableModel[]): void => {
    const next = appendModels(rows, models)
    onChange(next.rows)
    setChosen(new Set())
    notifyAdded(next.added, next.skipped)
  }
  const toggle = (id: string, on: boolean): void => {
    const next = new Set(chosen)
    if (on) next.add(id)
    else next.delete(id)
    setChosen(next)
  }
  return (
    <div className={styles.discovered}>
      <div className={styles.discoveredHead}>
        <span>供应商提供、尚未加入的模型（{addable.length}）</span>
      </div>
      <div className={styles.listTools}>
        <SearchField value={query} onChange={setQuery} label="搜索可加入的模型" placeholder="搜索模型 ID 或名称" />
        <div className={styles.listActions}>
          {selected.length > 0 ? (
            <Button size="small" variant="ghost" disabled={disabled} onClick={() => setChosen(new Set())}>
              取消选择
            </Button>
          ) : null}
          <Button size="small" disabled={disabled || selected.length === 0} onClick={() => add(selected)}>
            加入所选（{selected.length}）
          </Button>
          <Button
            size="small"
            disabled={disabled || matches.length === 0}
            onClick={() => {
              add(matches)
              setQuery('')
            }}
          >
            全部加入（{matches.length}）
          </Button>
        </div>
      </div>
      {matches.length === 0 ? (
        <p className={styles.muted}>没有匹配的模型</p>
      ) : (
        <div className={styles.chipList} role="group" aria-label="可加入的模型">
          {matches.slice(0, SHOWN_MATCHES).map((model) => (
            <ToggleChip
              key={model.id}
              pressed={chosen.has(model.id)}
              onPressedChange={(on) => {
                if (!disabled) toggle(model.id, on)
              }}
            >
              {model.id}
              {model.name && model.name !== model.id ? ` · ${model.name}` : ''}
              {model.inputModalities?.includes('image') ? ' · 视觉' : ''}
            </ToggleChip>
          ))}
        </div>
      )}
      {matches.length > SHOWN_MATCHES ? <p className={styles.muted}>{NARROW_HINT}</p> : null}
    </div>
  )
}

/** A collapsed card reports the draft values, including edits that have not been saved yet. */
function ModelToggle({
  row,
  open,
  onToggle,
}: {
  readonly row: ModelRow
  readonly open: boolean
  readonly onToggle: () => void
}): ReactNode {
  const id = label(row)
  const name = row.name.trim() === id ? '' : row.name.trim()
  const title = name ? `${id} · ${name}` : id
  const count = positiveInteger(row.contextWindow)
  const context = count === null ? '待修正' : formatTokenCount(count) || '默认'
  const levels = thinkingLevelsSummary(row.reasoningEfforts)
  const summaryId = `${row.key}-summary`
  return (
    <Pressable
      className={styles.modelToggle}
      aria-expanded={open}
      aria-controls={open ? row.key : undefined}
      aria-describedby={open ? undefined : summaryId}
      aria-label={`${open ? '收起' : '展开'}模型 ${title}`}
      title={title}
      onClick={onToggle}
    >
      <ChevronRight size={16} aria-hidden="true" className={styles.chevron} data-open={open} />
      <span className={styles.modelTitle}>
        <span>{id}</span>
        {name ? <span className={styles.modelName}>{name}</span> : null}
      </span>
      {!open ? (
        <span className={styles.modelSummary} id={summaryId}>
          <span>
            上下文 <strong>{context}</strong>
          </span>
          <span title={levels}>
            思考 <strong>{levels}</strong>
          </span>
          <span>
            视觉 <strong data-enabled={row.image}>{row.image ? '开' : '关'}</strong>
          </span>
        </span>
      ) : null}
    </Pressable>
  )
}

function ModelFields({
  row,
  disabled,
  idRef,
  onBlur,
  onChange,
}: {
  readonly row: ModelRow
  readonly disabled: boolean
  readonly idRef: (input: HTMLInputElement | null) => void
  readonly onBlur: () => void
  readonly onChange: (patch: Partial<Omit<ModelRow, 'key'>>) => void
}): ReactNode {
  return (
    <div className={styles.modelFields} id={row.key}>
      <Field label="模型 ID">
        <Input
          ref={idRef}
          value={row.id}
          disabled={disabled}
          spellCheck={false}
          placeholder="例如 deepseek-flash"
          onBlur={onBlur}
          onChange={(event) => onChange({ id: event.target.value })}
        />
      </Field>
      <Field label="显示名">
        <Input
          aria-label={`${label(row)}的显示名`}
          value={row.name}
          title={row.name || undefined}
          disabled={disabled}
          placeholder="可选"
          onChange={(event) => onChange({ name: event.target.value })}
        />
      </Field>
      <Field
        label={
          <>
            上下文长度
            <span className={styles.numberHint} aria-hidden="true">
              {formatTokenCount(row.contextWindow)}
            </span>
          </>
        }
      >
        <Input
          aria-label={`${label(row)}的上下文长度`}
          inputMode="numeric"
          value={row.contextWindow}
          disabled={disabled}
          placeholder="默认"
          onChange={(event) => onChange({ contextWindow: event.target.value })}
        />
      </Field>
      <Field label="最大输出">
        <Input
          aria-label={`${label(row)}的最大输出`}
          inputMode="numeric"
          value={row.maxTokens}
          disabled={disabled}
          placeholder="默认"
          onChange={(event) => onChange({ maxTokens: event.target.value })}
        />
      </Field>
      <div className={styles.modelSetting}>
        <span>思考档位</span>
        <ThinkingLevelsCell row={row} disabled={disabled} onChange={onChange} />
      </div>
      <div className={styles.modelSetting}>
        <span>视觉</span>
        <Switch
          label={`${label(row)}支持图片输入`}
          checked={row.image}
          disabled={disabled}
          onCheckedChange={(image) => onChange({ image })}
        />
      </div>
    </div>
  )
}

/**
 * Editable model catalog. Expansion follows each row through id edits and searches, independently of bulk selection.
 * Edits and bulk deletes only take effect when the provider is saved.
 */
export function ModelListEditor({
  rows,
  onChange,
  discovered,
  disabled = false,
  validate,
  revealErrors = false,
  onPickedChange,
}: {
  readonly rows: readonly ModelRow[]
  readonly onChange: (rows: readonly ModelRow[]) => void
  readonly discovered: readonly EditableModel[]
  readonly disabled?: boolean
  /** Whether the rows are checked at all (an untouched catalog that will not be submitted is not). */
  readonly validate: boolean
  /** True once the user tried to save: every row counts, touched or not. */
  readonly revealErrors?: boolean
  /** Discovered models picked but not added to the list yet; saving adds them too. */
  readonly onPickedChange?: (models: readonly EditableModel[]) => void
}): ReactNode {
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set())
  const [listTouched, setListTouched] = useState(false)
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const focusRow = useRef<string | null>(null)
  // Keep edits, new rows and validation targets in view until the next search.
  const [pinned, setPinned] = useState<ReadonlySet<string>>(() => new Set())
  const reveal = (key: string): void => {
    focusRow.current = key
    setPinned(new Set([...pinned, key]))
    setExpanded(new Set([...expanded, key]))
  }
  const toggle = (key: string): void => {
    const next = new Set(expanded)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setExpanded(next)
  }
  const touch = (key: string): void => {
    if (!touched.has(key)) setTouched(new Set([...touched, key]))
  }
  const update = (key: string, patch: Partial<Omit<ModelRow, 'key'>>): void => {
    touch(key)
    if (query && !pinned.has(key)) setPinned(new Set([...pinned, key]))
    onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)))
  }
  const issue = validate ? visibleModelRowsIssue(rows, touched, { revealAll: revealErrors, listTouched }) : undefined
  const catalog = useMemo(() => modelsById(discovered), [discovered])
  const addable = useMemo(() => modelsToAdd(rows, catalog), [rows, catalog])
  const bulk = rows.length >= BULK_TOOLS_FROM
  const ordered = useMemo(
    () =>
      [...rows].sort((a, b) =>
        a.initialId && b.initialId
          ? idOrder.compare(a.initialId, b.initialId)
          : Number(!a.initialId) - Number(!b.initialId),
      ),
    [rows],
  )
  const matches = query
    ? ordered.filter((row) => pinned.has(row.key) || matchesModelQuery(query, row.id, row.name))
    : ordered
  const shown = matches.filter((row, index) => index < SHOWN_MATCHES || pinned.has(row.key))
  const selected = rows.filter((row) => chosen.has(row.key))
  const matchesSelected = matches.filter((row) => chosen.has(row.key)).length
  const search = (next: string): void => {
    setQuery(next)
    setPinned(new Set())
  }
  const select = (keys: readonly string[], on: boolean): void => {
    const next = new Set(chosen)
    for (const key of keys) {
      if (on) next.add(key)
      else next.delete(key)
    }
    setChosen(next)
  }
  const removeSelected = (): void => {
    setListTouched(true)
    setChosen(new Set())
    onChange(rows.filter((row) => !chosen.has(row.key)))
    toast(`已删除 ${selected.length} 个模型，保存后生效。`, { group: 'llm-model-remove' })
  }
  return (
    <div className={styles.modelEditor}>
      {rows.length > 1 || query || selected.length ? (
        <div className={styles.listTools}>
          <SearchField value={query} onChange={search} label="搜索模型列表" placeholder="搜索模型 ID 或名称" />
          {bulk ? (
            <label className={styles.selectAll}>
              <Checkbox
                label="选择全部匹配的模型"
                checked={matches.length > 0 && matchesSelected === matches.length}
                mixed={matchesSelected > 0 && matchesSelected < matches.length}
                disabled={disabled || matches.length === 0}
                onChange={(on) =>
                  select(
                    matches.map((row) => row.key),
                    on,
                  )
                }
              />
              全选匹配项
            </label>
          ) : null}
          {selected.length > 0 ? (
            <div className={styles.listActions}>
              <span className={styles.muted}>已选 {selected.length} 个</span>
              <Button size="small" variant="ghost" disabled={disabled} onClick={() => setChosen(new Set())}>
                取消选择
              </Button>
              <Button
                size="small"
                variant="danger"
                icon={<Trash2 size={14} aria-hidden="true" />}
                disabled={disabled}
                onClick={removeSelected}
              >
                删除所选
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className={styles.modelCatalog} role="group" aria-label="模型列表">
        {shown.length > 0 ? (
          <ul className={styles.modelList}>
            {shown.map((row) => {
              const open = expanded.has(row.key)
              return (
                <li key={row.key} className={styles.modelCard}>
                  <div className={styles.modelHead}>
                    {bulk ? (
                      <Checkbox
                        label={`选择模型 ${label(row)}`}
                        checked={chosen.has(row.key)}
                        disabled={disabled}
                        onChange={(on) => select([row.key], on)}
                      />
                    ) : null}
                    <ModelToggle row={row} open={open} onToggle={() => toggle(row.key)} />
                    <IconButton
                      label={`删除模型 ${label(row)}`}
                      size="small"
                      disabled={disabled}
                      onClick={() => {
                        setListTouched(true)
                        onChange(rows.filter((candidate) => candidate.key !== row.key))
                      }}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                  {open ? (
                    <ModelFields
                      row={row}
                      disabled={disabled}
                      idRef={(input) => {
                        if (input && focusRow.current === row.key) {
                          focusRow.current = null
                          input.focus({ preventScroll: true })
                          input.scrollIntoView({ block: 'center' })
                        }
                      }}
                      onBlur={() => touch(row.key)}
                      onChange={(patch) => update(row.key, patch)}
                    />
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className={styles.modelEmpty}>{rows.length === 0 ? '还没有模型' : '没有匹配的模型'}</p>
        )}
        <div className={styles.modelFooter}>
          <span>{query ? `匹配 ${matches.length} 个，共 ${rows.length} 个模型` : `${rows.length} 个模型`}</span>
          <Button
            size="small"
            icon={<Plus size={14} aria-hidden="true" />}
            disabled={disabled}
            onClick={() => {
              const row = emptyModelRow()
              reveal(row.key)
              onChange([...rows, row])
            }}
          >
            添加模型
          </Button>
        </div>
      </div>
      {matches.length > shown.length ? <p className={styles.muted}>{NARROW_HINT}</p> : null}
      {issue ? (
        <div className={styles.listActions}>
          <p className={styles.fieldError} role="alert">
            {issue.message}
          </p>
          {issue.key ? (
            <Button size="small" variant="ghost" onClick={() => reveal(issue.key!)}>
              定位模型
            </Button>
          ) : null}
        </div>
      ) : null}
      {addable.length > 0 ? (
        <ModelCandidates
          rows={rows}
          addable={addable}
          disabled={disabled}
          onChange={onChange}
          onPickedChange={onPickedChange}
        />
      ) : null}
    </div>
  )
}

/** Read-only catalog for providers whose models come fixed with their adapter. */
export function ModelListView({ models }: { readonly models: readonly EditableModel[] }): ReactNode {
  const [query, setQuery] = useState('')
  const ordered = useMemo(() => modelsById(models), [models])
  const matches = ordered.filter((model) => matchesModelQuery(query, model.id, model.name))
  const columns: readonly Column<EditableModel>[] = [
    { key: 'name', header: '模型', width: 'minmax(160px, 2fr)', render: (model) => model.name ?? model.id },
    {
      key: 'context',
      header: '上下文长度',
      width: 'minmax(96px, 1fr)',
      priority: 2,
      render: (model) => formatTokenCount(model.contextWindow) || '默认',
    },
    {
      key: 'image',
      header: '视觉',
      width: '72px',
      align: 'center',
      render: (model) => (model.inputModalities?.includes('image') ? '支持' : '—'),
    },
  ]
  return (
    <div className={styles.fixedModels}>
      {models.length > 1 ? (
        <SearchField value={query} onChange={setQuery} label="搜索模型列表" placeholder="搜索模型 ID 或名称" />
      ) : null}
      <DataTable
        label="模型列表"
        columns={columns}
        rows={matches}
        rowKey={(model) => model.id}
        empty={models.length ? '没有匹配的模型' : '没有模型'}
      />
    </div>
  )
}
