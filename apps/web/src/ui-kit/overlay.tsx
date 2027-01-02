import { cssVars } from './css-vars.js'
import * as RadixDialog from '@radix-ui/react-dialog'
import * as RadixMenu from '@radix-ui/react-dropdown-menu'
import * as RadixPopover from '@radix-ui/react-popover'
import * as RadixTooltip from '@radix-ui/react-tooltip'
import { Check, ChevronLeft, ChevronRight, CircleHelp, TriangleAlert, X } from 'lucide-react'
import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { usePhone } from './phone.js'
import { Button, IconButton, Pressable } from './primitives.js'
import styles from './overlay.module.css'

/**
 * Our dialogs open from state, not from a Radix trigger, so Radix has nowhere to return focus. Remember the focused
 * element when the layer opens and give focus back to it when the layer closes (keyboard users stay in place).
 */
function useReturnFocus(open: boolean): (event: Event) => void {
  const opener = useRef<HTMLElement | null>(null)
  const isOpen = useRef(open)
  useLayoutEffect(() => {
    isOpen.current = open
    if (open && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      opener.current = document.activeElement
    }
  }, [open])
  return (event) => {
    // Reopened before the exit finished (e.g. a quick shortcut): focus stays inside the open overlay.
    if (isOpen.current) {
      event.preventDefault()
      return
    }
    const target = opener.current
    opener.current = null
    if (target?.isConnected) {
      event.preventDefault()
      target.focus()
    }
  }
}

