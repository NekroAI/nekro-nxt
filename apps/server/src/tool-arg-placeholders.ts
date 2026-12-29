import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/**
 * Targeted optional/disjoint placeholder helpers for built-in model-facing tools.
 *
 * Only explicitly named optional or mutually-exclusive fields are stripped:
 * - `blankKeys`: optional string/enum fields where `""`, whitespace-only strings, `null`, or `undefined` cannot be a
 *   valid value (such as IDs, enums, paths with defaults, or mutually-exclusive selectors).
 * - `nullOnlyKeys`: optional fields where `""` may carry meaning (such as clearing a note or description) or whose
 *   declared type is non-string (`number`, `integer`, `boolean`, `array`, `object`), so only `null`/`undefined` are
 *   omitted.
 *
 * Unknown keys, required fields, non-empty conflicts, and nested values (such as `values`/`credentials`/`testConfig`
 * entries where `null` resets or unbinds a field) are never stripped.
 */
export const isBlankPlaceholder = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '')

export const isNullishPlaceholder = (value: unknown): boolean => value === undefined || value === null

export const omitOptionalPlaceholders = (
  args: unknown,
  spec: {
    readonly blankKeys?: readonly string[]
    readonly nullOnlyKeys?: readonly string[]
  },
): unknown => {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args
  const blankKeys = spec.blankKeys === undefined ? undefined : new Set(spec.blankKeys)
  const nullOnlyKeys = spec.nullOnlyKeys === undefined ? undefined : new Set(spec.nullOnlyKeys)
  let changed = false
  const entries: [string, unknown][] = []
  for (const [key, value] of Object.entries(args)) {
    if (blankKeys?.has(key) === true && isBlankPlaceholder(value)) {
      changed = true
      continue
    }
    if (nullOnlyKeys?.has(key) === true && isNullishPlaceholder(value)) {
      changed = true
      continue
    }
    entries.push([key, value])
  }
  return changed ? Object.fromEntries(entries) : args
}

/** Strips empty placeholders from the unused branch of `{ kind: 'new', idPrefix } | { kind: 'existing', pluginId }`. */
export const prepareExtensionPluginArg = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const kind = 'kind' in value ? value.kind : undefined
  if (kind === 'new') return omitOptionalPlaceholders(value, { blankKeys: ['pluginId'] })
  if (kind === 'existing') return omitOptionalPlaceholders(value, { blankKeys: ['idPrefix'] })
  return value
}

/** Strips blank/null `host` or `client` placeholders from `{ host?, client? }` before schema/runtime validation. */
export const prepareExtensionCodeArg = (value: unknown): unknown =>
  omitOptionalPlaceholders(value, { blankKeys: ['host', 'client'] })

export const withPreparedToolArgs = <Tool extends ToolDefinition>(
  tool: Tool,
  prepare: (args: unknown) => unknown,
): Tool => ({
  ...tool,
  ...(tool.presentCall === undefined
    ? {}
    : {
        presentCall: (args: unknown) => {
          try {
            return tool.presentCall!(prepare(args))
          } catch {
            return undefined
          }
        },
      }),
  execute: async (args, exec) => tool.execute(prepare(args), exec),
})
