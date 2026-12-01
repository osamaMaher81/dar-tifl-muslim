export const ratings = ['ممتاز', 'جيد جدا', 'جيد مرتفع', 'جيد', 'ضعيف', 'متوسط', 'إعادة'];
export const revisionTypes = ['ماضي قريب', 'ماضي بعيد'];
export const planTypes = ['جديد', 'ماضي قريب', 'ماضي بعيد'];

type LearningSummaryData = {
    due?: string;
    from?: string | number;
    from_surah?: string;
    plan_type?: string;
    rating?: string;
    revision_type?: string;
    score?: number | string | null;
    surah?: string;
    text?: string;
    title?: string;
    to?: string | number;
    to_surah?: string;
};

export function learningSummary(kind: string, d: LearningSummaryData) {
    const scope = kind === 'assessment' && d.from_surah ? `من سورة ${d.from_surah} إلى سورة ${d.to_surah}` :
        d.surah ? kind === 'revision' || kind === 'plan' && revisionTypes.includes(d.plan_type || '')
            ? d.surah
            : `${d.surah} · الآيات ${d.from} – ${d.to}` : d.title || d.text || '';
    const type = kind === 'revision' ? d.revision_type : kind === 'plan' ? d.plan_type : '';
    const score = kind === 'assessment' ? d.score : undefined;
    return [type, scope, d.rating, score !== undefined && score !== '' && score !== null ? `${score}٪` : null, d.due && kind !== 'plan' ? `الموعد ${d.due}` : null].filter(Boolean).join(' · ');
}
