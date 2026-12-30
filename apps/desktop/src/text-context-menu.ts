import {
  Menu,
  type BrowserWindow,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron'

type TextTarget = Pick<ContextMenuParams, 'isEditable' | 'editFlags' | 'selectionText' | 'formControlType'>

export function textMenuItems({
  isEditable,
  editFlags,
  selectionText,
  formControlType,
}: TextTarget): MenuItemConstructorOptions[] {
  const password = formControlType === 'input-password'
  const copy: MenuItemConstructorOptions = { role: 'copy', label: '复制', enabled: editFlags.canCopy }
  const selectAll: MenuItemConstructorOptions = { role: 'selectAll', label: '全选', enabled: editFlags.canSelectAll }
  if (!isEditable) return !password && selectionText && editFlags.canCopy ? [copy, selectAll] : []
  const items: MenuItemConstructorOptions[] = [
    { role: 'undo', label: '撤销', enabled: editFlags.canUndo },
    { role: 'redo', label: '重做', enabled: editFlags.canRedo },
    { type: 'separator' },
  ]
  if (!password) items.push({ role: 'cut', label: '剪切', enabled: editFlags.canCut }, copy)
  items.push({ role: 'paste', label: '粘贴', enabled: editFlags.canPaste }, { type: 'separator' }, selectAll)
  return items
}

export function installTextContextMenu(contents: WebContents, window: BrowserWindow): void {
  contents.on('context-menu', (event, params) => {
    if (!params.frame || window.isDestroyed() || event.defaultPrevented) return
    const items = textMenuItems(params)
    if (items.length === 0) return
    event.preventDefault()
    Menu.buildFromTemplate(items).popup({ window, frame: params.frame, sourceType: params.menuSourceType })
  })
}
