// Decision: .agents/notes/implemented/architecture/2026-12-08-dialog-and-image-upload-consistency.md
import { Icon } from './icons.js';
import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';

const openDialogs: HTMLDialogElement[] = [];

function outsideDialog(dialog: HTMLDialogElement, clientX: number, clientY: number) {
  const box = dialog.getBoundingClientRect();
  return clientX < box.left || clientX > box.right || clientY < box.top || clientY > box.bottom;
}

/** The browser owns modal focus containment and inert background content. */
export function Dialog({ title, children, onClose, size = 'default', notice, actions, footer, className, initialFocus, returnFocus, closeDisabled = false }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  size?: 'default' | 'wide';
  notice?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  className?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  returnFocus?: RefObject<HTMLElement | null>;
  closeDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null), close = useRef(onClose), disabled = useRef(closeDisabled), backdropDown = useRef(false), label = useId();
  close.current = onClose;
  disabled.current = closeDisabled;
  useEffect(() => {
    const prior = document.activeElement, dialog = ref.current;
    if (!dialog) return;
    let closing = false, reopenFrame = 0;
    const requestClose = () => { if (!disabled.current) close.current(); };
    const pushTop = () => {
      const index = openDialogs.indexOf(dialog);
      if (index >= 0) openDialogs.splice(index, 1);
      openDialogs.push(dialog);
    };
    const removeStack = () => {
      const index = openDialogs.indexOf(dialog);
      if (index >= 0) openDialogs.splice(index, 1);
    };
    if (!dialog.open) dialog.showModal();
    pushTop();
    initialFocus?.current?.focus({ preventScroll: true });
    const cancel = (event: Event) => {
      if (event.target !== dialog) return;
      event.preventDefault();
      requestClose();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (openDialogs[openDialogs.length - 1] !== dialog) return;
      event.preventDefault();
      requestClose();
    };
    const closed = (event: Event) => {
      if (closing || event.target !== dialog) return;
      requestClose();
      reopenFrame = requestAnimationFrame(() => {
        reopenFrame = 0;
        if (!closing && dialog.isConnected && !dialog.open) {
          dialog.showModal();
          pushTop();
        }
      });
    };
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('close', closed);
    document.addEventListener('keydown', keydown);
    return () => {
      closing = true;
      if (reopenFrame) cancelAnimationFrame(reopenFrame);
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('close', closed);
      document.removeEventListener('keydown', keydown);
      removeStack();
      if (dialog.open) dialog.close();
      const target = prior instanceof HTMLElement && prior !== document.body && prior.isConnected ? prior : returnFocus?.current;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [initialFocus, returnFocus]);
  const classes = [size === 'wide' ? 'dialog-wide' : '', className].filter(Boolean).join(' ') || undefined;
  return <dialog
    ref={ref}
    className={classes}
    aria-labelledby={label}
    onPointerDown={event => {
      backdropDown.current = event.target === event.currentTarget && outsideDialog(event.currentTarget, event.clientX, event.clientY);
    }}
    onClick={event => {
      const startedOutside = backdropDown.current;
      backdropDown.current = false;
      if (!startedOutside || event.detail === 0 || event.target !== event.currentTarget) return;
      if (outsideDialog(event.currentTarget, event.clientX, event.clientY) && !disabled.current) close.current();
    }}
  >
    <header className="dialog-head"><h2 id={label}>{title}</h2>{actions}<button type="button" className="icon-button" disabled={closeDisabled} onClick={() => { if (!disabled.current) close.current(); }} aria-label="关闭"><Icon name="close"/></button></header>
    {notice && <div className="dialog-notice">{notice}</div>}
    <div className="dialog-body">{children}</div>
    {footer && <footer className="dialog-foot">{footer}</footer>}
  </dialog>;
}
