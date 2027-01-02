import { useProductRuntime } from '../product-runtime.js'
import { LexicalComposer } from '@lexical/react/LexicalComposer'
import { ContentEditable } from '@lexical/react/LexicalContentEditable'
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin'
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary'
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin'
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin'
import { mergeRegister } from '@lexical/utils'
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  COMMAND_PRIORITY_HIGH,
  DecoratorNode,
  HISTORY_PUSH_TAG,
  KEY_BACKSPACE_COMMAND,
  KEY_DOWN_COMMAND,
  KEY_ESCAPE_COMMAND,
  type EditorState,
  type LexicalNode,
  type NodeKey,
  type RangeSelection,
  type SerializedLexicalNode,
  type Spread,
} from 'lexical'
import { AtSign, Hash, PackageOpen, Search, UserRound } from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  ChannelIdSchema,
  ExtensionIdSchema,
  PlatformIdentityIdSchema,
  normalizePromptDocument,
  promptDocumentPlainText,
  type HostApiResponse,
  type PromptDocumentV1,
  type PromptSegment,
} from '@nekro-nxt/contracts'
import { useProductStore } from '../product-runtime.js'
import { IconButton, Input, Popover, Pressable, Tooltip } from '../ui-kit/index.js'
import {
  unnamedMember,
  useReferenceCandidates,
  type Candidate,
  type ReferenceCategory,
  type ReferenceKind,
} from './prompt-reference-candidates.js'
import styles from './prompt-reference-editor.module.css'

type ReferenceSegment = Extract<PromptSegment, { type: 'reference' }>
type PlatformUser = HostApiResponse<'listPlatformUsers'>['items'][number]

type SerializedReferenceNode = Spread<
  {
    readonly kind: ReferenceKind
    readonly targetId: string
    readonly labelSnapshot: string
  },
  SerializedLexicalNode
>

interface ReferenceResolutionContextValue {
  readonly currentAgentId: string | undefined
  readonly knownUsers: ReadonlyMap<string, PlatformUser>
  readonly resolvedUserIds: ReadonlySet<string>
}

const ReferenceResolutionContext = createContext<ReferenceResolutionContextValue>({
  currentAgentId: undefined,
  knownUsers: new Map(),
  resolvedUserIds: new Set(),
})

const referenceKindLabel: Record<ReferenceKind, string> = {
  'platform-user': '平台用户',
  channel: '频道',
  extension: '扩展',
}

function ReferenceChip({
  kind,
  targetId,
  labelSnapshot,
}: {
  readonly kind: ReferenceKind
  readonly targetId: string
  readonly labelSnapshot: string
}) {
  const { currentAgentId, knownUsers, resolvedUserIds } = useContext(ReferenceResolutionContext)
  const channels = useProductStore((state) => state.channels)
  const extensions = useProductStore((state) => state.extensions)
  let label = labelSnapshot
  let detail = referenceKindLabel[kind]
  let invalid = false
  if (kind === 'platform-user') {
    const user = knownUsers.get(targetId)
    if (user) {
      label = user.displayName?.trim() || labelSnapshot
      detail = `${referenceKindLabel[kind]} · ${user.adapter.displayName} · ${user.connection.displayName}`
    } else {
      invalid = resolvedUserIds.has(targetId)
    }
  } else if (kind === 'channel') {
    const channel = channels.find((item) => item.id === targetId)
    if (channel) {
      label = channel.name
      detail = `${referenceKindLabel[kind]} · ${channel.connectionName}`
    } else invalid = true
  } else {
    const extension = extensions.find((item) => item.id === targetId)
    if (extension) {
      label = extension.name
      const active = currentAgentId
        ? extension.activations.some((activation) => activation.agentId === currentAgentId)
        : false
      detail = `${referenceKindLabel[kind]} · ${active ? '已启用' : '未启用'}`
    } else invalid = true
  }
  if (invalid) detail = `已失效的${kind === 'platform-user' ? '用户' : kind === 'channel' ? '频道' : '扩展'}`
  return (
    <Tooltip content={detail}>
      <span className={styles.referenceChip} data-invalid={invalid ? '' : undefined} contentEditable={false}>
        @{label}
      </span>
    </Tooltip>
  )
}

class ReferenceNode extends DecoratorNode<ReactElement> {
  __kind: ReferenceKind
  __targetId: string
  __labelSnapshot: string

  static override getType(): string {
    return 'nxt-reference'
  }