export function Dialog({
  open,
  onOpenChange,
  title,
  children,
  actions,
  wide = false,
  media = false,
  closeLabel,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: ReactNode
  readonly children?: ReactNode
  readonly actions?: ReactNode
  readonly wide?: boolean
  /** Large viewer for images, documents and video; the body scrolls inside the window height. */
  readonly media?: boolean
  /** Shows a close button in the title row, for dialogs without a cancelling action. */
  readonly closeLabel?: string
}) {
  const returnFocus = useReturnFocus(open)
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={styles.scrim} />
        <RadixDialog.Content
          className={[styles.dialog, wide ? styles.wide : '', media ? styles.media : ''].join(' ')}
          aria-describedby={undefined}
          onCloseAutoFocus={returnFocus}
        >
          <div className={styles.titleRow}>
            <RadixDialog.Title className={styles.title}>{title}</RadixDialog.Title>
            {closeLabel ? (
              <RadixDialog.Close asChild>
                <IconButton label={closeLabel} size="small">
                  <X size={15} />
                </IconButton>
              </RadixDialog.Close>
            ) : null}
          </div>
          {children ? <div className={styles.body}>{children}</div> : null}
          {actions ? <div className={styles.actions}>{actions}</div> : null}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

/**
 * Confirmation for an action with consequences. The confirm button names the action, keeps the dialog open while
 * it runs and shows the failure inline instead of closing.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  confirmLabel,
  danger = false,
  confirmDisabled = false,
  onConfirm,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: ReactNode
  readonly children?: ReactNode
  readonly confirmLabel: string
  readonly danger?: boolean
  /** Keeps the confirm action unavailable until the content says the user may proceed. */
  readonly confirmDisabled?: boolean
  readonly onConfirm: () => Promise<void> | void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const change = (next: boolean) => {
    if (busy) return
    if (!next) setError('')
    onOpenChange(next)
  }
  const confirm = async () => {
    setBusy(true)
    setError('')
    try {
      await onConfirm()
      onOpenChange(false)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={change}
      title={title}
      actions={
        <>
          <Button onClick={() => change(false)} disabled={busy}>
            取消
          </Button>
          <Button
            variant={danger ? 'danger-solid' : 'primary'}
            busy={busy}
            disabled={confirmDisabled}
            onClick={() => void confirm()}
            autoFocus
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      {error ? (
        <p role="alert" style={{ color: 'var(--bad)' }}>
          {error}
        </p>
      ) : null}
    </Dialog>
  )
}

/**
 * Modal surface without dialog chrome, for custom overlays such as the command palette. The caller styles the
 * panel; the kit provides the scrim, focus trap, escape handling and an accessible title.
 */
export function Overlay({
  open,
  onOpenChange,
  label,
  className,
  onKeyDown,
  onEscapeKeyDown,
  children,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly label: string
  readonly className?: string
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  /** Runs before Escape closes the layer; `preventDefault()` keeps it open (e.g. to close an inner menu first). */
  readonly onEscapeKeyDown?: (event: globalThis.KeyboardEvent) => void
  readonly children: ReactNode
}) {
  const returnFocus = useReturnFocus(open)
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={styles.scrim} />
        <RadixDialog.Content
          className={className}
          aria-describedby={undefined}
          onKeyDown={onKeyDown}
          {...(onEscapeKeyDown ? { onEscapeKeyDown } : {})}
          onCloseAutoFocus={returnFocus}
        >
          <RadixDialog.Title className={styles.srOnly}>{label}</RadixDialog.Title>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

/** Side sheet for editing a secondary object without leaving the page. */
export function Sheet({
  open,
  onOpenChange,
  title,
  children,
  footer,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: ReactNode
  readonly children: ReactNode
  readonly footer?: ReactNode
}) {
  const returnFocus = useReturnFocus(open)
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={styles.scrim} />
        <RadixDialog.Content className={styles.sheet} aria-describedby={undefined} onCloseAutoFocus={returnFocus}>
          <div className={styles.sheetHead}>
            <RadixDialog.Title className={styles.title}>{title}</RadixDialog.Title>
            <RadixDialog.Close asChild>
              <IconButton label="关闭">
                <X size={16} />
              </IconButton>
            </RadixDialog.Close>
          </div>
          <div className={styles.sheetBody}>{children}</div>
          {footer ? <div className={styles.sheetFoot}>{footer}</div> : null}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

/** How far a downward swipe must carry a bottom sheet before letting go closes it. */
const SWIPE_CLOSE = 72

/** Room kept between a raised item and the sheet below it. */
const LIFT_GAP = 12

/** The raised item stands in from the screen edges by this much, so its rounded corners and shadow show. */
const LIFT_INSET = 6

/** Reduced motion, chosen in the app or in the system. */
const motionReduced = (): boolean =>
  document.documentElement.dataset['nxtMotion'] === 'off' ||
  (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)

/** A choice in an `ActionSheet`. `opensMore` keeps the sheet open: choosing it shows a further set of choices. */
export interface ActionSheetEntry extends MenuEntry {
  readonly opensMore?: boolean
}

/** The item a long press opened the sheet for, drawn raised above the dimmed page where it sat. */
export interface ActionSheetLift {
  readonly rect: { readonly top: number; readonly left: number; readonly width: number; readonly height: number }
  readonly content: ReactNode
}

/**
 * A short list of choices that rises from the bottom edge on a phone (05 §6.2), over a dimmed page. A tap on the
 * page, Escape, or swiping the panel down closes it; choosing a row closes it and then runs the choice, still within
 * the same tap (a file picker opened from it keeps the gesture it needs).
 *
 * A choice that `opensMore` swaps in another set of choices instead: the caller changes `page`, `title` and `items`,
 * and `onBack` puts a back button before the title. The panel then eases to its new height while the new choices
 * slide in. `lift` raises the pressed item over the dim, moved up when the panel would cover it.
 */
export function ActionSheet({
  open,
  onOpenChange,
  title,
  items,
  page = '',
  onBack,
  lift,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: string
  readonly items: readonly ActionSheetEntry[]
  /** Names the set of choices shown; a change animates to the new set. */
  readonly page?: string
  readonly onBack?: () => void
  readonly lift?: ActionSheetLift
}) {
  const returnFocus = useReturnFocus(open)
  const panel = useRef<HTMLDivElement | null>(null)
  const swipe = useRef<{ readonly id: number; readonly y: number; moved: boolean } | undefined>(undefined)
  const shown = useRef({ open: false, page, height: 0 })
  const back = useRef(false)
  const [liftShift, setLiftShift] = useState(0)
  // The set the sheet opened on rises with the panel; only a set swapped in afterwards slides in.
  const openedOn = useRef(page)
  const wasOpen = useRef(false)
  if (open && !wasOpen.current) {
    openedOn.current = page
    back.current = false
  }
  wasOpen.current = open
  const settle = (close: boolean) => {
    const element = panel.current
    swipe.current = undefined
    if (!element) return
    delete element.dataset['dragging']
    if (close) onOpenChange(false)
    else element.style.removeProperty('transform')
  }
  /** Moves the raised item up when the panel would cover it. */
  const placeLift = (element: HTMLElement) => {
    if (!lift) return
    const below = lift.rect.top + lift.rect.height
    const room = element.offsetTop - LIFT_GAP - below
    setLiftShift(room < 0 ? Math.max(room, LIFT_GAP - lift.rect.top) : 0)
  }
  useLayoutEffect(() => {
    const element = panel.current
    const before = shown.current
    // Layout height: the rising animation's transform does not change it.
    const height = element?.offsetHeight ?? 0
    shown.current = { open, page, height }
    if (!element || !open) return
    placeLift(element)
    if (!before.open || before.page === page) return
    // The new set of choices takes the place of the old: keep focus inside, on its first control.
    element.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    if (before.height && before.height !== height && !motionReduced()) {
      element.animate([{ height: `${before.height}px` }, { height: `${height}px` }], {
        duration: 280,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
      })
    }
  })
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={styles.scrim} />
        {lift ? (
          <div
            className={styles.actionSheetLift}
            data-state={open ? 'open' : 'closed'}
            aria-hidden="true"
            style={{
              top: lift.rect.top,
              left: lift.rect.left + LIFT_INSET,
              width: lift.rect.width - 2 * LIFT_INSET,
              height: lift.rect.height,
              ...cssVars({ '--lift-shift': `${liftShift}px` }),
            }}
          >
            <div style={{ width: lift.rect.width, marginLeft: -LIFT_INSET }}>{lift.content}</div>
          </div>
        ) : null}
        <RadixDialog.Content
          // The panel mounts a moment after `open` (Radix portals mount in their own pass): place the item then.
          ref={(element) => {
            panel.current = element
            if (element) placeLift(element)
          }}
          className={styles.actionSheet}
          aria-describedby={undefined}
          onCloseAutoFocus={returnFocus}
          onPointerDown={(event) => {
            if (event.pointerType === 'mouse' || !event.isPrimary) return
            swipe.current = { id: event.pointerId, y: event.clientY, moved: false }
          }}
          onPointerMove={(event) => {
            const active = swipe.current
            const element = panel.current
            if (!active || active.id !== event.pointerId || !element) return
            const distance = Math.max(0, event.clientY - active.y)
            if (!active.moved && distance < 6) return
            active.moved = true
            element.dataset['dragging'] = ''
            element.style.transform = `translateY(${distance}px)`
          }}
          onPointerUp={(event) => {
            const active = swipe.current
            if (!active || active.id !== event.pointerId) return
            settle(active.moved && event.clientY - active.y > SWIPE_CLOSE)
          }}
          onPointerCancel={() => settle(false)}
          onClickCapture={(event) => {
            // The release that ends a swipe is not a choice.
            if (panel.current?.dataset['dragging'] !== undefined) event.stopPropagation()
          }}
        >
          <span className={styles.actionSheetGrabber} aria-hidden="true" />
          <div
            key={page}
            className={styles.actionSheetPage}
            data-switched={page !== openedOn.current}
            data-back={back.current}
          >
            <div className={styles.actionSheetHead} data-back-button={onBack !== undefined}>
              {onBack ? (
                <IconButton
                  label="返回"
                  onClick={() => {
                    back.current = true
                    onBack()
                  }}
                >
                  <ChevronLeft size={18} />
                </IconButton>
              ) : null}
              <RadixDialog.Title className={styles.actionSheetTitle}>{title}</RadixDialog.Title>
            </div>
            <div className={styles.actionSheetList}>
              {items.map((item) => (
                <Pressable
                  key={item.key}
                  className={[styles.actionSheetItem, item.danger ? styles.menuDanger : ''].join(' ')}
                  disabled={item.disabled ?? false}
                  {...(item.opensMore ? { 'aria-haspopup': 'true' as const } : {})}
                  onClick={() => {
                    if (item.opensMore) {
                      back.current = false
                      item.onSelect()
                      return
                    }
                    onOpenChange(false)
                    item.onSelect()
                  }}
                >
                  {item.icon}
                  <span className={styles.actionSheetLabel}>{item.label}</span>
                  {item.opensMore ? <ChevronRight className={styles.actionSheetMore} aria-hidden="true" /> : null}
                </Pressable>
              ))}
            </div>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

/** How far, as a share of its width, a leftward swipe must carry a side panel before letting go closes it. */
const SIDE_SWIPE_CLOSE = 0.3

/** A quicker flick than this (px/ms) closes the side panel whatever the distance. */
const SIDE_FLICK = 0.5

/**
 * A full-height panel that slides in from the left edge on a phone (05 §6.2), over a dimmed page: the app's menu of
 * every page. A tap on the dim, Escape, or swiping the panel to the left closes it. Focus lands on the entry marked
 * `aria-current="page"` (or the first control) and goes back to `opener` when it closes; the page behind does not
 * scroll while it is open. There is no edge swipe to pull it out: on iOS that is the system's back gesture.
 */
export function SidePanel({
  open,
  onOpenChange,
  label,
  opener,
  className,
  children,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly label: string
  /** The control that opened the panel; touch browsers do not always focus it on a tap, so it is named here. */
  readonly opener?: RefObject<HTMLElement | null>
  readonly className?: string
  readonly children: ReactNode
}) {
  const returnFocus = useReturnFocus(open)
  const panel = useRef<HTMLDivElement | null>(null)
  const scrim = useRef<HTMLDivElement | null>(null)
  const swipe = useRef<
    | {
        readonly id: number
        readonly x: number
        readonly y: number
        moved: boolean
        last: number
        at: number
        speed: number
      }
    | undefined
  >(undefined)
  /** The last gesture was a swipe: the click a browser may still send for it is not a choice. */
  const swiped = useRef(false)
  const follow = (distance: number) => {
    const element = panel.current
    if (!element) return
    element.style.transform = `translateX(${-distance}px)`
    if (scrim.current) scrim.current.style.opacity = String(1 - distance / element.offsetWidth)
  }
  const settle = (close: boolean) => {
    const element = panel.current
    swipe.current = undefined
    if (!element) return
    delete element.dataset['dragging']
    if (scrim.current) delete scrim.current.dataset['dragging']
    // Closing leaves both where the finger let go, so the exit runs on from there.
    if (close) return onOpenChange(false)
    element.style.removeProperty('transform')
    scrim.current?.style.removeProperty('opacity')
  }
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay ref={scrim} className={[styles.scrim, styles.sidePanelScrim].join(' ')} />
        <RadixDialog.Content
          ref={panel}
          className={[styles.sidePanel, className].filter(Boolean).join(' ')}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            const current = panel.current?.querySelector<HTMLElement>('[aria-current="page"]')
            if (!current) return
            event.preventDefault()
            current.focus()
          }}
          onCloseAutoFocus={(event) => {
            const target = opener?.current
            // Reopened before the exit finished: `returnFocus` keeps focus inside.
            if (!open && target?.isConnected) {
              event.preventDefault()
              target.focus()
              return
            }
            returnFocus(event)
          }}
          onPointerDown={(event) => {
            swiped.current = false
            if (event.pointerType === 'mouse' || !event.isPrimary) return
            swipe.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              moved: false,
              last: event.clientX,
              at: event.timeStamp,
              speed: 0,
            }
          }}
          onPointerMove={(event) => {
            const active = swipe.current
            const element = panel.current
            if (!active || active.id !== event.pointerId || !element) return
            const dx = event.clientX - active.x
            if (!active.moved) {
              // A vertical move scrolls the list; the browser takes it over (touch-action: pan-y).
              if (Math.abs(event.clientY - active.y) > Math.abs(dx) || -dx < 6) return
              active.moved = true
              element.dataset['dragging'] = ''
              if (scrim.current) scrim.current.dataset['dragging'] = ''
            }
            const elapsed = event.timeStamp - active.at
            if (elapsed > 0) active.speed = (active.last - event.clientX) / elapsed
            active.last = event.clientX
            active.at = event.timeStamp
            follow(Math.max(0, -dx))
          }}
          onPointerUp={(event) => {
            const active = swipe.current
            const element = panel.current
            if (!active || active.id !== event.pointerId || !element) return
            const distance = active.x - event.clientX
            swiped.current = active.moved
            settle(
              active.moved &&
                distance > 0 &&
                (distance > element.offsetWidth * SIDE_SWIPE_CLOSE || active.speed > SIDE_FLICK),
            )
          }}
          onPointerCancel={() => settle(false)}
          onClickCapture={(event) => {
            if (!swiped.current) return
            swiped.current = false
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          <RadixDialog.Title className={styles.srOnly}>{label}</RadixDialog.Title>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

export interface MenuEntry {
  readonly key: string
  readonly label: ReactNode
  readonly icon?: ReactNode
  readonly danger?: boolean
  readonly disabled?: boolean
  readonly onSelect: () => void
}

export function Menu({
  trigger,
  items,
  label,
  align = 'end',
  open,
  onOpenChange,
}: {
  readonly trigger: ReactNode
  readonly items: readonly (MenuEntry | 'separator' | { readonly heading: string })[]
  readonly label?: string
  readonly align?: 'start' | 'end'
  /** Controlled open state, for a trigger that opens the menu from its own gesture. */
  readonly open?: boolean
  readonly onOpenChange?: (open: boolean) => void
}) {
  // On a phone the menu dims the page behind it, so a tap outside only closes it instead of reaching what is there.
  const phone = usePhone()
  return (
    <RadixMenu.Root modal={phone} {...(open === undefined ? {} : { open })} {...(onOpenChange ? { onOpenChange } : {})}>
      <RadixMenu.Trigger asChild>{trigger}</RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content className={styles.menu} align={align} sideOffset={6} aria-label={label}>
          {items.map((item, index) =>
            item === 'separator' ? (
              <RadixMenu.Separator key={`separator-${index}`} className={styles.menuSeparator} />
            ) : 'heading' in item ? (
              <RadixMenu.Label key={`heading-${index}`} className={styles.menuLabel}>
                {item.heading}
              </RadixMenu.Label>
            ) : (
              <RadixMenu.Item
                key={item.key}
                className={[styles.menuItem, item.danger ? styles.menuDanger : ''].join(' ')}
                disabled={item.disabled ?? false}
                onSelect={item.onSelect}
              >
                {item.icon}
                {item.label}
              </RadixMenu.Item>
            ),
          )}
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  )
}

/** Anchored panel for a short list the user acts on without leaving the page (e.g. the attention bell). */
export function Popover({
  trigger,
  label,
  open,
  onOpenChange,
  align = 'end',
  side = 'bottom',
  anchor,
  onOpenAutoFocus,
  onCloseAutoFocus,
  className,
  children,
}: {
  readonly trigger: ReactNode
  readonly label: string
  readonly open?: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly align?: 'start' | 'center' | 'end'
  readonly side?: 'top' | 'bottom'
  /** An editor can anchor suggestions to the caret while the trigger stays in its toolbar. */
  readonly anchor?: Range
  readonly onOpenAutoFocus?: (event: Event) => void
  readonly onCloseAutoFocus?: (event: Event) => void
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <RadixPopover.Root {...(open === undefined ? {} : { open })} {...(onOpenChange ? { onOpenChange } : {})}>
      {anchor && <RadixPopover.Anchor virtualRef={{ current: anchor }} />}
      <RadixPopover.Trigger asChild>{trigger}</RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          className={[styles.popover, className].filter(Boolean).join(' ')}
          align={align}
          side={side}
          {...(anchor ? { updatePositionStrategy: 'always', hideWhenDetached: true } : {})}
          {...(onOpenAutoFocus ? { onOpenAutoFocus } : {})}
          {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
          sideOffset={6}
          collisionPadding={12}
          aria-label={label}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  )
}

export function TooltipProvider({ children }: { readonly children: ReactNode }) {
  return (
    <RadixTooltip.Provider delayDuration={400} skipDelayDuration={200}>
      {children}
    </RadixTooltip.Provider>
  )
}

export function Tooltip({
  content,
  children,
  side = 'top',
}: {
  readonly content: ReactNode
  readonly children: ReactNode
  readonly side?: 'top' | 'right' | 'bottom' | 'left'
}) {
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content className={styles.tooltip} side={side} sideOffset={6}>
          {content}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  )
}

/**
 * Explanation the user reads once and then no longer needs on screen. A small help mark next to a label: hovering
 * opens it after a short pause, clicking (or tapping on touch screens) pins it open until the pointer leaves or the
 * user presses Escape. Keep the visible label self-explanatory; the tip only adds the why and the details.
 */
export function InfoTip({
  label,
  children,
  side = 'top',
  className,
}: {
  /** What the tip explains, read by screen readers as "说明：{label}". */
  readonly label: string
  readonly children: ReactNode
  readonly side?: 'top' | 'right' | 'bottom' | 'left'
  readonly className?: string
}) {
  const [open, setOpen] = useState(false)
  const pinned = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const schedule = (next: boolean, delay: number) => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(next), delay)
  }
  useLayoutEffect(() => () => clearTimeout(timer.current), [])
  const enter = () => schedule(true, 280)
  const leave = () => {
    if (!pinned.current) schedule(false, 160)
  }
  return (
    <RadixPopover.Root
      open={open}
      onOpenChange={(next) => {
        pinned.current = next
        clearTimeout(timer.current)
        setOpen(next)
      }}
    >
      <RadixPopover.Trigger asChild>
        <Pressable
          className={[styles.infoTip, className].filter(Boolean).join(' ')}
          aria-label={`说明：${label}`}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') enter()
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse') leave()
          }}
        >
          <CircleHelp aria-hidden size={14} strokeWidth={1.8} />
        </Pressable>
      </RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          className={styles.infoTipContent}
          side={side}
          sideOffset={6}
          collisionPadding={12}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onPointerEnter={() => clearTimeout(timer.current)}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse') leave()
          }}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  )
}

