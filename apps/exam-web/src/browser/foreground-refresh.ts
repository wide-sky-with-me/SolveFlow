// Read-only polling. Actions and exam heartbeats have their own lifetimes.
export function onForegroundRefresh(refresh: () => void, intervalMs: number) {
    const foreground = () => {
        if (document.visibilityState === 'visible' && navigator.onLine !== false) refresh();
    };
    const timer = setInterval(foreground, intervalMs);
    document.addEventListener('visibilitychange', foreground);
    window.addEventListener('online', foreground);
    return () => {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', foreground);
        window.removeEventListener('online', foreground);
    };
}
