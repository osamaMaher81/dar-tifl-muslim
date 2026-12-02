'use client';
import React, {useEffect, useRef, useState} from 'react';
import {ArrowRight, BookOpen, Check, ChevronLeft, Clock, LoaderCircle, Save, Search} from 'lucide-react';
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from '@/components/ui/select';
import {toast} from 'sonner';
import {learningSummary, planTypes, ratings, revisionTypes} from '@/lib/learning';
import {searchSurahs, surahByName} from '@/lib/quran';

type LearningData = {
    attendance?: string;
    check_in?: string;
    check_out?: string;
    from?: string;
    from_surah?: string;
    notes?: string;
    plan_type?: string;
    previous_plan_id?: string;
    rating?: string;
    revision_type?: string;
    score?: number | string;
    surah?: string;
    text?: string;
    title?: string;
    to?: string;
    to_surah?: string;
};
type LessonUser = {id: string; name: string; role: string};
type LessonCircle = {id: string; name: string; status: string};
type LessonStudent = {id: string; name: string; level: string; circle_id: string; status: string};
type LessonAssignment = {circle_id: string; user_id: string};
type LessonRecord = {
    id: string;
    kind: string;
    student_id: string | null;
    circle_id: string | null;
    user_id: string | null;
    date: string;
    status: string;
    data: LearningData & {check_out?: string; previous_plan_id?: string};
};
type LessonEntry = {key: string; kind: string; previousPlanId?: string; sourcePlanId?: string; data: LearningData};
type LessonDraft = {attendance?: string; check_in?: string; check_out?: string; entries?: LessonEntry[]};
type LessonState = {
    circles: LessonCircle[];
    assignments: LessonAssignment[];
    students: LessonStudent[];
    records: LessonRecord[];
    user: LessonUser;
};
type TeacherLessonProps = {
    state: LessonState;
    refresh: () => Promise<void>;
    call: (action: string, data: object) => Promise<unknown>;
    onOpen: (action: string, data: Record<string, unknown>) => void;
};
type LessonGroup = {id: string; kind: string; title: string; type?: string};

function findPriorPlans(records: LessonRecord[], studentId: string, day: string) {
    const transferredPlanIds = new Set(records.map(record => record.data.previous_plan_id).filter(Boolean));
    const lessonRecords = records.filter(r => r.status !== 'void' && r.student_id === studentId &&
        ['attendance', 'memorization', 'revision', 'plan', 'assessment'].includes(r.kind) && r.date < day);
    const latestDate = lessonRecords.reduce((latest, record) => record.date > latest ? record.date : latest, '');
    const latestRecords = lessonRecords.filter(record => record.date === latestDate);
    const latestAttendance = latestRecords.find(record => record.kind === 'attendance');
    const sourcePlans = latestAttendance && ['غائب', 'بعذر'].includes(latestAttendance.data.attendance || '')
        ? lessonRecords.filter(record => record.kind === 'plan' && record.date < latestDate &&
            ['assigned', 'completed'].includes(record.status) && !transferredPlanIds.has(record.id))
        : latestRecords.filter(record => record.kind === 'plan' && ['assigned', 'completed'].includes(record.status) &&
            !transferredPlanIds.has(record.id));
    if (sourcePlans.length) {
        const sourceDate = sourcePlans.reduce((latest, plan) => plan.date > latest ? plan.date : latest, '');
        return sourcePlans.filter(plan => plan.date === sourceDate);
    }
    return [];
}

function appendPriorPlanEntries(entries: LessonEntry[], plans: LessonRecord[], saved: LessonRecord[]) {
    const alreadyTransferred = new Set(saved.map(record => record.data.previous_plan_id).filter(Boolean));
    const inDraft = new Set(entries.map(entry => entry.previousPlanId).filter(Boolean));
    const additions = plans.filter(plan => !alreadyTransferred.has(plan.id) && !inDraft.has(plan.id)).map(plan => {
        const planType = plan.data.plan_type || 'جديد';
        const isRevision = planType === 'ماضي قريب' || planType === 'ماضي بعيد';
        return {
            key: crypto.randomUUID(),
            kind: isRevision ? 'revision' : 'memorization',
            previousPlanId: plan.id,
            sourcePlanId: plan.id,
            data: {
                surah: plan.data.surah,
                ...(isRevision ? {revision_type: planType} : {from: plan.data.from, to: plan.data.to}),
                notes: plan.data.notes
            }
        };
    });
    return additions.length ? [...entries, ...additions] : entries;
}