/* ---------- Toast ---------- */

interface ToastItem {
  readonly id: number
  readonly message: string
  readonly tone: 'ok' | 'bad'
  readonly action?: { readonly label: string; readonly run: () => void } | undefined
  /** A newer toast of the same group replaces this one instead of stacking. */
  readonly group?: string | undefined
  readonly leaving: boolean
  /** Time on screen before it leaves by itself; the ring around the close button drains over it. */
  readonly life: number
}

let toasts: readonly ToastItem[] = []
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

/** Auto-dismiss timers; hovering a toast pauses its own, so it never leaves while someone is reading it. */
const lifetimes = new Map<
  number,
  { timer?: ReturnType<typeof setTimeout> | undefined; remaining: number; started: number }
>()

const runLife = (id: number): void => {
  const life = lifetimes.get(id)
  if (!life) return
  life.started = Date.now()
  life.timer = setTimeout(() => dismissToast(id), life.remaining)
}

const pauseToast = (id: number): void => {
  const life = lifetimes.get(id)
  if (!life?.timer) return
  clearTimeout(life.timer)
  life.timer = undefined
  life.remaining = Math.max(400, life.remaining - (Date.now() - life.started))
}

const resumeToast = (id: number): void => {
  const life = lifetimes.get(id)
  if (life && !life.timer) runLife(id)
}

