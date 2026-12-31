import { ManagementTabs } from './management-tabs.js';

export type ReviewMode = 'ai' | 'manual' | 'message';

const modes = [
    { value: 'ai', label: 'AI 答题' },
    { value: 'manual', label: '手动作答' },
    { value: 'message', label: '发消息' },
] as const;

export function ReviewModeTabs({ id, value, disabled, onChange }: {
    id: string;
    value: ReviewMode;
    disabled: boolean;
    onChange: (value: ReviewMode) => void;
}) {
    return <ManagementTabs label="题目处理" className="review-mode-tabs" tabs={modes}
        id={id} value={value} disabled={disabled} onChange={onChange}/>;
}