const cairoDay = () => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
}).format(new Date());
const clock = () => new Date().toLocaleTimeString('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit'
});
function Picker({value, onChange, options, label}: {
    value?: string;
    onChange: (value: string) => void;
    options: {id: string; name: string}[];
    label: string;
}) {
    return <Select dir="rtl" value={value || '__none'}
                   onValueChange={v => onChange(v === '__none' ? '' : v)}><SelectTrigger aria-label={label}><SelectValue
        placeholder={label}/></SelectTrigger><SelectContent><SelectItem
        value="__none">{label}</SelectItem>{options.map(o => <SelectItem key={o.id}
                                                                                value={o.id}>{o.name}</SelectItem>)}
    </SelectContent></Select>;
}

export default function TeacherLesson({state, refresh, call, onOpen}: TeacherLessonProps) {
    const circles = state.circles.filter(c => c.status === 'active' && state.assignments.some(a => a.circle_id === c.id && a.user_id === state.user.id));
    const lessonSessionKey = `teacher.lesson.${state.user.id}`;
    const [circle, setCircle] = useState(() => {
        if (typeof window === 'undefined') return circles[0]?.id || '';
        const saved = sessionStorage.getItem(lessonSessionKey + '.circle');
        return saved && circles.some(c => c.id === saved) ? saved : circles[0]?.id || '';
    }), [day, setDay] = useState(() => {
        if (typeof window === 'undefined') return cairoDay();
        const saved = sessionStorage.getItem(lessonSessionKey + '.day');
        return /^\d{4}-\d{2}-\d{2}$/.test(saved || '') ? saved! : cairoDay();
    }), [studentId, setStudentId] = useState(''), [query, setQuery] = useState(''), [drafts, setDrafts] = useState<Record<string, LessonDraft>>({}), [busy, setBusy] = useState(false), [error, setError] = useState('');
    const saving = useRef(false), heading = useRef<HTMLHeadingElement>(null);
    const students = state.students.filter(s => s.circle_id === circle && s.status === 'active').sort((a, b) => a.name.localeCompare(b.name, 'ar'));
    const student = students.find(s => s.id === studentId), key = studentId + '|' + day,
        draft = drafts[key] || {};
    const records = state.records.filter(r => r.status !== 'void'),
        saved = records.filter(r => r.student_id === studentId && r.date === day);
    const attendance = saved.find(r => r.kind === 'attendance'),
        attendanceStatus = attendance?.data.attendance || draft.attendance || '',
        present = ['حاضر', 'متأخر'].includes(attendanceStatus);
    const priorPlans = findPriorPlans(records, studentId, day);
    const open = records.find(r => r.kind === 'staff_attendance' && r.user_id === state.user.id && r.status === 'open');
    const closed = records.some(r => r.kind === 'staff_attendance' && r.user_id === state.user.id && r.circle_id === circle && r.date === cairoDay());
    const done = students.filter(s => records.some(r => r.student_id === s.id && r.date === day && r.kind === 'attendance')).length;
    const dirty = Object.keys(drafts).length > 0;
    useEffect(() => {
        const warn = (e: BeforeUnloadEvent) => {
            if (dirty) {
                e.preventDefault();
                e.returnValue = '';
            }
        };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [dirty]);

    function update(v: Partial<LessonDraft>) {
        setDrafts(old => ({...old, [key]: {...old[key], ...v}}));
        setError('');
    }

    function choose(id: string) {
        const selectedKey = id + '|' + day;
        const selectedRecords = records.filter(r => r.student_id === id && r.date === day);
        const selectedAttendance = selectedRecords.find(r => r.kind === 'attendance');
        if (['حاضر', 'متأخر'].includes(selectedAttendance?.data.attendance || '')) {
            const selectedPlans = findPriorPlans(records, id, day);
            if (selectedPlans.length) setDrafts(current => {
                const currentDraft = current[selectedKey] || {};
                const currentEntries = currentDraft.entries || [];
                const entries = appendPriorPlanEntries(currentEntries, selectedPlans, selectedRecords);
                return entries === currentEntries ? current : {
                    ...current,
                    [selectedKey]: {...currentDraft, entries}
                };
            });
        }
        setStudentId(id);
        setError('');
        requestAnimationFrame(() => heading.current?.focus());
    }

    function markAttendance(status: string) {
        const entries = appendPriorPlanEntries(
            draft.entries || [],
            ['حاضر', 'متأخر'].includes(status) ? priorPlans : [],
            saved
        );
        update({attendance: status, entries});
    }

    async function staff() {
        if (saving.current) return;
        saving.current = true;
        setBusy(true);
        try {
            await call('staff_attendance', {mode: open ? 'out' : 'in', circle_id: circle});
            await refresh();
            toast.success(open ? 'تم إنهاء الحلقة وتسجيل الانصراف' : 'تم تسجيل حضورك للحلقة');
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'تعذر تسجيل الحضور');
        } finally {
            saving.current = false;
            setBusy(false);
        }
    }

    async function save(e: React.FormEvent) {
        e.preventDefault();
        if (saving.current) return;
        saving.current = true;
        setBusy(true);
        setError('');
        try {
            if (!student) return;
            const payload: {student_id: string; circle_id: string; date: string; attendance?: Record<string, string>; entries?: LessonEntry[]} = {student_id: student.id, circle_id: circle, date: day};
            if (!attendance) payload.attendance = {
                attendance: draft.attendance || '',
                check_in: draft.check_in || '',
                check_out: draft.check_out || ''
            };
            const entries = (draft.entries || []).filter(x => x.kind === 'plan' || present).map(entry => ({
                ...entry,
                previousPlanId: entry.sourcePlanId
            }));
            if (entries.length) payload.entries = entries;
            if (Object.keys(payload).length === 3) {
                toast.info('لا توجد بيانات جديدة للحفظ');
                return;
            }
            await call('lesson', payload);
            setDrafts(old => {
                const copy = {...old};
                delete copy[key];
                return copy;
            });
            await refresh();
            toast.success('تم حفظ متابعة ' + student.name);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'تعذر حفظ المتابعة');
        } finally {
            saving.current = false;
            setBusy(false);
        }
    }

    const next = students[students.findIndex(s => s.id === studentId) + 1];
    return <div className="lesson-workspace">
        <section className="lesson-controls panel"><label>الحلقة<Picker value={circle} onChange={(v: string) => {
            setCircle(v);
            if (typeof window !== 'undefined') sessionStorage.setItem(lessonSessionKey + '.circle', v);
            setStudentId('');
            setQuery('');
            setError('');
        }} options={circles} label="اختر الحلقة"/></label><label>تاريخ المتابعة<input type="date" value={day}
                                                                                      onChange={e => {
                                                                                          const nextDay = e.target.value;
                                                                                          setDay(nextDay);
                                                                                          if (typeof window !== 'undefined') sessionStorage.setItem(lessonSessionKey + '.day', nextDay);
                                                                                          setError('');
                                                                                      }} required/></label>
            <div className="lesson-count"><strong>{done} / {students.length}</strong><span>تم تسجيل حضورهم</span></div>
            <button type="button" className="secondary" onClick={() => onOpen('precreate_student', {circle_id: circle, status: 'active'})}>إضافة طالب بكود تفعيل</button>
        </section>
        <section className="lesson-clock"><Clock size={22}/>
            <div>
                <strong>{open ? 'أنت حاضر الآن في ' + (state.circles.find(c => c.id === open.circle_id)?.name || 'الحلقة') : closed ? 'تم تسجيل حضورك لهذه الحلقة اليوم' : 'سجّل حضورك للحلقة اليوم'}</strong><small>مرتب
                الحلقات يُحسب من حضورك وانصرافك، وليس من عدد الطلاب.</small></div>
            <button className={open ? 'secondary' : 'primary'} disabled={busy || !circle || (!open && closed)}
                    onClick={staff}>{open ? 'إنهاء الحلقة والانصراف' : closed ? 'الحضور مسجل' : 'بدء الحلقة'}</button>
        </section>
        {!circles.length ?
            <div className="panel empty"><BookOpen/><h2>لم تُسند إليك حلقة نشطة بعد</h2><p>تواصل مع الإدارة لإسناد
                حلقتك.</p></div> : <div className={'lesson-columns ' + (student ? 'has-student' : '')}>
                <aside className="lesson-roster panel">
                    <div className="lesson-roster-head"><h2>طلاب الحلقة</h2><span>{students.length} طالب</span></div>
                    <div className="searchbox"><Search size={18}/><input aria-label="ابحث عن طالب"
                                                                         placeholder="ابحث باسم الطالب" value={query}
                                                                         onChange={e => setQuery(e.target.value)}/>
                    </div>
                    <div
                        className="lesson-student-list">{students.filter(s => s.name.includes(query)).map(s => {
                        const a = records.find(r => r.student_id === s.id && r.date === day && r.kind === 'attendance');
                        return <button key={s.id} className={'lesson-student ' + (studentId === s.id ? 'selected' : '')}
                                       onClick={() => choose(s.id)} aria-pressed={studentId === s.id}><span
                            className="lesson-initial">{s.name.slice(0, 1)}</span><span><strong>{s.name}</strong><small>{drafts[s.id + '|' + day] ? 'تعديلات لم تُحفظ' : a?.data.attendance || 'لم يُسجل بعد'}</small></span>{a ?
                            <Check size={18}/> : <ChevronLeft size={18}/>}</button>;
                    })}{!students.length && <p className="lesson-empty">لا يوجد طلاب نشطون في هذه
                        الحلقة.</p>}{students.length > 0 && !students.some(s => s.name.includes(query)) &&
                        <p className="lesson-empty">لا يوجد طالب بهذا الاسم.</p>}</div>
                </aside>
                {!student ? <section className="lesson-placeholder panel"><BookOpen size={32}/><h2>اختر طالبًا لبدء
                        المتابعة</h2><p>سجّل حضوره وتسميعه والمطلوب القادم في مكان واحد.</p></section> :
                    <form className="lesson-card panel" onSubmit={save}>
                        <header className="lesson-card-head">
                            <button type="button" className="text-btn" onClick={() => setStudentId('')}><ArrowRight
                                size={18}/> الطلاب
                            </button>
                            <h2 ref={heading} tabIndex={-1}>{student.name}</h2><span>{student.level}</span></header>
                        <fieldset disabled={busy} className="lesson-fields">
                            <section className="lesson-block"><h3><span>٠</span> المطلوب السابق</h3>{priorPlans.length ? priorPlans.map(r => <div className="lesson-saved" key={r.id}><BookOpen size={17}/><span>{learningSummary('plan', r.data)}<small>سُجل في {r.date}</small></span></div>) : <p className="lesson-hint">لا يوجد مطلوب سابق مسجل لهذا الطالب.</p>}</section>
                            <section className="lesson-block"><h3><span>١</span> حضور الطالب</h3>{attendance ?
                                <div className="lesson-saved"><Check
                                    size={17}/><span>{attendance.data.attendance} {attendance.data.check_in && ' · ' + attendance.data.check_in} {attendance.data.check_out && ' — ' + attendance.data.check_out}</span>{(attendance.data.attendance === 'حاضر' || attendance.data.attendance === 'متأخر') && !attendance.data.check_out &&
                                    <button type="button" className="text-btn"
                                            onClick={() => onOpen('checkout', {id: attendance.id, time: clock()})}>تسجيل
                                        انصراف</button>}</div> : <>
                                    <div className="lesson-attendance" role="group"
                                         aria-label="حالة حضور الطالب">{['حاضر', 'متأخر', 'غائب', 'بعذر'].map(v =>
                                        <button type="button" key={v} aria-pressed={draft.attendance === v}
                                                className={draft.attendance === v ? 'selected' : ''}
                                                onClick={() => markAttendance(v)}>{v}</button>)}</div>
                                    {present && <details className="lesson-times">
                                        <summary>وقت الحضور والانصراف</summary>
                                        <div className="lesson-range"><label>الحضور<input type="time"
                                                                                          value={draft.check_in || ''}
                                                                                          onChange={e => update({check_in: e.target.value})}/></label><label>الانصراف<input
                                            type="time" value={draft.check_out || ''}
                                            onChange={e => update({check_out: e.target.value})}/></label></div>
                                    </details>}</>}</section>
                            {[
                                {id: 'memorization', kind: 'memorization', title: 'تسميع الجديد'},
                                {id: 'near', kind: 'revision', type: 'ماضي قريب', title: 'الماضي القريب'},
                                {id: 'far', kind: 'revision', type: 'ماضي بعيد', title: 'الماضي البعيد'},
                                {id: 'assessment', kind: 'assessment', title: 'الاختبار'},
                                {id: 'plan', kind: 'plan', title: 'مطلوب الحلقة القادمة'}
                            ].map((group: LessonGroup, i) => {
                                const rows = saved.filter(r => r.kind === group.kind && (!group.type || r.data.revision_type === group.type || (!r.data.revision_type && group.id === 'near')));
                                const entries = (draft.entries || []).filter(x => x.kind === group.kind && (!group.type || x.data.revision_type === group.type));
                                const allowed = group.kind === 'plan' || present;
                                return <section className="lesson-block" key={group.id}>
                                    <div className="lesson-block-title"><h3><span>{i + 2}</span>{group.title}</h3>{allowed && group.id === 'near' && <button type="button" className="lesson-surah-plus" aria-label="إضافة سورة للماضي القريب" onClick={() => update({entries: [...(draft.entries || []), {key: crypto.randomUUID(), kind: 'revision', data: {revision_type: 'ماضي قريب'}}]})}>+</button>}</div>
                                    {rows.map(r => <div className="lesson-saved" key={r.id}><Check
                                        size={17}/><span>{learningSummary(r.kind, r.data)}{r.data.notes &&
                                        <small>{r.data.notes}</small>}</span>
                                    </div>)}{allowed && entries.map((entry, index: number) => <LearningEntry
                                    key={entry.key} entry={entry} index={index}
                                    onChange={data => update({
                                        entries: (draft.entries || []).map(x => x.key === entry.key ? {
                                            ...x,
                                            data,
                                            ...(x.previousPlanId ? {sourcePlanId: x.previousPlanId} : {})
                                        } : x)
                                    })}
                                    onRemove={() => update({entries: (draft.entries || []).filter(x => x.key !== entry.key)})}/>)}{allowed && group.id !== 'near' ?
                                    <button type="button" className="secondary lesson-add" onClick={() => update({
                                        entries: [...(draft.entries || []), {
                                            key: crypto.randomUUID(),
                                            kind: group.kind,
                                            data: {...(group.type ? {revision_type: group.type} : {}), ...(group.kind === 'plan' ? {plan_type: 'جديد'} : {})}
                                        }]
                                    })}>+ {group.kind === 'assessment' ? 'إضافة اختبار' : group.kind === 'plan' ? 'إضافة مطلوب' : 'إضافة مقطع'}</button> : allowed ? null :
                                    <p className="lesson-hint">متاح للطالب الحاضر أو المتأخر.</p>}</section>;
                            })}

                        </fieldset>
                        {error && <p className="form-error" role="alert">{error}</p>}
                        <div className="lesson-save">
                            <button className="primary" disabled={busy || (!attendance && !draft.attendance)}
                                    type="submit">{busy ? <LoaderCircle className="animate-spin" size={18}/> :
                                <Save size={18}/>} حفظ المتابعة
                            </button>
                            {next && <button className="secondary" type="button" disabled={busy}
                                             onClick={() => choose(next.id)}>الطالب التالي <ChevronLeft size={18}/>
                            </button>}<small
                            role="status">{drafts[key] ? 'التعديلات لم تُحفظ بعد' : 'السجلات المحفوظة تظهر للطالب وولي أمره'}</small>
                        </div>
                    </form>}</div>}
    </div>;
}

