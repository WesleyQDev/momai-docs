import React, { useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { resolveOverlayRoot } from './overlay-root'

interface ModalShellProps {
  onClose: () => void
  labelledBy?: string
  ariaLabel?: string
  children: React.ReactNode
  portalRoot?: HTMLElement | null
  backdropClassName?: string
  dialogClassName?: string
  initialFocusRef?: React.RefObject<HTMLElement | null>
  closeOnBackdrop?: boolean
  role?: string
}

interface ModalEntry {
  id: string
  onClose: () => void
  dialog: () => HTMLElement | null
}

const modalStack: ModalEntry[] = []
let keydownInstalled = false

function onGlobalKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  const top = modalStack[modalStack.length - 1]
  if (!top) return
  event.preventDefault()
  event.stopImmediatePropagation()
  top.onClose()
}

function ensureGlobalListener() {
  if (keydownInstalled || typeof window === 'undefined') return
  keydownInstalled = true
  window.addEventListener('keydown', onGlobalKeyDown, true)
}

function removeGlobalListenerIfIdle() {
  if (!keydownInstalled || modalStack.length > 0 || typeof window === 'undefined') return
  keydownInstalled = false
  window.removeEventListener('keydown', onGlobalKeyDown, true)
}

export function hasOpenModal(): boolean {
  return modalStack.length > 0
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

function isVisibleFocusable(el: HTMLElement): boolean {
  if (el.closest('[hidden]') || el.closest('.hidden')) return false
  if (el.getAttribute('aria-hidden') === 'true') return false
  try {
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  } catch {
    // Ignore computed style failures.
  }
  return true
}

function getFocusableElements(dialog: HTMLElement | null): HTMLElement[] {
  if (!dialog) return []
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isVisibleFocusable)
}

export function ModalShell({
  onClose,
  labelledBy,
  ariaLabel,
  children,
  portalRoot,
  backdropClassName = 'mdocs-modal-backdrop absolute inset-0 z-50 pointer-events-auto flex items-center justify-center bg-bg/75 p-4',
  dialogClassName = 'w-full max-w-md rounded-2xl bg-card border border-border p-5 space-y-4 shadow-glass-md max-h-[85vh] overflow-y-auto',
  initialFocusRef,
  closeOnBackdrop = true,
  role = 'dialog'
}: ModalShellProps) {
  const reactId = useId()
  const modalIdRef = useRef<string>(`mdocs-modal-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    ensureGlobalListener()
    const engineEntry: ModalEntry = {
      id: modalIdRef.current,
      onClose: () => onCloseRef.current(),
      dialog: () => dialogRef.current
    }
    modalStack.push(engineEntry)
    const previouslyFocused = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null

    const focusTimer = window.setTimeout(() => {
      const dialog = dialogRef.current
      if (!dialog) return
      const explicit = initialFocusRef?.current
      if (explicit && typeof explicit.focus === 'function') {
        explicit.focus()
        return
      }
      const focusable = getFocusableElements(dialog)
      const formField = focusable.find((el) => /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))
      const target = formField || focusable[0]
      if (target) target.focus()
      else {
        dialog.focus()
      }
    }, 0)

    return () => {
      window.clearTimeout(focusTimer)
      const idx = modalStack.findIndex((entry) => entry.id === modalIdRef.current)
      if (idx >= 0) modalStack.splice(idx, 1)
      removeGlobalListenerIfIdle()
      if (previouslyFocused && typeof previouslyFocused.focus === 'function' && previouslyFocused.isConnected) {
        try {
          previouslyFocused.focus()
        } catch {
          // Ignore focus restoration failures.
        }
      }
    }
  }, [initialFocusRef])

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const dialog = dialogRef.current
    if (!dialog) return
    const focusable = getFocusableElements(dialog)
    if (focusable.length === 0) {
      event.preventDefault()
      dialog.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement as HTMLElement | null
    if (event.shiftKey) {
      if (active === first || active === dialog || !dialog.contains(active)) {
        event.preventDefault()
        last.focus()
      }
    } else if (active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const root = portalRoot ?? resolveOverlayRoot(undefined)
  if (!root) return null

  return createPortal(
    <div
      className={backdropClassName}
      onMouseDown={(event) => {
        if (closeOnBackdrop && event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role={role}
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : ariaLabel}
        tabIndex={-1}
        className={dialogClassName}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={handleDialogKeyDown}
      >
        {children}
      </div>
    </div>,
    root
  )
}
