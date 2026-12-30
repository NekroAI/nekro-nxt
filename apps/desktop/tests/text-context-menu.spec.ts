import { describe, expect, it, vi } from 'vitest'
import { textMenuItems } from '../src/text-context-menu.ts'

vi.mock('electron', () => ({ Menu: {} }))

const input = {
  isEditable: true,
  formControlType: 'input-text' as const,
  selectionText: '示例文字',
  editFlags: {
    canUndo: true,
    canRedo: false,
    canCut: true,
    canCopy: true,
    canPaste: true,
    canDelete: true,
    canSelectAll: true,
    canEditRichly: false,
  },
}

describe('Desktop text context menu', () => {
  it('uses only native edit roles, preserving disabled actions', () => {
    const items = textMenuItems(input)
    expect(items.map((item) => item.role ?? item.type)).toEqual([
      'undo',
      'redo',
      'separator',
      'cut',
      'copy',
      'paste',
      'separator',
      'selectAll',
    ])
    expect(items.find((item) => item.role === 'redo')?.enabled).toBe(false)
    expect(
      textMenuItems({ ...input, editFlags: { ...input.editFlags, canPaste: false } }).find(
        (item) => item.role === 'paste',
      )?.enabled,
    ).toBe(false)
    expect(JSON.stringify(items)).not.toContain(input.selectionText)
  })

  it('limits selected text to copy and select all, leaving other right clicks alone', () => {
    const text = { ...input, isEditable: false }
    expect(textMenuItems(text).map((item) => item.role)).toEqual(['copy', 'selectAll'])
    expect(textMenuItems({ ...text, selectionText: '' })).toEqual([])
    expect(textMenuItems({ ...text, editFlags: { ...input.editFlags, canCopy: false } })).toEqual([])
  })

  it('offers paste without cut or copy in password inputs', () => {
    expect(textMenuItems({ ...input, formControlType: 'input-password' }).flatMap((item) => item.role ?? [])).toEqual([
      'undo',
      'redo',
      'paste',
      'selectAll',
    ])
  })
})