function LearningEntry({entry, index, onChange, onRemove}: {
    entry: LessonEntry;
    index: number;
    onChange: (data: LearningData) => void;
    onRemove: () => void;
}) {
    const v = entry.data, kind = entry.kind;
    const set = (name: string, value: string) => onChange({...v, [name]: value});
    const selectedSurah = surahByName(v.surah);
    const listId = `surah-${entry.key}`;
    return <div className="learning-entry">
        <div className="spread"><strong>{kind === 'assessment' ? 'اختبار' : 'مقطع'} {index + 1}</strong>
            <button type="button" className="text-btn danger-text" onClick={onRemove}>إزالة</button>
        </div>
        <div className="lesson-learning">
            {kind === 'plan' &&
                <label>نوع المطلوب<Picker value={v.plan_type} onChange={(x: string) => onChange({
                    ...v,
                    plan_type: x,
                    ...(revisionTypes.includes(x) ? {from: undefined, to: undefined} : {})
                })}
                                          options={planTypes.map(x => ({id: x, name: x}))}
                                          label="نوع المطلوب"/></label>}
            {kind === 'assessment' ?
                <div className="lesson-range">
                    <label>من سورة<input required list={listId + '-from'} maxLength={120} value={v.from_surah || ''} onChange={e => set('from_surah', e.target.value)}/><SurahOptions id={listId + '-from'} query={v.from_surah || ''}/></label>
                    <label>إلى سورة<input required list={listId + '-to'} maxLength={120} value={v.to_surah || ''} onChange={e => set('to_surah', e.target.value)}/><SurahOptions id={listId + '-to'} query={v.to_surah || ''}/></label>
                </div> :
                <>
                    <label>السورة<input required list={listId} maxLength={120} value={v.surah || ''} onChange={e => set('surah', e.target.value)} placeholder="اكتب اسم السورة"/><SurahOptions id={listId} query={v.surah || ''}/></label>
                    {kind !== 'revision' && !(kind === 'plan' && revisionTypes.includes(v.plan_type || '')) && <div className="lesson-range">
                        <label>من آية<input required type="number" inputMode="numeric" min="1" max={selectedSurah?.verses || 286} value={v.from || ''} onChange={e => set('from', e.target.value)}/></label>
                        <label>إلى آية<input required type="number" inputMode="numeric" min={v.from || 1} max={selectedSurah?.verses || 286} value={v.to || ''} onChange={e => set('to', e.target.value)}/></label>
                    </div>}
                </>
            }
            {['memorization', 'revision'].includes(kind) &&
                <label>التقدير<Picker value={v.rating} onChange={(x: string) => set('rating', x)}
                                      options={ratings.map(x => ({id: x, name: x}))} label="اختر التقدير"/></label>}
            {kind === 'assessment' &&
                <label>نتيجة الاختبار ٪<input type="number"
                                                                                                     min="0" max="100"
                                                                                                     step="0.01"
                                                                                                     inputMode="decimal"
                                                                                                     required
                                                                                                     value={v.score ?? ''}
                                                                                                     onChange={e => set('score', e.target.value)}/></label>}
            <details>
                <summary>ملاحظات</summary>
                <textarea aria-label="ملاحظات المقطع" maxLength={1000} rows={2} value={v.notes || ''}
                          onChange={e => set('notes', e.target.value)}/></details>
        </div>
    </div>;
}

function SurahOptions({id, query}: {id: string; query: string}) {
    return <datalist id={id}>{searchSurahs(query).map(s => <option key={s.number} value={s.name}>{s.number}. {s.name} — {s.verses} آية</option>)}</datalist>;
}