  static override clone(node: ReferenceNode): ReferenceNode {
    return new ReferenceNode(node.__kind, node.__targetId, node.__labelSnapshot, node.__key)
  }

  static override importJSON(serialized: SerializedReferenceNode): ReferenceNode {
    return new ReferenceNode(serialized.kind, serialized.targetId, serialized.labelSnapshot)
  }

  constructor(kind: ReferenceKind, targetId: string, labelSnapshot: string, key?: NodeKey) {
    super(key)
    this.__kind = kind
    this.__targetId = targetId
    this.__labelSnapshot = labelSnapshot
  }

  override createDOM(): HTMLElement {
    const element = document.createElement('span')
    element.className = styles.referenceNode
    return element
  }

  override updateDOM(): false {
    return false
  }

  override isInline(): true {
    return true
  }

  override getTextContent(): string {
    return `@${this.__labelSnapshot}`
  }

  override exportJSON(): SerializedReferenceNode {
    return {
      type: 'nxt-reference',
      version: 1,
      kind: this.__kind,
      targetId: this.__targetId,
      labelSnapshot: this.__labelSnapshot,
    }
  }

  override decorate(): ReactElement {
    return <ReferenceChip kind={this.__kind} targetId={this.__targetId} labelSnapshot={this.__labelSnapshot} />
  }
}

const $isReferenceNode = (node: LexicalNode | null | undefined): node is ReferenceNode => node instanceof ReferenceNode
const createReferenceSegment = (kind: ReferenceKind, targetId: string, labelSnapshot: string): ReferenceSegment => {
  if (kind === 'platform-user') {
    return { type: 'reference', kind, targetId: PlatformIdentityIdSchema.parse(targetId), labelSnapshot }
  }
  if (kind === 'channel') {
    return { type: 'reference', kind, targetId: ChannelIdSchema.parse(targetId), labelSnapshot }
  }
  return { type: 'reference', kind, targetId: ExtensionIdSchema.parse(targetId), labelSnapshot }
}

const $createReferenceNode = (reference: ReferenceSegment): ReferenceNode =>
  new ReferenceNode(reference.kind, reference.targetId, reference.labelSnapshot)

const appendDocumentToRoot = (document: PromptDocumentV1): void => {
  const root = $getRoot()
  root.clear()
  let paragraph = $createParagraphNode()
  root.append(paragraph)
  for (const segment of document.segments) {
    if (segment.type === 'reference') {
      paragraph.append($createReferenceNode(segment))
      continue
    }
    const lines = segment.text.split('\n')
    lines.forEach((line, index) => {
      if (index > 0) {
        paragraph = $createParagraphNode()
        root.append(paragraph)
      }
      if (line) paragraph.append($createTextNode(line))
    })
  }
}

const documentFromEditorState = (state: EditorState): PromptDocumentV1 =>
  state.read(() => {
    const segments: PromptSegment[] = []
    const appendText = (text: string): void => {
      if (!text) return
      const last = segments.at(-1)
      if (last?.type === 'text') segments[segments.length - 1] = { type: 'text', text: last.text + text }
      else segments.push({ type: 'text', text })
    }
    const visit = (node: LexicalNode): void => {
      if ($isReferenceNode(node)) {
        segments.push(createReferenceSegment(node.__kind, node.__targetId, node.__labelSnapshot))
      } else if ($isTextNode(node)) appendText(node.getTextContent())
      else if ($isLineBreakNode(node)) appendText('\n')
      else if ($isElementNode(node)) node.getChildren().forEach(visit)
    }
    const children = $getRoot().getChildren()
    children.forEach((child, index) => {
      if (index > 0) appendText('\n')
      visit(child)
    })
    return normalizePromptDocument({ version: 1, segments })
  })

const referenceTypes = [
  { kind: 'all', label: '全部' },
  { kind: 'platform-user', label: '成员' },
  { kind: 'channel', label: '频道' },
  { kind: 'extension', label: '扩展' },
] as const

interface Picker {
  readonly query: string
  readonly selection: RangeSelection | null
  /** Keyboard completion follows the caret. The toolbar opens the same list next to the button. */
  readonly anchor: Range | null
  readonly category: ReferenceCategory
}

