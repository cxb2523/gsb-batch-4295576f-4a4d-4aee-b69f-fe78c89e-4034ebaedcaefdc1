// Lightweight, dependency-free toast used for export feedback. It is plain DOM so
// automated checks and screen readers can both see the result (errors use role=alert).
export type ToastKind = 'info' | 'success' | 'error';

let toastEl: HTMLDivElement | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;

export function showToast(message: string, kind: ToastKind = 'info', timeoutMs = 3200): void {
  if (typeof document === 'undefined') return;

  if (toastEl === null) {
    toastEl = document.createElement('div');
    toastEl.id = 'export-toast';
    toastEl.className = 'export-toast';
    document.body.appendChild(toastEl);
  }

  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }

  toastEl.textContent = message;
  toastEl.className = `export-toast ${kind}`;
  // Errors stay until the next toast or the user acts; everything else auto-dismisses.
  toastEl.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  toastEl.style.opacity = '1';
  toastEl.style.transform = 'translate(-50%, 0)';

  if (kind !== 'error' && timeoutMs > 0) {
    hideTimer = setTimeout(() => {
      if (toastEl !== null) {
        toastEl.style.opacity = '0';
        toastEl.style.transform = 'translate(-50%, 8px)';
      }
    }, timeoutMs);
  }
}

export function clearToast(): void {
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  if (toastEl !== null) {
    toastEl.style.opacity = '0';
    toastEl.style.transform = 'translate(-50%, 8px)';
  }
}