const dismissToast = (id: number): void => {
  const life = lifetimes.get(id)
  if (life?.timer) clearTimeout(life.timer)
  lifetimes.delete(id)
  if (!toasts.some((item) => item.id === id && !item.leaving)) return
  toasts = toasts.map((item) => (item.id === id ? { ...item, leaving: true } : item))
  emit()
  setTimeout(() => {
    toasts = toasts.filter((item) => item.id !== id)
    emit()
  }, 240)
}

/**
 * Short result feedback for an action. Failures are announced assertively and stay longer; a `group` keeps only
 * the latest result of the same action.
 */
export function toast(
  message: string,
  options: { readonly tone?: 'ok' | 'bad'; readonly action?: ToastItem['action']; readonly group?: string } = {},
): void {
  const id = nextId++
  const life = options.tone === 'bad' ? 5200 : 2600
  const kept = options.group === undefined ? toasts : toasts.filter((item) => item.group !== options.group)
  toasts = [
    ...kept.slice(-2),
    { id, message, tone: options.tone ?? 'ok', action: options.action, group: options.group, leaving: false, life },
  ]
  emit()
  lifetimes.set(id, { remaining: life, started: Date.now() })
  runLife(id)
}

export function Toaster() {
  const items = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => toasts,
  )
  return (
    <div className={styles.toasts}>
      {items.map((item) => (
        <div
          key={item.id}
          className={styles.toast}
          data-leaving={item.leaving}
          role={item.tone === 'bad' ? 'alert' : 'status'}
          style={cssVars({ '--toast-life': `${item.life}ms` })}
          onPointerEnter={() => pauseToast(item.id)}
          onPointerLeave={() => resumeToast(item.id)}
        >
          <span className={[styles.toastIcon, item.tone === 'bad' ? styles.bad : ''].join(' ')}>
            {item.tone === 'bad' ? <TriangleAlert /> : <Check />}
          </span>
          {item.message}
          {item.action ? (
            <button type="button" className={styles.toastAction} onClick={item.action.run}>
              {item.action.label}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.toastClose}
            aria-label="关闭通知"
            onClick={() => dismissToast(item.id)}
          >
            <svg className={styles.toastRing} viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10.5" />
            </svg>
            <X aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  )
}
