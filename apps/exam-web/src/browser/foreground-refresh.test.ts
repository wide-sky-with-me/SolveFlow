import { afterEach, expect, it, vi } from 'vitest';
import { onForegroundRefresh } from './foreground-refresh.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('pauses periodic reads while hidden or offline, refreshes on return and releases listeners', () => {
    vi.useFakeTimers();
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    const connection = { onLine: true };
    vi.stubGlobal('document', page);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('navigator', connection);
    const refresh = vi.fn();
    const stop = onForegroundRefresh(refresh, 5000);
    vi.advanceTimersByTime(60000);
    window.dispatchEvent(new Event('online'));
    expect(refresh).not.toHaveBeenCalled();
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    expect(refresh).toHaveBeenCalledTimes(1);
    connection.onLine = false;
    vi.advanceTimersByTime(10000);
    expect(refresh).toHaveBeenCalledTimes(1);
    connection.onLine = true;
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(5000);
    expect(refresh).toHaveBeenCalledTimes(3);
    stop();
    page.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(5000);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
});
