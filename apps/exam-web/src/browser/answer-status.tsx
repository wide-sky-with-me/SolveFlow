import type { QuestionLevel } from '@solveflow/contracts/managed-exam';
import { Icon } from '@solveflow/web-ui/icons';

const levels = {
    easy: { label: '简单', tone: 'green' },
    medium: { label: '中等', tone: 'orange' },
    hard: { label: '困难', tone: 'red' },
} satisfies Record<QuestionLevel, { label: string; tone: string }>;

export function AnswerStatus({ answer, level }: {
    answer: { verified: boolean; humanConfirmed?: boolean; simulated?: boolean };
    level: QuestionLevel | undefined;
}) {
    if (answer.humanConfirmed) return <span className="badge">老师已确认</span>;
    if (answer.simulated) return <span className="badge">错题模拟</span>;
    if (!answer.verified) return <span className="badge amber">待核验</span>;
    const rating = level && levels[level];
    return <span className="answer-status">
        {rating && <span className={'badge ' + rating.tone} aria-label={'题目难度：' + rating.label}>{rating.label}</span>}
        <span className="badge green"><Icon name="check"/>AI 已核验</span>
    </span>;
}
