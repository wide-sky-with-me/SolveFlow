type Tab<T> = { value: T; label: string };

export function ManagementTabs<T extends string>({ label, tabs, value, onChange, className = '', id, disabled }: {
    label: string;
    tabs: readonly Tab<T>[];
    value: T;
    onChange: (value: T) => void;
    className?: string;
    id?: string;
    disabled?: boolean;
}) {
    return <div className={'management-tabs ' + className} role="tablist" aria-label={label} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        const current = buttons.findIndex(tab => tab === event.target);
        if (current < 0) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
            : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
    }}>
      {tabs.map(tab => <button type="button" key={tab.value} role="tab"
        id={id && id + '-' + tab.value} aria-controls={id && id + '-' + tab.value + '-panel'}
        aria-selected={value === tab.value} tabIndex={value === tab.value ? 0 : -1}
        disabled={disabled} onClick={() => onChange(tab.value)}>
        {tab.label}
      </button>)}
    </div>;
}
