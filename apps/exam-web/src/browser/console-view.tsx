import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

// One entry per first-level list. The authenticated Admin tree owns and discards them.
export type ListMemory = {
    filters?: Record<string, string>;
    pagination?: { page: number; pageSize: number };
    cursors?: string[];
    scroll?: number;
};
export type ListKey = 'users' | 'tracking' | 'issues' | 'sittings' | 'templates' | 'assignments' | 'overview' | 'practice';
type Views = Record<ListKey, ListMemory>;
export const ConsoleViews = createContext<Views | null>(null);

export function useListMemory(key: ListKey) {
    return useContext(ConsoleViews)?.[key];
}

export function useListScroll(memory: ListMemory | undefined, ready: boolean) {
    const restored = useRef(false);
    useLayoutEffect(() => {
        if (memory && ready && !restored.current) {
            restored.current = true;
            window.scrollTo(0, memory.scroll ?? 0);
        }
    }, [memory, ready]);
    useLayoutEffect(() => () => {
        if (memory && restored.current) memory.scroll = window.scrollY;
    }, [memory]);
}

export function newViews(): Views {
    return { users: {}, tracking: {}, issues: {}, sittings: {}, templates: {}, assignments: {}, overview: {}, practice:{} };
}

const tabs = ['sittings', 'assignments', 'templates'];
export function useConsoleRoute(pages: string[]) {
    function read() {
        const [section, sub] = location.hash.slice(1).split('/');
        const page = section && pages.includes(section) ? section : 'overview';
        return { page, tab: page === 'sittings' && sub && tabs.includes(sub) ? sub : 'sittings' };
    }
    const [route, setRoute] = useState(read);
    const pageNames = pages.join('/');
    useEffect(() => {
        function restore() { setRoute(read()); }
        window.addEventListener('hashchange', restore);
        return () => window.removeEventListener('hashchange', restore);
    }, [pageNames]);
    function go(page: string, tab: string) {
        const hash = '#' + page + (page === 'sittings' && tab !== 'sittings' ? '/' + tab : '');
        if (location.hash !== hash) history.pushState(null, '', hash);
        setRoute({ page, tab });
    }
    return { ...route, setPage: (page: string) => go(page, route.tab), setTab: (tab: string) => go('sittings', tab) };
}