/** Keep @ inside ordinary text literal. Only replace the trigger and query, never the preceding space. */
function $typedReference(selection: RangeSelection): Picker | null {
  if (!selection.isCollapsed()) return null
  const node = selection.anchor.getNode()
  if (!$isTextNode(node)) return null
  const offset = selection.anchor.offset
  const match = /(?:^|\s)[@＠]([^\s@＠]{0,80})$/u.exec(node.getTextContent().slice(0, offset))
  const dom = window.getSelection()
  if (!match || !dom?.rangeCount) return null
  const query = match[1] ?? ''
  const replacement = selection.clone()
  replacement.anchor.set(node.getKey(), offset - 1 - query.length, 'text')
  return { selection: replacement, anchor: dom.getRangeAt(0).cloneRange(), category: 'all', query }
}

function EditorController({
  value,
  onChange,
  footer,
}: {
  readonly value: PromptDocumentV1
  readonly onChange: (document: PromptDocumentV1, plainText: string) => void
  readonly footer: ReactNode
}) {
  const [editor] = useLexicalComposerContext()
  const { currentAgentId } = useContext(ReferenceResolutionContext)
  const [picker, setPicker] = useState<Picker | null>(null)
  const category = picker?.category ?? null
  const query = picker?.query ?? ''
  const { candidates, pending, notice } = useReferenceCandidates(category, query, currentAgentId)
  const lastSelection = useRef<RangeSelection | null>(null)
  const lastEmitted = useRef(JSON.stringify(value))
  // Member results can arrive after the user has already moved to a channel or extension.
  const [highlighted, setHighlighted] = useState<Candidate>()
  const activeIndex = highlighted
    ? Math.max(
        0,
        candidates.findIndex((item) => item.kind === highlighted.kind && item.targetId === highlighted.targetId),
      )
    : 0
  const listId = useId()
  const activeId = candidates[activeIndex] ? `${listId}-${activeIndex}` : undefined
  const composing = useRef(false)
  const keepEditorFocus = useRef(false)
  const search = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const signature = JSON.stringify(value)
    if (signature === lastEmitted.current) return
    lastEmitted.current = signature
    lastSelection.current = null
    setPicker(null)
    editor.update(() => appendDocumentToRoot(value), { tag: 'external-prompt-document' })
  }, [editor, value])

  useEffect(() => {
    function inspect(state: EditorState, changed: boolean) {
      state.read(() => {
        const selection = $getSelection()
        if (!$isRangeSelection(selection)) {
          setPicker((current) => (current?.anchor ? null : current))
          return
        }
        const moved = !lastSelection.current?.is(selection)
        lastSelection.current = selection.clone()
        if (!changed) {
          if (moved) setPicker((current) => (current?.anchor ? null : current))
          return
        }
        if (composing.current || editor.isComposing()) return
        const next = $typedReference(selection)
        setPicker((current) => (next?.anchor && current?.anchor ? { ...next, category: current.category } : next))
      })
    }
    const start = () => {
      composing.current = true
    }
    const end = () => {
      composing.current = false
      inspect(editor.getEditorState(), true)
    }
    return mergeRegister(
      editor.registerRootListener((root, previous) => {
        previous?.removeEventListener('compositionstart', start)
        previous?.removeEventListener('compositionend', end)
        root?.addEventListener('compositionstart', start)
        root?.addEventListener('compositionend', end)
      }),
      editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves, tags }) => {
        if (!tags.has('external-prompt-document')) inspect(editorState, dirtyElements.size > 0 || dirtyLeaves.size > 0)
      }),
      // The popover consumes Escape in the capture phase. Lexical would otherwise also blur the editor.
      editor.registerCommand(KEY_ESCAPE_COMMAND, (event) => event.defaultPrevented, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(
        KEY_BACKSPACE_COMMAND,
        () => {
          const selection = $getSelection()
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false
          const node = selection.anchor.getNode()
          if (!$isTextNode(node) || selection.anchor.offset !== 0) return false
          const previous = node.getPreviousSibling()
          if (!$isReferenceNode(previous)) return false
          previous.remove()
          return true
        },
        COMMAND_PRIORITY_HIGH,
      ),
    )
  }, [editor])

  const choose = useCallback(
    (candidate: Candidate) => {
      if (!picker) return
      keepEditorFocus.current = true
      setPicker(null)
      editor.update(
        () => {
          // Search owns DOM focus. Restore the Lexical range that was current before opening it.
          const selection = picker.selection?.clone() ?? $getRoot().selectEnd()
          $setSelection(selection)
          selection.insertNodes([
            $createReferenceNode(createReferenceSegment(candidate.kind, candidate.targetId, candidate.label)),
            $createTextNode(' '),
          ])
        },
        { tag: HISTORY_PUSH_TAG },
      )
    },
    [editor, picker],
  )

  useEffect(() => setHighlighted(undefined), [category, query])
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  const navigate = useCallback(
    (event: KeyboardEvent) => {
      if (event.isComposing || composing.current || !candidates.length) return false
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1
        setHighlighted(candidates[(activeIndex + step + candidates.length) % candidates.length])
      } else if ((event.key === 'Enter' || (event.key === 'Tab' && picker?.anchor)) && candidates[activeIndex]) {
        choose(candidates[activeIndex])
      } else return false
      event.preventDefault()
      return true
    },
    [activeIndex, candidates, choose, picker],
  )

  useEffect(() => {
    if (!picker?.anchor) return
    return editor.registerCommand(KEY_DOWN_COMMAND, navigate, COMMAND_PRIORITY_HIGH)
  }, [editor, navigate, picker])

  const browse = () => {
    keepEditorFocus.current = false
    setPicker({
      anchor: null,
      category: picker?.category ?? 'all',
      query,
      selection: picker?.selection ?? lastSelection.current,
    })
  }
  const label = referenceTypes.find((item) => item.kind === category)?.label
  const searchLabel = category === 'all' ? '搜索成员、频道或扩展' : `搜索${label}`

  return (
    <>
      <OnChangePlugin
        ignoreSelectionChange
        ignoreHistoryMergeTagChange={false}
        onChange={(state, _editor, tags) => {
          if (!tags.has('external-prompt-document')) {
            const document = documentFromEditorState(state)
            lastEmitted.current = JSON.stringify(document)
            onChange(document, promptDocumentPlainText(document))
          }
        }}
      />
      <div className={styles.toolbar}>
        <Popover
          label="插入引用"
          align="start"
          side={picker?.anchor ? 'bottom' : 'top'}
          {...(picker?.anchor ? { anchor: picker.anchor } : {})}
          className={styles.referenceMenu}
          open={picker !== null}
          onOpenChange={(open) => (open ? browse() : setPicker(null))}
          onOpenAutoFocus={(event) => {
            keepEditorFocus.current = Boolean(picker?.anchor)
            event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            if (keepEditorFocus.current) event.preventDefault()
          }}
          trigger={
            <IconButton
              label="引用"
              title="插入成员、频道或扩展"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (picker?.anchor) {
                  event.preventDefault()
                  browse()
                }
              }}
            >
              <AtSign size={18} aria-hidden />
            </IconButton>
          }
        >
          {picker ? (
            <div className={styles.results}>
              <div
                className={styles.referenceCategories}
                role="group"
                aria-label="引用分类"
                onMouseDown={(event) => event.preventDefault()}
              >
                {referenceTypes.map(({ kind, label }) => (
                  <Pressable
                    key={kind}
                    aria-pressed={category === kind}
                    onClick={() => {
                      setPicker({ ...picker, category: kind })
                      search.current?.focus()
                    }}
                  >
                    {label}
                  </Pressable>
                ))}
              </div>
              {!picker.anchor && (
                <div className={styles.search}>
                  <Search size={15} aria-hidden />
                  <Input
                    bare
                    autoFocus
                    ref={search}
                    autoComplete="off"
                    maxLength={80}
                    aria-label={searchLabel}
                    placeholder={searchLabel}
                    aria-controls={listId}
                    aria-activedescendant={activeId}
                    value={query}
                    onChange={(event) => setPicker({ ...picker, query: event.currentTarget.value })}
                    onKeyDown={(event) => {
                      if (navigate(event.nativeEvent)) event.preventDefault()
                    }}
                  />
                </div>
              )}
              <div
                id={listId}
                className={styles.referenceOptions}
                role="listbox"
                aria-label="可引用对象"
                aria-activedescendant={activeId}
                aria-busy={pending}
              >
                {candidates.map((candidate, index) => {
                  const Icon =
                    candidate.kind === 'platform-user' ? UserRound : candidate.kind === 'channel' ? Hash : PackageOpen
                  return (
                    <Pressable
                      id={`${listId}-${index}`}
                      role="option"
                      tabIndex={-1}
                      aria-selected={index === activeIndex}
                      key={`${candidate.kind}:${candidate.targetId}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseMove={() => setHighlighted(candidate)}
                      onClick={() => choose(candidate)}
                    >
                      <Icon size={15} aria-hidden />
                      <span>
                        <strong>{candidate.label}</strong>
                        <small>{candidate.detail}</small>
                      </span>
                    </Pressable>
                  )
                })}
                {notice || !candidates.length ? (
                  <p role="status">
                    {notice ??
                      (pending
                        ? '正在查找成员…'
                        : query
                          ? '没有匹配的结果'
                          : category === 'all'
                            ? '暂无可引用的对象'
                            : `暂无可引用的${label}`)}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
        </Popover>
        {footer}
      </div>
    </>
  )
}

export function PromptReferenceEditor({
  value,
  onChange,
  currentAgentId,
  label = '人设',
  description = '引用会将所选对象加入人设。',
  placeholder,
  labelHidden = false,
  fill = false,
  footer,
}: {
  readonly value: PromptDocumentV1
  readonly onChange: (document: PromptDocumentV1, plainText: string) => void
  readonly currentAgentId?: string
  readonly label?: string
  readonly description?: string
  readonly placeholder?: string
  /** Keep the label for screen readers only, when a surrounding heading already shows the same words. */
  readonly labelHidden?: boolean
  /** Stretch to the parent's height (full-screen editing) instead of capping at twenty lines. */
  readonly fill?: boolean
  readonly footer?: ReactNode
}) {
  const useProductStore = useProductRuntime().store

  const [knownUsers, setKnownUsers] = useState<ReadonlyMap<string, PlatformUser>>(new Map())
  const [resolvedUserIds, setResolvedUserIds] = useState<ReadonlySet<string>>(new Set())
  const fieldId = `prompt-reference-${useId()}`
  const descriptionId = `${fieldId}-description`

  const userReferences = useMemo(
    () =>
      value.segments.filter(
        (segment): segment is ReferenceSegment => segment.type === 'reference' && segment.kind === 'platform-user',
      ),
    [value],
  )
  const userReferenceSignature = userReferences
    .map((reference) => `${reference.targetId}:${reference.labelSnapshot}`)
    .join('|')

  useEffect(() => {
    let active = true
    void Promise.all(
      userReferences.map(async (reference) => {
        // The fallback label is local UI text, not a searchable platform name.
        const name = reference.labelSnapshot
        const query = name === unnamedMember || name === '未命名用户' ? '' : name.slice(0, 80)
        const result = await useProductStore.getState().listPlatformUsers({ ...(query ? { query } : {}), limit: 100 })
        const user = result.items.find((item) => item.identityId === reference.targetId)
        return { reference, user, complete: !result.nextCursor }
      }),
    )
      .then((results) => {
        if (!active) return
        setKnownUsers((current) => {
          const next = new Map(current)
          for (const result of results) if (result?.user) next.set(result.reference.targetId, result.user)
          return next
        })
        setResolvedUserIds((current) => {
          const next = new Set(current)
          for (const { reference, complete } of results) if (complete) next.add(reference.targetId)
          return next
        })
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [userReferenceSignature])

  const initialConfig = useMemo(
    () => ({
      namespace: fieldId,
      nodes: [ReferenceNode],
      onError(error: Error) {
        throw error
      },
      editorState: () => appendDocumentToRoot(value),
      theme: {
        paragraph: styles.paragraph,
      },
    }),
    [],
  )

  return (
    <div className={styles.field} data-fill={fill || undefined}>
      <label id={`${fieldId}-label`} htmlFor={fieldId} className={labelHidden ? styles.srOnly : undefined}>
        {label}
      </label>
      {/* An empty editor already shows the placeholder; repeating the same words below the label adds nothing. */}
      <p id={descriptionId} className={description === placeholder ? styles.srOnly : undefined}>
        {description}
      </p>
      <ReferenceResolutionContext.Provider value={{ currentAgentId, knownUsers, resolvedUserIds }}>
        <LexicalComposer initialConfig={initialConfig}>
          <div className={styles.editorFrame}>
            <RichTextPlugin
              contentEditable={
                <ContentEditable
                  id={fieldId}
                  className={styles.editor}
                  role="textbox"
                  aria-multiline="true"
                  aria-labelledby={`${fieldId}-label`}
                  aria-describedby={descriptionId}
                />
              }
              placeholder={placeholder ? <div className={styles.placeholder}>{placeholder}</div> : null}
              ErrorBoundary={LexicalErrorBoundary}
            />
            <HistoryPlugin />
            <EditorController value={value} onChange={onChange} footer={footer} />
          </div>
        </LexicalComposer>
      </ReferenceResolutionContext.Provider>
    </div>
  )
}
