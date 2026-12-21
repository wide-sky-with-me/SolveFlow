import { isStandaloneMath } from './standalone-math.js';
import { memo, useSyncExternalStore } from 'react';
import { normalizeMathDelimiters } from '@solveflow/contracts/math-text';

// Reveal the question and its options together when the shared renderer arrives.
// Keep a real paragraph during loading so tabs and keyboard focus stay in place.
type Renderer = typeof import('@solveflow/web-ui/rich-text').RichText;
let renderer: Renderer | null = null;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();
const currentRenderer = () => renderer;
function subscribe(notify: () => void) {
    if (renderer) return () => {};
    listeners.add(notify);
    loading ??= import('@solveflow/web-ui/rich-text').then(
        module => { renderer = module.RichText; },
        () => { renderer = ({ text }) => <p className="plain-answer" title="排版组件加载失败，已显示纯文本">{text}</p>; },
    ).then(() => {
        for (const listener of listeners) listener();
        listeners.clear();
    });
    return () => { listeners.delete(notify); };
}

export const RichText = memo(function RichText({ text }: { text: string }) {
    const Render = useSyncExternalStore(subscribe, currentRenderer);
    if (!Render) return <p className="plain-answer">{text}</p>;
    if (isStandaloneMath(text)) return <Render text={`$${text.trim()}$`}/>;
    return <Render text={normalizeMathDelimiters(text, { bareArithmetic: true })}/>;
});
