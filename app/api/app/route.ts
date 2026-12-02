import {clientIp, cookieSecurity, requestOrigin} from '@/runtime/config.mjs';
import {checkPhoneCode, normalizePhone, otpChannel, otpConfigured, sendPhoneCode} from '@/lib/phone-verification';
import {planTypes, ratings, revisionTypes} from '@/lib/learning';
import {surahByName} from '@/lib/quran';
import {all, auditStmt, bucket, database, now, one, parse, recordStmt, statement, uid} from '@/db/store';

export const runtime = 'nodejs';

export const dynamic = 'force-dynamic';
const roles = ['admin', 'sheikh', 'assistant', 'student', 'parent'];
type UserRow = {
    id: string;
    name: string;
    phone: string;
    password: string;
    role: string;
    status: string;
    platform_id: string | null;
    details: string;
    created: string;
};
type StudentRow = {
    id: string;
    name: string;
    phone: string | null;
    circle_id: string | null;
    level: string;
    status: string;
    details: string;
    created: string;
};
type CircleRow = {
    id: string;
    name: string;
    level: string;
    type: string;
    schedule: string;
    capacity: number;
    status: string;
    details: string;
    created: string;
};
type RecordRow = {
    id: string;
    kind: string;
    student_id: string | null;
    circle_id: string | null;
    user_id: string | null;
    actor_id: string;
    parent_id: string | null;
    date: string;
    status: string;
    amount: number;
    data: string;
    created: string;
};
type ParsedRecord = Omit<RecordRow, 'data'> & {data: Record<string, unknown>};
type InputData = Record<string, unknown>;
type Statement = ReturnType<typeof statement>;
type LessonItem = {
    kind: string;
    key?: string;
    sourcePlanId?: string;
    data: Record<string, unknown>;
    status: string;
};
type SalaryLine = {
    attendance_id: string;
    circle_id: string | null;
    circle_name: string;
    date: string;
    sessions: number;
    rate: number;
    amount: number;
};
type BackupSnapshot = {version?: number; created?: string; [key: string]: unknown};
const isStaff = (u: UserRow) => ['sheikh', 'assistant'].includes(u.role);

class AppError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

function need(ok: unknown, msg = 'البيانات غير صحيحة', status = 400): asserts ok {
    if (!ok) throw new AppError(msg, status);
}
type BatchOutcome = {changes: number | bigint};
const str = (v: unknown, max = 3000) => String(v ?? '').trim().slice(0, max);
const inputObject = (v: unknown): InputData => v && typeof v === 'object' && !Array.isArray(v)
    ? v as InputData
    : {};
const pick = (v: unknown, values: string[]): string => {
    need(typeof v === 'string' && values.includes(v));
    return v;
};
const enc = new TextEncoder();
const toOrigin = (v: string | null) => {
    if (!v) return null;
    try {
        return new URL(v).origin;
    } catch {
        return null;
    }
};

const firstHeaderValue = (v: string | null) => v?.split(',')[0]?.trim() || '';

function allowedOrigin(req: Request) {
    const allowed = new Set<string>([requestOrigin(), toOrigin(req.url)].filter(Boolean) as string[]);
    const host = firstHeaderValue(req.headers.get('x-forwarded-host')) || firstHeaderValue(req.headers.get('host'));
    const proto = firstHeaderValue(req.headers.get('x-forwarded-proto')) || (toOrigin(req.url)?.split(':')[0] || 'http');
    if (host) {
        allowed.add(`${proto}://${host}`);
        allowed.add(`https://${host}`);
        allowed.add(`http://${host}`);
    }
    const origin = toOrigin(req.headers.get('origin'));
    if (origin) return allowed.has(origin);
    const refererOrigin = toOrigin(req.headers.get('referer'));
    return !!refererOrigin && allowed.has(refererOrigin);
}

async function digest(s: string) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))).map(x => x.toString(16).padStart(2, '0')).join('');
}

async function activationCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 20; attempt++) {
        const bytes = crypto.getRandomValues(new Uint8Array(10));
        const code = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
        const codeHash = await digest(code);
        const duplicate = await one("SELECT id FROM records WHERE kind='activation_code' AND json_extract(data,'$.code_hash')=?", codeHash);
        if (!duplicate) return {code, codeHash};
    }
    throw new AppError('تعذر إصدار كود فريد؛ حاول مرة أخرى', 500);
}

async function hash(password: string, salt = uid()) {
    const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({
        name: 'PBKDF2',
        salt: enc.encode(salt),
        iterations: 100000,
        hash: 'SHA-256'
    }, key, 256);
    return salt + ':' + Array.from(new Uint8Array(bits)).map(x => x.toString(16).padStart(2, '0')).join('');
}

function safe(u: UserRow | null | undefined) {
    if (!u) return null;
    const rest = Object.fromEntries(Object.entries(u).filter(([key]) => key !== 'password' && key !== 'platform_id'));
    return parse(rest);
}

async function actor(req: Request): Promise<UserRow>;
async function actor(req: Request, required: true): Promise<UserRow>;
async function actor(req: Request, required: false): Promise<UserRow | null>;
async function actor(req: Request, required = true): Promise<UserRow | null> {
    const token = req.headers.get('cookie')?.match(/(?:^|;\s*)dar_session=([^;]+)/)?.[1];
    const u = token ? await one('SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.id=? AND s.expires>?', await digest(token), Date.now()) as UserRow | null : null;
    if (required) {
        need(u && u.status === 'active', 'سجل الدخول بحساب نشط أولًا', 401);
        return u;
    }
    return u?.status === 'active' ? u : null;
}

async function accessible(u: UserRow): Promise<StudentRow[]> {
    if (u.role === 'admin') return all("SELECT * FROM students");
    if (isStaff(u)) return all("SELECT s.* FROM students s JOIN assignments a ON a.circle_id=s.circle_id WHERE a.user_id=? AND s.status!='archived'", u.id);
    return all("SELECT s.* FROM students s JOIN links l ON l.student_id=s.id WHERE l.user_id=? AND s.status!='archived'", u.id);
}

async function studentAccess(u: UserRow, id: unknown): Promise<StudentRow> {
    const s = await one('SELECT * FROM students WHERE id=?', id) as StudentRow | null;
    need(s, 'الطالب غير موجود', 404);
    need(u.role === 'admin' || (await accessible(u)).some(x => x.id === id), 'غير مسموح بالوصول لهذا الطالب', 403);
    return s;
}

const admin = (u: UserRow) => need(u.role === 'admin', 'هذه العملية للإدارة فقط', 403);

async function circleAccess(u: UserRow, id: string) {
    need(await one('SELECT id FROM circles WHERE id=?', id), 'الحلقة غير موجودة');
    need(u.role === 'admin' || await one('SELECT id FROM assignments WHERE circle_id=? AND user_id=?', id, u.id), 'هذه الحلقة ليست ضمن حلقاتك', 403);
}

const money = (v: unknown) => {
    const n = Number(v);
    need(Number.isFinite(n) && n >= 0 && n <= 100000000, 'المبلغ غير صحيح');
    return Math.round(n * 100);
};
const date = (v: unknown) => {
    const s = str(v, 10);
    need(/^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)), 'حدد تاريخًا صحيحًا');
    return s;
};

function learningData(kind: string, v: InputData) {
    const value: Record<string, unknown> = {notes: str(v.notes, 1000)};
    const percentage = (input: unknown, required = false) => {
        need(!required || (input !== '' && input !== undefined && input !== null), 'اكتب النسبة المئوية');
        if (input === '' || input === undefined || input === null) return undefined;
        const n = Number(input);
        need(Number.isFinite(n) && n >= 0 && n <= 100, 'النسبة المئوية من 0 إلى 100');
        return n;
    };
    if (kind === 'assessment') {
        const fromSurah = surahByName(v.from_surah), toSurah = surahByName(v.to_surah);
        need(fromSurah && toSurah && fromSurah.number <= toSurah.number, 'حدد سورتي الاختبار بالترتيب الصحيح');
        value.from_surah = fromSurah!.name;
        value.to_surah = toSurah!.name;
        value.title = 'اختبار من ' + value.from_surah + ' إلى ' + value.to_surah;
        value.score = percentage(v.score, true);
        return value;
    }
    const surah = surahByName(v.surah);
    need(surah, 'اختر اسم سورة صحيحًا');
    Object.assign(value, {surah: surah!.name});
    if (kind === 'plan') {
        const planType = pick(v.plan_type || 'جديد', planTypes);
        value.plan_type = planType;
        if (!revisionTypes.includes(planType)) {
            const from = Number(v.from), to = Number(v.to);
            need(Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to >= from && to <= surah!.verses, 'راجع السورة والآيات');
            value.from = from;
            value.to = to;
        }
    } else if (kind === 'memorization') {
        const from = Number(v.from), to = Number(v.to);
        need(Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to >= from && to <= surah!.verses, 'راجع السورة والآيات');
        value.from = from;
        value.to = to;
        value.rating = pick(v.rating, ratings);
    } else {
        value.rating = pick(v.rating, ratings);
        if (kind === 'revision') {
            value.revision_type = pick(v.revision_type, revisionTypes);
            // Keep historic API imports valid; the retired value is no longer rendered in any UI.
            const legacyPercentage = percentage(v.percentage);
            if (legacyPercentage !== undefined) value.percentage = legacyPercentage;
        }
    }
    return value;
}

async function notifyStudent(actorId: string, sid: string, text: string) {
    const linked = await all("SELECT user_id FROM links WHERE student_id=?", sid);
    return linked.map(l => recordStmt(actorId, 'notification', {
        student_id: sid,
        user_id: l.user_id,
        data: {text},
        status: 'unread'
    }));
}

async function loginResponse(u: UserRow) {
    const token = uid() + uid();
    await database().batch([statement('INSERT INTO sessions VALUES(?,?,?)', await digest(token), u.id, Date.now() + 7 * 86400000)]);
    return Response.json({
        ok: true,
        user: safe(u)
    }, {
        headers: {
            'Set-Cookie': `dar_session=${token}; HttpOnly; ${cookieSecurity()}SameSite=Lax; Path=/; Max-Age=604800`,
            'Cache-Control': 'no-store'
        }
    });
}

async function throttle(key: string, limit: number, windowMs: number) {
    const id = await digest('limit:' + key);
    const n = Date.now();
    const row = await statement('INSERT INTO attempts VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=CASE WHEN expires<? THEN 1 ELSE count+1 END,expires=CASE WHEN expires<? THEN excluded.expires ELSE expires END RETURNING count', id, n + windowMs, n, n).first() as {count: number} | null;
    need(row && row.count <= limit, 'محاولات كثيرة؛ انتظر قليلًا قبل إعادة المحاولة', 429);
}

function portrait(input: unknown) {
    need(typeof input === 'string' && input.length < 2900000, 'ارفع صورة شخصية بحد أقصى 2 ميجابايت');
    const match = input.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
    need(match, 'الصورة غير صالحة');
    let bytes: Uint8Array;
    try {
        bytes = Uint8Array.from(atob(match[2]), c => c.charCodeAt(0));
    } catch {
        throw new AppError('الصورة غير صالحة');
    }
    need(bytes!.length > 12 && bytes!.length <= 2 * 1024 * 1024, 'حجم الصورة غير مناسب');
    const b = bytes!;
    const png = b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71;
    const jpeg = b[0] === 255 && b[1] === 216 && b[2] === 255;
    const webp = new TextDecoder().decode(b.slice(0, 4)) === 'RIFF' && new TextDecoder().decode(b.slice(8, 12)) === 'WEBP';
    need(match[1] === 'image/png' ? png : match[1] === 'image/jpeg' ? jpeg : webp, 'محتوى الصورة لا يطابق نوعها');
    return {bytes: b, type: match[1]};
}

async function get(req: Request) {
    const url = new URL(req.url);
    const action = url.searchParams.get('action') || 'state';
    if (action === 'signup_options') return {
        phone_verification: otpConfigured(),
        otp_channel: otpChannel(),
        circles: await all("SELECT c.id,c.name,COALESCE(NULLIF(trim(json_extract(c.details,'$.branch')),''),'الفرع الرئيسي') branch,EXISTS(SELECT 1 FROM assignments a JOIN users u ON u.id=a.user_id WHERE a.circle_id=c.id AND u.role='sheikh' AND u.status='active') has_teacher FROM circles c WHERE c.status='active' ORDER BY branch,c.name")
    };
    if (action === 'public') {
        return {
            circles: (await all("SELECT id,name,level,type,schedule,capacity FROM circles WHERE status='active'")),
            content: (await all("SELECT r.* FROM records r LEFT JOIN students s ON s.id=r.student_id WHERE r.kind='content' AND r.status='published' AND (r.student_id IS NULL OR json_extract(s.details,'$.consent')=1) ORDER BY r.date DESC")).map(parse),
            stats: await one("SELECT (SELECT count(*) FROM students WHERE status='active') students,(SELECT count(*) FROM circles WHERE status='active') circles,(SELECT count(*) FROM users WHERE role='sheikh' AND status='active') sheikhs")
        };
    }
    if (action === 'media') {
        const f = await one("SELECT f.* FROM files f JOIN records r ON json_extract(r.data,'$.receipt')=f.id LEFT JOIN students s ON s.id=r.student_id WHERE f.id=? AND r.kind='content' AND r.status='published' AND (r.student_id IS NULL OR json_extract(s.details,'$.consent')=1)", url.searchParams.get('id'));
        need(f, 'الصورة غير متاحة', 404);
        const file = await bucket().get(f.id);
        need(file, 'الصورة غير موجودة', 404);
        return new Response(file!.body, {
            headers: {
                'Content-Type': f.type,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
            }
        });
    }
    const u = await actor(req, false);
    if (action === 'state' && !u) return {
        user: null,
        setup: !(await one("SELECT id FROM users WHERE role='admin'")),
        canSetup: false
    };
    need(u, 'سجل الدخول أولًا', 401);
    if (action === 'avatar') {
        const target = await one('SELECT * FROM users WHERE id=?', url.searchParams.get('id'));
        need(target, 'الصورة غير متاحة', 404);
        const allowed = u.role === 'admin' || u.id === target.id || (u.role === 'sheikh' && ['student', 'parent'].includes(target.role) && await one("SELECT r.id FROM records r JOIN assignments a ON a.circle_id=r.circle_id WHERE r.kind='registration' AND r.user_id=? AND a.user_id=?", target.id, u.id));
        need(allowed, 'الصورة غير متاحة', 403);
        const id = JSON.parse(target.details).photo_id;
        need(id, 'لم تُضف صورة', 404);
        const file = await bucket().get(id);
        need(file, 'الصورة غير متاحة', 404);
        return new Response(file!.body, {
            headers: {
                'Content-Type': file!.httpMetadata?.contentType || 'image/jpeg',
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff'
            }
        });
    }
    if (action === 'file') {
        const f = await one('SELECT * FROM files WHERE id=?', url.searchParams.get('id'));
        need(f && (u.role === 'admin' || f.owner_id === u.id), 'غير مسموح', 403);
        const b = await bucket().get(f.id);
        need(b, 'الملف غير موجود', 404);
        return new Response(b!.body, {
            headers: {
                'Content-Type': f.type,
                'Content-Disposition': `inline; filename="receipt"`,
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff'
            }
        });
    }
    if (action === 'backup') {
        admin(u);
        const tables = ['users', 'circles', 'assignments', 'students', 'links', 'records', 'audit', 'files', 'settings'];
        const data: Record<string, unknown> = {version: 1, created: now()};
        for (const t of tables) data[t] = await all(`SELECT * FROM ${t}`);
        await database().batch([auditStmt(u.id, 'backup', 'system', null, {created: data.created})]);
        return data;
    }
    const ss = (await accessible(u)).map(parse);
    const cs = u.role === 'admin' ? await all("SELECT * FROM circles WHERE status!='archived'") : isStaff(u) ? await all('SELECT c.* FROM circles c JOIN assignments a ON a.circle_id=c.id WHERE a.user_id=?', u.id) : await all('SELECT DISTINCT c.* FROM circles c JOIN students s ON s.circle_id=c.id JOIN links l ON l.student_id=s.id WHERE l.user_id=?', u.id);
    let rec: RecordRow[];
    if (u.role === 'admin') rec = await all('SELECT * FROM records ORDER BY created DESC');
    else {
        const ids = ss.map(s => s.id);
        const placeholders = ids.map(() => '?').join(',') || 'NULL';
        rec = await all(`SELECT * FROM records WHERE (student_id IN (${placeholders}) AND kind IN ('attendance','memorization','revision','assessment','plan','subscription','payment','note','transfer','task','waitlist','activation_code')) OR (user_id=? AND kind IN ('notification','expense','staff_attendance','salary','salary_config')) OR (actor_id=? AND kind='activation_code') OR (kind='message' AND (user_id=? OR actor_id=? OR (user_id IS NULL AND (circle_id IS NULL OR circle_id IN (SELECT circle_id FROM assignments WHERE user_id=?))) OR (user_id IS NULL AND circle_id IN (SELECT s.circle_id FROM students s JOIN links l ON l.student_id=s.id WHERE l.user_id=?)))) ORDER BY created DESC`, ...ids, u.id, u.id, u.id, u.id, u.id, u.id);
    }
    const general = JSON.parse((await one("SELECT value FROM settings WHERE id='general'"))?.value || '{}');
    const restrictions: {student_id: string | null; amount: number; restricted: boolean}[] = [];
    if (['student', 'parent'].includes(u.role)) {
        for (const r of rec.filter(x => x.kind === 'subscription' && x.status !== 'void')) {
            const paid = rec.filter(x => x.kind === 'payment' && x.parent_id === r.id && x.status !== 'void').reduce((n, x) => n + x.amount, 0);
            const due = JSON.parse(r.data).due;
            if (paid < r.amount && Date.now() - Date.parse(due) > (Number(general.overdue_days) || 0) * 86400000) restrictions.push({
                student_id: r.student_id,
                amount: r.amount - paid,
                restricted: !!general.restrict_access
            });
        }
        if (general.restrict_access) {
            const ids = restrictions.map(x => x.student_id);
            rec = rec.filter(x => !ids.includes(x.student_id) || !['plan', 'memorization', 'revision', 'assessment'].includes(x.kind));
        }
    }
    if (isStaff(u)) rec = rec.filter(x => !['payment', 'subscription'].includes(x.kind));
    const circleIds = cs.map(c => c.id);
    const relevantAssignments = u.role === 'admin' ? await all('SELECT * FROM assignments') : circleIds.length ? await all(`SELECT * FROM assignments WHERE circle_id IN (${circleIds.map(() => '?').join(',')})`, ...circleIds) : [];
    const visibleIds = [...new Set([u.id, ...relevantAssignments.map(a => a.user_id), ...rec.map(r => r.actor_id)])];
    const directory = u.role === 'admin' ? (await all('SELECT * FROM users ORDER BY created DESC')).map(safe) : [safe(u), ...(await all(`SELECT id,name,role FROM users WHERE id IN (${visibleIds.map(() => '?').join(',')}) AND id!=?`, ...visibleIds, u.id)).map(x => ({
        ...x,
        details: {}
    }))];
    const requests = ['admin', 'sheikh'].includes(u.role) ? (await all(`SELECT r.*,t.name,t.phone,t.role,t.status account_status,json_extract(t.details,'$.photo_id') photo_id FROM records r JOIN users t ON t.id=r.user_id WHERE r.kind='registration' ${u.role === 'admin' ? '' : "AND t.role IN ('student','parent') AND r.circle_id IN (SELECT circle_id FROM assignments WHERE user_id=?)"} ORDER BY r.created DESC`, ...(u.role === 'admin' ? [] : [u.id]))).map(parse) : [];
    const safeRecords = rec.map(parse).map((r: ParsedRecord) => {
        if (r.kind !== 'activation_code' || ['admin', 'sheikh', 'assistant'].includes(u.role)) return r;
        const safeData = Object.fromEntries(Object.entries(r.data).filter(([key]) => key !== 'code' && key !== 'code_hash'));
        return {...r, data: safeData};
    });
    return {
        requests,
        restrictions,
        user: safe(u),
        students: ss,
        circles: cs.map(parse),
        records: safeRecords,
        users: directory,
        assignments: relevantAssignments,
        links: u.role === 'admin' ? await all('SELECT * FROM links') : await all('SELECT * FROM links WHERE user_id=?', u.id),
        audit: u.role === 'admin' ? await all('SELECT a.*,u.name actor FROM audit a JOIN users u ON u.id=a.actor_id ORDER BY a.created DESC LIMIT 1000') : [],
        settings: (await one("SELECT value FROM settings WHERE id='general'"))?.value || '{}'
    };
}

async function post(req: Request) {
    need(allowedOrigin(req), 'طلب غير مسموح', 403);
    need(Number(req.headers.get('content-length') || 0) < 9000000, 'الملف كبير جدًا');
    const contentType = req.headers.get('content-type') || '';
    if (contentType.includes('multipart/form-data')) {
        const u = await actor(req);
        const fd = await req.formData();
        const f = fd.get('file') as File;
        need(f && f.size > 0 && f.size <= 5 * 1024 * 1024 && ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(f.type), 'ارفع صورة أو PDF بحد أقصى 5 ميجابايت');
        const id = uid();
        await bucket().put(id, f.stream(), {httpMetadata: {contentType: f.type}});
        await database().batch([statement('INSERT INTO files VALUES(?,?,?,?,?)', id, u.id, str(f.name, 150), f.type, now())]);
        return {id};
    }
    const b = await req.json() as {action?: string; data?: InputData};
    const action = str(b.action);
    const d: InputData = b.data || {};
    need(action !== 'setup', 'إنشاء الإدارة يتم من لوحة أوامر السيرفر فقط', 403);
    if (['phone_send', 'phone_check'].includes(action)) {
        need(otpConfigured(), 'خدمة تأكيد الهاتف لم تُفعّل بعد؛ تواصل مع الإدارة', 503);
        const phone = normalizePhone(str(d.phone, 30));
        need(/^\+[1-9][0-9]{7,14}$/.test(phone), 'اكتب الهاتف مع كود الدولة');
        const ip = clientIp(req);
        await throttle('otp-ip:' + ip, action === 'phone_send' ? 10 : 30, 3600000);
        await database().batch([statement('DELETE FROM phone_tokens WHERE expires<?', Date.now())]);
        if (action === 'phone_send') {
            await throttle('otp-minute:' + phone, 1, 60000);
            await throttle('otp-hour:' + phone, 4, 3600000);
            await throttle('otp-total', 200, 86400000);
            try {
                await sendPhoneCode(phone);
            } catch {
                throw new AppError('تعذر إرسال الكود؛ راجع الرقم أو حاول لاحقًا', 502);
            }
            return {ok: true, message: 'تم إرسال كود التأكيد', retry_after: 60};
        }
        await throttle('otp-check:' + phone, 5, 900000);
        need(/^[0-9]{4,10}$/.test(str(d.code)), 'اكتب كود التأكيد الصحيح');
        let approved = false;
        try {
            approved = await checkPhoneCode(phone, str(d.code));
        } catch {
        }
        need(approved, 'الكود غير صحيح أو انتهت صلاحيته');
        const token = uid() + uid();
        await database().batch([statement('INSERT INTO phone_tokens VALUES(?,?,?,?)', await digest(token), phone, Date.now() + 600000, uid())]);
        return {ok: true, token};
    }
    if (['login', 'register', 'setup'].includes(action)) {
        const identifier = str(d.phone, 80).toLowerCase();
        const byUsername = action === 'login' && /^[a-z][a-z0-9_.-]{3,31}$/.test(identifier);
        const phone = byUsername ? identifier : normalizePhone(identifier);
        need(byUsername || /^\+?[0-9]{8,15}$/.test(phone), 'اكتب اسم المستخدم أو رقم هاتف صحيحًا');
        const password = str(d.password, 200);
        need(password.length >= 8, 'كلمة المرور لا تقل عن 8 أحرف');
        const key = await digest(phone + ':' + (clientIp(req)));
        const attempt = await one('SELECT * FROM attempts WHERE id=?', key);
        need(!attempt || attempt.expires < Date.now() || attempt.count < 5, 'محاولات كثيرة؛ حاول بعد 15 دقيقة', 429);
        await database().batch([statement('INSERT INTO attempts VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=CASE WHEN expires<? THEN 1 ELSE count+1 END,expires=CASE WHEN expires<? THEN excluded.expires ELSE expires END', key, Date.now() + 900000, Date.now(), Date.now())]);
        if (action === 'login') {
            const candidates = byUsername ? await all("SELECT * FROM users WHERE lower(json_extract(details,'$.username'))=?", identifier) : await all('SELECT * FROM users WHERE phone=? LIMIT 11', phone);
            const matches = [];
            for (const candidate of candidates) {
                if (await hash(password, candidate.password.split(':')[0]) === candidate.password) matches.push(candidate);
            }
            need(matches.length, 'بيانات الدخول غير صحيحة', 401);
            const matching = d.expected_role ? matches.filter(x => x.role === pick(d.expected_role, roles)) : matches;
            need(matching.length, 'هذا الحساب تابع لبوابة أخرى؛ اختر بوابة حسابك', 403);
            need(matching.length === 1, 'يوجد أكثر من حساب بنفس البيانات؛ استخدم اسم المستخدم الخاص بحسابك', 409);
            const u = matching[0];
            need(u.status === 'active', u.status === 'pending' ? 'حسابك قيد المراجعة؛ انتظر موافقة المسؤول' : 'الحساب غير نشط؛ تواصل مع الإدارة', 403);
            return loginResponse(u);
        }
        need(str(d.name).length >= 3, 'اكتب الاسم كاملًا');
        need(d.password === d.confirm, 'كلمتا المرور غير متطابقتين');
        const expectedRole = d.expected_role ? pick(d.expected_role, roles) : null;
        let role = expectedRole === 'admin' ? 'admin' : pick(d.role, ['student', 'parent', 'sheikh', 'assistant']);
        if (action === 'setup') {
            need(!await one("SELECT id FROM users WHERE role='admin'"), 'تم إعداد الإدارة بالفعل', 403);
            role = 'admin';
        }
        let activationPupil: StudentRow | null = null;
        let activationRecord: RecordRow | null = null;
        if (action === 'register' && role === 'student' && str(d.activation_code).length) {
            const code = str(d.activation_code, 20).replace(/\s|-|_/g, '').toUpperCase();
            activationRecord = await one("SELECT * FROM records WHERE kind='activation_code' AND status='active' AND json_extract(data,'$.code_hash')=?", await digest(code));
            need(activationRecord, 'كود التفعيل غير صالح أو تم استخدامه أو إلغاؤه', 409);
            activationPupil = await one("SELECT * FROM students WHERE id=? AND status='active'", activationRecord.student_id);
            need(activationPupil, 'ملف الطالب المرتبط بالكود غير متاح');
            need(!await one('SELECT id FROM links WHERE student_id=?', activationPupil.id), 'ملف الطالب المرتبط بهذا الكود مربوط بالفعل بحساب دخول', 409);
            d.circle_id = activationPupil.circle_id;
            need(d.circle_id, 'ملف الطالب غير مرتبط بحلقة');
            const activationCircle = await one("SELECT * FROM circles WHERE id=? AND status='active'", d.circle_id);
            need(activationCircle, 'حلقة الطالب غير متاحة');
            d.branch = str(JSON.parse(activationCircle.details).branch) || 'الفرع الرئيسي';
        }
        let registrationCircle: CircleRow | null = null;
        if (action === 'register' && ['student', 'parent', 'assistant'].includes(role)) {
            registrationCircle = await one("SELECT * FROM circles WHERE id=? AND status='active'", str(d.circle_id));
            need(registrationCircle, 'اختر فرعًا وحلقة نشطة');
            need(str(d.branch) === (str(JSON.parse(registrationCircle.details).branch) || 'الفرع الرئيسي'), 'الحلقة لا تتبع الفرع المحدد');
            if (role === 'parent') need(str(d.child_name).length >= 3, 'اكتب اسم الابن كاملًا');
        }
        const username = str(d.username, 32).toLowerCase();
        if (action === 'register') {
            need(/^[a-z][a-z0-9_.-]{3,31}$/.test(username), 'اسم المستخدم: 4 إلى 32 حرفًا إنجليزيًا أو رقمًا، ويبدأ بحرف');
            need(!await one("SELECT id FROM users WHERE lower(json_extract(details,'$.username'))=?", username),
                activationPupil
                    ? 'اسم المستخدم مرتبط بحساب دخول موجود. اختر اسم مستخدم آخر أو سجّل الدخول للحساب الموجود؛ لم يتم ربط ملف الطالب.'
                    : 'اسم المستخدم مستخدم بالفعل', 409);
        }
        const proof = action === 'register' && d.phone_token ? await one('SELECT * FROM phone_tokens WHERE id=? AND phone=? AND expires>?', await digest(str(d.phone_token, 100)), phone, Date.now()) : null;
        if (action === 'register' && otpConfigured()) need(proof, 'أكد رقم الهاتف بالكود أولًا');
        const shared = await one('SELECT COUNT(*) n FROM users WHERE phone=?', phone);
        need(shared.n < 10, 'وصل الرقم للحد الأقصى للحسابات');
        if (shared.n) need(proof, activationPupil
            ? 'رقم الهاتف مرتبط بحساب دخول موجود. استخدم رقمًا آخر أو أكّد ملكية الرقم؛ كود الطالب لا يتجاوز هذا الشرط.'
            : 'تسجيل أكثر من حساب بنفس الرقم يحتاج تفعيل خدمة تأكيد الهاتف', 409);
        const photo = action === 'register' && d.photo ? portrait(d.photo) : null;
        const photoId = photo ? uid() : null;
        const id = action === 'setup' ? 'academy-owner' : proof?.account_id || uid();
        const u = {
            id,
            name: str(d.name, 120),
            phone,
            password: await hash(password),
            role,
            status: action === 'setup' ? 'active' : 'pending',
            platform_id: null,
            details: JSON.stringify({
                ...(username ? {username} : {}),
                photo_id: photoId,
                phone_verified: !!proof,
                verification: str(d.verification),
                birthdate: str(d.birthdate),
                guardian_name: str(d.guardian_name),
                guardian_phone: str(d.guardian_phone),
                address: str(d.address),
                ...(activationPupil ? {activation_student_id: activationPupil.id, activation_code_hash: await digest(str(d.activation_code, 20).replace(/\s|-|_/g, '').toUpperCase())} : {})
            }),
            created: now()
        };
        const activationCodeHash = activationPupil ? await digest(str(d.activation_code, 20).replace(/\s|-|_/g, '').toUpperCase()) : null;
        const ops = [activationPupil && activationCodeHash
            ? statement("INSERT INTO users SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM records WHERE kind='activation_code' AND status='active' AND json_extract(data,'$.code_hash')=? AND student_id=? )", ...Object.values(u), activationCodeHash, activationPupil.id)
            : statement('INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?)', ...Object.values(u)), auditStmt(id, 'register', id, null, {
            name: u.name,
            role,
            status: u.status
        })];
        if (photo) ops.push(statement('INSERT INTO files VALUES(?,?,?,?,?)', photoId, id, 'صورة شخصية', photo.type, now()));
        if (proof) ops.push(statement('DELETE FROM phone_tokens WHERE id=?', proof.id));
        let activationStateOpIndex: number | null = null;
        if (activationPupil && activationRecord) {
            activationStateOpIndex = ops.length;
            ops.push(statement("UPDATE records SET status='pending_activation',data=json_set(data,'$.pending_user_id',?, '$.pending_at',?) WHERE id=? AND status='active'", id, now(), activationRecord.id));
        }
        let assigned: {id: string}[] = [];
        if (registrationCircle) {
            assigned = role === 'assistant' ? [] : await all("SELECT u.id FROM users u JOIN assignments a ON a.user_id=u.id WHERE a.circle_id=? AND u.status='active' AND u.role='sheikh'", registrationCircle.id);
            ops.push(recordStmt(id, 'registration', {
                user_id: id,
                circle_id: registrationCircle.id,
                status: 'pending',
                data: {
                    branch: str(d.branch),
                    child_name: role === 'parent' ? str(d.child_name, 120) : u.name,
                    verification: str(d.verification),
                    ...(activationPupil ? {activation_student_id: activationPupil.id} : {})
                }
            }));
            const reviewers = assigned.length ? assigned : await all("SELECT id FROM users WHERE role='admin' AND status='active'");
            for (const reviewer of reviewers) ops.push(recordStmt(id, 'notification', {
                user_id: reviewer.id,
                status: 'unread',
                data: {text: 'طلب تسجيل جديد في ' + registrationCircle.name + '؛ راجع قسم طلبات التسجيل.'}
            }));
        }
        if (photo) await bucket().put(photoId!, photo.bytes, {httpMetadata: {contentType: photo.type}});
        try {
            await database().batch(ops, (results: BatchOutcome[]) => {
                if (activationPupil && (
                    !results[0] || results[0].changes !== 1 ||
                    activationStateOpIndex === null || !results[activationStateOpIndex] ||
                    results[activationStateOpIndex].changes !== 1
                )) {
                    throw new AppError('كود التفعيل غير صالح أو تم استخدامه أو إلغاؤه؛ لم يتم إنشاء الحساب', 409);
                }
            });
        } catch (e) {
            if (photo) await bucket().delete(photoId!);
            throw e;
        }
        return action === 'setup' ? loginResponse(u) : {
            ok: true,
            username,
            message: assigned.length ? 'تم إرسال طلبك إلى شيخ الحلقة. يمكنك الدخول بعد موافقته.' : 'تم إرسال طلبك للإدارة للمراجعة. يمكنك الدخول بعد الموافقة.'
        };
    }
    const u = await actor(req);
    if (action === 'logout') {
        const token = req.headers.get('cookie')?.match(/dar_session=([^;]+)/)?.[1];
        if (token) await database().batch([statement('DELETE FROM sessions WHERE id=?', await digest(token))]);
        return Response.json({ok: true}, {headers: {'Set-Cookie': `dar_session=; HttpOnly; ${cookieSecurity()}SameSite=Lax; Path=/; Max-Age=0`}});
    }
    if (action === 'account') {
        admin(u);
        const old = await one('SELECT * FROM users WHERE id=?', d.id);
        need(old, 'الحساب غير موجود');
        need(old.id !== u.id, 'لا يمكنك تغيير حالة حسابك');
        const status = pick(d.status, ['active', 'rejected', 'suspended', 'pending']);
        await database().batch([statement('UPDATE users SET status=? WHERE id=?', status, old.id), auditStmt(u.id, 'account_status', old.id, {status: old.status}, {status})]);
        return {ok: true};
    }
    if (action === 'password') {
        need(str(d.password).length >= 8 && d.password === d.confirm, 'راجع كلمة المرور وتأكيدها');
        const id = str(d.user_id) || u.id;
        if (id !== u.id) admin(u); else need(await hash(str(d.current), u.password.split(':')[0]) === u.password, 'كلمة المرور الحالية غير صحيحة');
        await database().batch([statement('UPDATE users SET password=? WHERE id=?', await hash(str(d.password)), id), statement('DELETE FROM sessions WHERE user_id=?', id), auditStmt(u.id, 'password_reset', id, null, {reset: true})]);
        return {ok: true};
    }
    if (action === 'connect_account') {
        admin(u);
        const target = await one('SELECT * FROM users WHERE id=?', d.user_id);
        need(target && target.role !== 'admin', 'اختر حساب شيخ أو طالب أو ولي أمر');
        const ops: Statement[] = [];
        let scope: Record<string, unknown> = {};
        if (isStaff(target)) {
            const ids = Array.isArray(d.circle_ids) ? [...new Set(d.circle_ids)] : [];
            need(ids.length > 0 && ids.length <= 100, 'حدد حلقة واحدة على الأقل');
            for (const id of ids) need(await one("SELECT id FROM circles WHERE id=? AND status!='archived'", id), 'إحدى الحلقات غير متاحة');
            const old = await all('SELECT circle_id FROM assignments WHERE user_id=?', target.id);
            scope = {before: old.map(x => x.circle_id), circle_ids: ids};
            ops.push(statement('DELETE FROM assignments WHERE user_id=?', target.id), ...ids.map(id => statement('INSERT INTO assignments VALUES(?,?,?)', uid(), id, target.id)));
        } else {
            let ids: string[] = [];
            if (target.role === 'student' && d.new_profile) {
                need(!await one('SELECT id FROM links WHERE user_id=?', target.id), 'الحساب مرتبط بملف بالفعل؛ اختر الملف الموجود');
                const c = await one("SELECT * FROM circles WHERE id=? AND status='active'", d.circle_id);
                need(c, 'حدد حلقة نشطة');
                const count = await one("SELECT COUNT(*) n FROM students WHERE circle_id=? AND status='active'", c.id);
                need(count.n < c.capacity, 'الحلقة مكتملة؛ اختر حلقة أخرى');
                const sid = uid();
                const detail = JSON.parse(target.details);
                const details = {
                    birthdate: detail.birthdate || '',
                    guardian_name: detail.guardian_name || '',
                    guardian_phone: detail.guardian_phone || '',
                    address: detail.address || '',
                    enrollment_date: now().slice(0, 10),
                    consent: false
                };
                ops.push(statement('INSERT INTO students VALUES(?,?,?,?,?,?,?,?)', sid, target.name, target.phone, c.id, str(d.level, 120), 'active', JSON.stringify(details), now()), auditStmt(u.id, 'student', sid, null, {
                    name: target.name,
                    circle_id: c.id,
                    from_registration: target.id
                }));
                ids = [sid];
            } else {
                ids = target.role === 'student' ? [str(d.student_id)] : Array.isArray(d.student_ids) ? [...new Set(d.student_ids.map(id => str(id)))] : [];
                need(ids.length > 0 && ids.length <= 100 && ids.every(Boolean), 'حدد ملف الطالب أو ملفات الأبناء');
                for (const id of ids) await studentAccess(u, id);
            }
            const old = await all('SELECT student_id FROM links WHERE user_id=?', target.id);
            scope = {before: old.map(x => x.student_id), student_ids: ids};
            ops.push(statement('DELETE FROM links WHERE user_id=?', target.id), ...ids.map(id => statement('INSERT INTO links VALUES(?,?,?)', uid(), target.id, id)));
        }
        ops.push(statement("UPDATE users SET status='active' WHERE id=?", target.id), auditStmt(u.id, 'connect_account', target.id, {
            status: target.status,
            scope: scope.before
        }, {status: 'active', ...scope}), recordStmt(u.id, 'notification', {
            user_id: target.id,
            status: 'unread',
            data: {text: 'تم تفعيل حسابك وربط بياناتك. افتح بوابتك لمتابعة الحلقات والسجلات.'}
        }));
        await database().batch(ops);
        return {ok: true};
    }
    if (action === 'review_registration') {
        need(['admin', 'sheikh'].includes(u.role), 'غير مسموح', 403);
        const r = await one("SELECT * FROM records WHERE id=? AND kind='registration'", d.id);
        need(r, 'الطلب غير موجود', 404);
        await circleAccess(u, r.circle_id);
        need(r.status === 'pending', 'تمت مراجعة الطلب بالفعل', 409);
        const target = await one('SELECT * FROM users WHERE id=?', r.user_id);
        need(target && ['student', 'parent', 'assistant'].includes(target.role) && target.status === 'pending', 'تغيرت حالة الحساب؛ حدّث الصفحة', 409);
        if (target.role === 'assistant') admin(u);
        const decision = pick(d.decision, ['approved', 'rejected']);
        const detail = JSON.parse(r.data);
        const ops: Statement[] = [];
        let sid: string | null = null;
        let activationConsumeOpIndex: number | null = null;
        let activationReleaseOpIndex: number | null = null;
        let linkOpIndex: number | null = null;
        if (decision === 'approved') {
            const c = await one("SELECT * FROM circles WHERE id=? AND status='active'", r.circle_id);
            need(c, 'الحلقة غير نشطة');
            need(d.verified === true, 'أكد التحقق من هوية صاحب الطلب وعلاقته بالطالب');
            if (target.role === 'assistant') {
                ops.push(statement('INSERT INTO assignments VALUES(?,?,?)', uid(), r.circle_id, target.id));
            } else {
                const targetDetail = JSON.parse(target.details);
                if (target.role === 'student' && targetDetail.activation_student_id) {
                    const st = await one("SELECT * FROM students WHERE id=? AND circle_id=? AND status='active'", targetDetail.activation_student_id, r.circle_id);
                    need(st, 'ملف التفعيل غير متاح في هذه الحلقة');
                    need(!await one('SELECT id FROM links WHERE student_id=?', st.id), 'ملف الطالب مرتبط بحساب آخر', 409);
                    need(!await one('SELECT id FROM links WHERE user_id=?', target.id), 'الحساب مرتبط بالفعل؛ راجع الإدارة', 409);
                    const activationCode = await one("SELECT * FROM records WHERE kind='activation_code' AND status='pending_activation' AND student_id=? AND json_extract(data,'$.pending_user_id')=?", st.id, target.id);
                    need(activationCode, 'كود التفعيل غير مرتبط بطلب التسجيل الحالي', 409);
                    sid = st.id;
                    activationConsumeOpIndex = ops.length;
                    ops.push(statement("UPDATE records SET status='used',data=json_set(data,'$.used_by',?, '$.used_at',?) WHERE id=? AND status='pending_activation'", target.id, now(), activationCode.id));
                } else if (d.new_profile) {
                    need(target.role === 'student', 'ولي الأمر يجب ربطه بملف ابنه الموجود');
                    sid = uid();
                    const td = JSON.parse(target.details);
                    ops.push(statement('INSERT INTO students VALUES(?,?,?,?,?,?,?,?)', sid, target.name, target.phone, c.id, c.level, 'active', JSON.stringify({
                        ...td,
                        consent: false,
                        enrollment_date: now().slice(0, 10)
                    }), now()), auditStmt(u.id, 'student', sid, null, {
                        name: target.name,
                        circle_id: c.id,
                        from_registration: target.id
                    }));
                } else {
                    const st = await one("SELECT * FROM students WHERE id=? AND circle_id=? AND status='active'", str(d.student_id), c.id);
                    need(st, 'اختر ملف طالب نشط من نفس الحلقة');
                    sid = st.id;
                }
                need(!await one('SELECT id FROM links WHERE user_id=?', target.id), 'الحساب مرتبط بالفعل؛ راجع الإدارة', 409);
                linkOpIndex = ops.length;
                const linkedStudentCheck = target.role === 'student' ? ' OR student_id=?' : '';
                ops.push(statement(
                    `INSERT INTO links SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM links WHERE user_id=?${linkedStudentCheck})`,
                    uid(), target.id, sid, target.id, ...(target.role === 'student' ? [sid] : [])
                ));
            }
        }
        if (decision === 'rejected') {
            const targetDetail = JSON.parse(target.details);
            if (target.role === 'student' && targetDetail.activation_student_id) {
                activationReleaseOpIndex = ops.length;
                ops.push(statement("UPDATE records SET status='active',data=json_set(data,'$.rejected_user_id',?, '$.rejected_at',?) WHERE kind='activation_code' AND status='pending_activation' AND student_id=? AND json_extract(data,'$.pending_user_id')=?", target.id, now(), targetDetail.activation_student_id, target.id));
            }
        }
        const result = {...detail, reviewer_id: u.id, reviewed: now(), reason: str(d.reason), student_id: sid};
        ops.unshift(statement("UPDATE records SET status=?,data=? WHERE id=? AND kind='registration' AND status='pending'", decision, JSON.stringify(result), r.id));
        const accountStatusOpIndex = ops.length;
        ops.push(statement("UPDATE users SET status=? WHERE id=? AND status='pending'", decision === 'approved' ? 'active' : 'rejected', target.id), auditStmt(u.id, 'review_registration', r.id, {status: r.status}, {
            ...result,
            status: decision
        }), recordStmt(u.id, 'notification', {
            user_id: target.id,
            status: 'unread',
            data: {text: decision === 'approved' ? 'تمت الموافقة على تسجيلك وربط حسابك بالحَلقة والبيانات الخاصة بك.' : 'لم تتم الموافقة على طلب التسجيل.'}
        }));
        await database().batch(ops, (results: BatchOutcome[]) => {
            need(results[0]?.changes === 1, 'تمت مراجعة الطلب بالفعل؛ حدّث الصفحة', 409);
            need(results[accountStatusOpIndex]?.changes === 1, 'تغيرت حالة الحساب؛ حدّث الصفحة', 409);
            if (linkOpIndex !== null) need(results[linkOpIndex + 1]?.changes === 1, 'تم ربط الحساب أو الملف بالفعل؛ حدّث الصفحة', 409);
            if (activationConsumeOpIndex !== null) need(results[activationConsumeOpIndex + 1]?.changes === 1, 'كود التفعيل لم يعد صالحًا؛ لم يتم ربط الحساب', 409);
            if (activationReleaseOpIndex !== null) need(results[activationReleaseOpIndex + 1]?.changes === 1, 'تعذر إعادة تفعيل الكود؛ حدّث الصفحة', 409);
        });
        return {ok: true};
    }
    if (action === 'link') {
        admin(u);
        const userId = str(d.user_id), studentId = str(d.student_id);
        const target = await one("SELECT * FROM users WHERE id=? AND status='active'", userId);
        need(target && ['student', 'parent'].includes(target.role), 'اختر حساب طالب أو ولي أمر نشط');
        await studentAccess(u, studentId);
        if (target.role === 'student') need(!await one('SELECT id FROM links WHERE user_id=? AND student_id!=?', target.id, studentId), 'حساب الطالب مرتبط بملف آخر');
        await database().batch([statement('INSERT OR IGNORE INTO links VALUES(?,?,?)', uid(), target.id, studentId), auditStmt(u.id, 'link', studentId, null, {user_id: target.id})]);
        return {ok: true};
    }
    if (action === 'unlink') {
        admin(u);
        const linkId = str(d.id);
        const old = await one('SELECT * FROM links WHERE id=?', linkId);
        need(old);
        await database().batch([statement('DELETE FROM links WHERE id=?', linkId), auditStmt(u.id, 'unlink', linkId, old, null)]);
        return {ok: true};
    }
    if (action === 'circle') {
        admin(u);
        need(str(d.name) && str(d.level) && str(d.schedule), 'أكمل اسم الحلقة والمستوى والمواعيد');
        const capacity = Number(d.capacity);
        need(Number.isInteger(capacity) && capacity > 0 && capacity < 1000, 'السعة غير صحيحة');
        const id = str(d.id) || uid();
        const old = d.id ? await one('SELECT * FROM circles WHERE id=?', id) : null;
        need(!d.id || old);
        const teachers = Array.isArray(d.teachers) ? d.teachers : [];
        for (const t of teachers) need(await one("SELECT id FROM users WHERE id=? AND role IN ('sheikh','assistant') AND status='active'", t), 'أحد المشايخ غير نشط');
        const statements = [statement('INSERT INTO circles VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,level=excluded.level,type=excluded.type,schedule=excluded.schedule,capacity=excluded.capacity,status=excluded.status,details=excluded.details', id, str(d.name, 120), str(d.level, 120), pick(d.type, ['حضوري', 'أونلاين']), str(d.schedule, 500), capacity, pick(d.status || 'active', ['active', 'paused', 'archived']), JSON.stringify({
            duration: Number(d.duration) || 60,
            branch: str(d.branch),
            fee: money(d.fee || 0),
            ramadan_schedule: str(d.ramadan_schedule)
        }), old?.created || now()), statement('DELETE FROM assignments WHERE circle_id=?', id), ...teachers.map((t: string) => statement('INSERT INTO assignments VALUES(?,?,?)', uid(), id, t)), auditStmt(u.id, 'circle', id, old, d)];
        await database().batch(statements);
        return {ok: true, id};
    }
    if (action === 'student') {
        admin(u);
        need(str(d.name).length >= 3, 'اكتب اسم الطالب');
        const id = str(d.id) || uid();
        const old = d.id ? await one('SELECT * FROM students WHERE id=?', id) : null;
        need(!d.id || old);
        if (d.circle_id) {
            const c = await one("SELECT * FROM circles WHERE id=? AND status='active'", d.circle_id);
            need(c, 'الحلقة غير نشطة');
            const count = await one("SELECT count(*) n FROM students WHERE circle_id=? AND status='active' AND id!=?", d.circle_id, id);
            need(count.n < c.capacity, 'الحلقة مكتملة؛ اختر قائمة الانتظار أو حلقة أخرى');
        }
        const details = {
            birthdate: str(d.birthdate),
            guardian_name: str(d.guardian_name),
            guardian_phone: str(d.guardian_phone),
            address: str(d.address),
            school: str(d.school),
            notes: str(d.notes),
            consent: !!d.consent,
            gender: str(d.gender),
            enrollment_date: d.enrollment_date ? date(d.enrollment_date) : now().slice(0, 10)
        };
        const ops = [statement('INSERT INTO students VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,phone=excluded.phone,circle_id=excluded.circle_id,level=excluded.level,status=excluded.status,details=excluded.details', id, str(d.name, 120), str(d.phone, 30), d.circle_id || null, str(d.level, 120), pick(d.status || 'active', ['active', 'paused', 'archived']), JSON.stringify(details), old?.created || now()), auditStmt(u.id, 'student', id, old, d)];
        if (old && (old.circle_id !== d.circle_id || old.level !== d.level)) {
            ops.push(recordStmt(u.id, 'transfer', {
                student_id: id,
                circle_id: d.circle_id,
                data: {from: old.circle_id, to: d.circle_id, old_level: old.level, new_level: d.level}
            }));
            if (old.circle_id) {
                const waiting = await one("SELECT * FROM records WHERE kind='waitlist' AND circle_id=? AND status='waiting' ORDER BY created LIMIT 1", old.circle_id);
                if (waiting) ops.push(statement("UPDATE records SET status='notified' WHERE id=?", waiting.id), ...await notifyStudent(u.id, waiting.student_id, 'أصبح هناك مقعد متاح في الحلقة المطلوبة. تواصل مع الإدارة لتأكيد النقل.'));
            }
        }
        await database().batch(ops);
        return {ok: true, id};
    }
    if (action === 'precreate_student') {
        need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
        need(str(d.name).length >= 3, 'اكتب اسم الطالب');
        need(d.circle_id, 'اختر الحلقة');
        await circleAccess(u, str(d.circle_id));
        const c = await one("SELECT * FROM circles WHERE id=? AND status='active'", str(d.circle_id));
        need(c, 'الحلقة غير نشطة');
        const count = await one("SELECT count(*) n FROM students WHERE circle_id=? AND status='active'", c.id);
        need(count.n < c.capacity, 'الحلقة مكتملة');
        const sid = uid();
        const details = {
            birthdate: str(d.birthdate),
            guardian_name: str(d.guardian_name),
            guardian_phone: str(d.guardian_phone),
            address: str(d.address),
            school: str(d.school),
            notes: str(d.notes),
            consent: !!d.consent,
            gender: str(d.gender),
            enrollment_date: d.enrollment_date ? date(d.enrollment_date) : now().slice(0, 10),
            precreated_by_teacher: u.id
        };
        const issued = await activationCode();
        await database().batch([
            statement('INSERT INTO students VALUES(?,?,?,?,?,?,?,?)', sid, str(d.name, 120), str(d.phone, 30), c.id, str(d.level, 120), 'active', JSON.stringify(details), now()),
            recordStmt(u.id, 'activation_code', {
                student_id: sid,
                circle_id: c.id,
                status: 'active',
                data: {code: issued.code, code_hash: issued.codeHash}
            }),
            auditStmt(u.id, 'precreate_student', sid, null, {name: str(d.name), circle_id: c.id, activation_issued: true})
        ]);
        return {ok: true, id: sid, code: issued.code};
    }
    if (action === 'issue_activation_code') {
        need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
        const pupil = await studentAccess(u, str(d.student_id));
        need(pupil.status === 'active', 'ملف الطالب غير نشط');
        const circleId = str(pupil.circle_id);
        need(circleId, 'الطالب ليس مرتبطًا بحَلقة');
        await circleAccess(u, circleId);
        await database().batch([statement("UPDATE records SET status='void',data=json_set(data,'$.cancelled',?) WHERE kind='activation_code' AND student_id=? AND status IN ('active','pending_activation')", now(), pupil.id)]);
        const issued = await activationCode();
        await database().batch([
            recordStmt(u.id, 'activation_code', {
                student_id: pupil.id,
                circle_id: pupil.circle_id,
                status: 'active',
                data: {code: issued.code, code_hash: issued.codeHash}
            }),
            auditStmt(u.id, 'issue_activation_code', pupil.id, null, {student_id: pupil.id, circle_id: pupil.circle_id})
        ]);
        return {ok: true, code: issued.code};
    }
    if (action === 'cancel_activation_code') {
        need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
        const pupil = await studentAccess(u, str(d.student_id));
        const circleId = str(pupil.circle_id);
        need(circleId, 'الطالب ليس مرتبطًا بحَلقة');
        await circleAccess(u, circleId);
        await database().batch([statement("UPDATE records SET status='void',data=json_set(data,'$.cancelled',?) WHERE kind='activation_code' AND student_id=? AND status IN ('active','pending_activation')", now(), pupil.id), auditStmt(u.id, 'cancel_activation_code', pupil.id, null, {student_id: pupil.id})]);
        return {ok: true};
    }
// One transaction for the student's lesson; deterministic IDs make retries safe.
    if (action === 'lesson') {
        need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
        const pupil = await studentAccess(u, d.student_id);
        need(pupil.status === 'active', 'ملف الطالب غير نشط');
        const day = date(d.date);
        const circleId = str(pupil.circle_id);
        need(circleId && circleId === str(d.circle_id), 'تغيرت حلقة الطالب؛ أعد تحميل الصفحة');
        await circleAccess(u, circleId);
        const existing = await all("SELECT * FROM records WHERE student_id=? AND date=? AND status!='void' AND kind IN ('attendance','memorization','revision','plan','assessment')", pupil.id, day);
        const items: LessonItem[] = [];
        const attendanceInput = inputObject(d.attendance);
        if (d.attendance) {
            const value = {
                attendance: pick(attendanceInput.attendance, ['حاضر', 'غائب', 'متأخر', 'بعذر']),
                check_in: str(attendanceInput.check_in, 5),
                check_out: str(attendanceInput.check_out, 5)
            };
            for (const t of [value.check_in, value.check_out]) need(!t || /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t), 'وقت غير صحيح');
            need(!value.check_in || !value.check_out || value.check_out >= value.check_in, 'الانصراف يسبق الحضور');
            if (['غائب', 'بعذر'].includes(value.attendance)) {
                value.check_in = '';
                value.check_out = '';
            }
            items.push({kind: 'attendance', data: value, status: 'active'});
        }
        const attendance = str(attendanceInput.attendance) || existing.find(r => r.kind === 'attendance') && JSON.parse(existing.find(r => r.kind === 'attendance').data).attendance;
        for (const kind of ['memorization', 'revision', 'plan']) {
            if (!d[kind]) continue;
            const v = inputObject(d[kind]);
            const surah = surahByName(v.surah);
            need(surah, 'اختر اسم سورة صحيحًا');
            const value: Record<string, unknown> = {surah: surah!.name, notes: str(v.notes, 1000)};
            if (kind === 'plan') {
                const planType = pick(v.plan_type || 'جديد', planTypes);
                value.plan_type = planType;
                if (!revisionTypes.includes(planType)) {
                    const from = Number(v.from), to = Number(v.to);
                    need(Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to >= from && to <= surah!.verses, 'راجع السورة والآيات');
                    value.from = from;
                    value.to = to;
                }
            } else if (kind === 'memorization') {
                const from = Number(v.from), to = Number(v.to);
                need(Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to >= from && to <= surah!.verses, 'راجع السورة والآيات');
                value.from = from;
                value.to = to;
                if (v.grade !== '' && v.grade !== undefined) {
                    const grade = Number(v.grade);
                    value.grade = grade;
                    need(Number.isFinite(grade) && grade >= 0 && grade <= 100, 'التقييم من 0 إلى 100');
                }
            } else {
                need(['حاضر', 'متأخر'].includes(attendance), 'لا يمكن تسجيل تسميع لطالب غائب');
                value.revision_type = pick(v.revision_type || 'ماضي قريب', revisionTypes);
                if (v.rating) value.rating = pick(v.rating, ratings);
                if (v.grade !== '' && v.grade !== undefined) {
                    const grade = Number(v.grade);
                    value.grade = grade;
                    need(Number.isFinite(grade) && grade >= 0 && grade <= 100, 'التقييم من 0 إلى 100');
                }
            }
            items.push({kind, data: value, status: kind === 'plan' ? 'assigned' : 'active'});
        }
        if (d.entries !== undefined) {
            need(Array.isArray(d.entries) && d.entries.length <= 40, 'يمكن حفظ 40 مقطعًا في المرة الواحدة');
            const keys = new Set();
            const previousPlanIds = new Set();
            for (const entry of d.entries) {
                const kind = pick(entry.kind, ['memorization', 'revision', 'plan', 'assessment']);
                need(typeof entry.key === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(entry.key) && !keys.has(entry.key), 'معرّف المقطع غير صحيح أو مكرر');
                keys.add(entry.key);
                if (kind !== 'plan') need(['حاضر', 'متأخر'].includes(attendance), 'لا يمكن تسجيل تسميع أو اختبار لطالب غائب');
                const previousPlanId = entry.previousPlanId ? str(entry.previousPlanId, 80) : '';
                if (previousPlanId) {
                    need(['memorization', 'revision'].includes(kind), 'لا يمكن ربط هذا النوع بالمطلوب السابق');
                    need(/^[a-zA-Z0-9-]{16,80}$/.test(previousPlanId) && !previousPlanIds.has(previousPlanId), 'المطلوب السابق مكرر أو غير صحيح');
                    previousPlanIds.add(previousPlanId);
                    const sourcePlan = await one("SELECT * FROM records WHERE id=? AND student_id=? AND circle_id=? AND kind='plan' AND date<? AND status IN ('assigned','completed')", previousPlanId, pupil.id, pupil.circle_id, day);
                    need(sourcePlan, 'المطلوب السابق لم يعد متاحًا لهذا الطالب', 409);
                }
                const data = learningData(kind, inputObject(entry.data));
                if (previousPlanId) data.previous_plan_id = previousPlanId;
                items.push({
                    kind,
                    key: entry.key,
                    sourcePlanId: previousPlanId || undefined,
                    data,
                    status: kind === 'plan' ? 'assigned' : 'active'
                });
            }
        }
        need(attendance, 'حدد حضور الطالب أولًا');
        need(items.length, 'لا توجد بيانات جديدة للحفظ');
        const ops = [];
        const sourcePlanUpdateIndexes: number[] = [];
        for (const item of items) {
            const id = 'lesson-' + await digest(pupil.id + '|' + day + '|' + item.kind +
                (item.sourcePlanId ? '|source|' + item.sourcePlanId : item.key ? '|' + item.key : ''));
            const prior = existing.filter(r => item.sourcePlanId || item.key ? r.id === id : r.kind === item.kind);
            if (prior.length) {
                need(prior.some(r => r.id === id && r.data === JSON.stringify(item.data)), 'يوجد سجل محفوظ بالفعل؛ حدّث الصفحة قبل المتابعة', 409);
                continue;
            }
            const value = {
                student_id: pupil.id,
                circle_id: pupil.circle_id,
                date: day,
                status: item.status,
                data: item.data
            };
            ops.push(recordStmt(u.id, item.kind, value, id), auditStmt(u.id, 'lesson_' + item.kind, id, null, value));
            if (item.sourcePlanId) {
                sourcePlanUpdateIndexes.push(ops.length);
                ops.push(statement("UPDATE records SET status='completed' WHERE id=? AND student_id=? AND circle_id=? AND kind='plan' AND date<? AND status IN ('assigned','completed')",
                    item.sourcePlanId, pupil.id, pupil.circle_id, day));
            }
        }
        if (ops.length) {
            ops.push(...await notifyStudent(u.id, pupil.id, 'تم تحديث متابعة الحلقة: الحضور والتسميع والمطلوب القادم.'));
            await database().batch(ops, (results: BatchOutcome[]) => {
                for (const index of sourcePlanUpdateIndexes) need(results[index]?.changes === 1,
                    'تغيرت حالة المطلوب السابق؛ لم يتم حفظ المتابعة', 409);
            });
        }
        return {ok: true};
    }
    if (action === 'record') {
        const kind = pick(d.kind, ['attendance', 'memorization', 'revision', 'assessment', 'plan', 'subscription', 'payment', 'note', 'expense', 'message', 'content', 'waitlist', 'salary_config']);
        let data: InputData = inputObject(d.data);
        const sid = str(d.student_id) || null;
        let cid = str(d.circle_id) || null, userId = str(d.user_id) || null, amount = 0, status = 'active';
        const day = date(d.date || now().slice(0, 10));
        if (['attendance', 'memorization', 'revision', 'assessment', 'plan', 'note'].includes(kind)) {
            need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
            const s = await studentAccess(u, sid);
            cid = s.circle_id;
            need(s.status === 'active', 'ملف الطالب غير نشط');
        }
        if (['subscription', 'payment', 'content', 'waitlist', 'salary_config'].includes(kind)) admin(u);
        if (['subscription', 'payment', 'waitlist'].includes(kind)) await studentAccess(u, sid);
        if (kind === 'attendance') {
            pick(data.attendance, ['حاضر', 'غائب', 'متأخر', 'بعذر']);
            if (data.check_in && data.check_out) need(data.check_out >= data.check_in, 'وقت الانصراف يسبق الحضور');
            need(!await one("SELECT id FROM records WHERE kind='attendance' AND student_id=? AND date=? AND status!='void'", sid, day), 'تم تسجيل حضور هذا الطالب لهذا اليوم');
        }
        if ((['memorization', 'revision'].includes(kind) && data.rating) || kind === 'plan' || kind === 'assessment' && data.from_surah) {
            data = learningData(kind, inputObject(data));
        }
        if (kind === 'revision') {
            const surah = surahByName(str(data.surah));
            need(surah, 'اختر اسم سورة صحيحًا');
            data.surah = surah.name;
        }
        if (kind === 'memorization') {
            const surah = surahByName(str(data.surah));
            need(surah && Number(data.from) >= 1 && Number(data.to) >= Number(data.from) && Number(data.to) <= surah.verses, 'راجع السورة ونطاق الآيات');
            data.surah = surah!.name;
            need(!data.grade || Number(data.grade) >= 0 && Number(data.grade) <= 100, 'التقييم من 0 إلى 100');
        }
        if (kind === 'plan') {
            const surah = surahByName(str(data.surah));
            const planType = pick(data.plan_type || 'جديد', planTypes);
            need(surah, 'اختر اسم سورة صحيحًا');
            data.surah = surah.name;
            data.plan_type = planType;
            if (!revisionTypes.includes(planType)) {
                const from = Number(data.from), to = Number(data.to);
                need(Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to >= from && to <= surah.verses, 'راجع السورة والآيات');
            }
            status = 'assigned';
        }
        if (kind === 'assessment') {
            need(str(data.title) && Number(data.score) >= 0 && Number(data.score) <= 100, 'حدد الاختبار والدرجة من 100');
        }
        if (['subscription', 'payment', 'expense'].includes(kind)) {
            amount = money(d.amount);
            need(amount > 0, 'المبلغ يجب أن يكون أكبر من صفر');
        }
        if (kind === 'subscription') {
            date(data.due);
            need(str(data.title), 'حدد اسم الاشتراك');
            status = 'due';
        }
        if (kind === 'payment') {
            const sub = await one("SELECT * FROM records WHERE id=? AND kind='subscription' AND student_id=? AND status!='void'", d.parent_id, sid);
            need(sub, 'اختر الاشتراك الصحيح');
            const paid = await one("SELECT COALESCE(sum(amount),0) n FROM records WHERE kind='payment' AND parent_id=? AND status!='void'", sub.id);
            need(amount <= sub.amount - paid.n, 'المبلغ أكبر من المتبقي');
            pick(data.method, ['نقدي', 'تحويل بنكي', 'محفظة إلكترونية']);
        }
        if (kind === 'expense') {
            need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
            userId = isStaff(u) ? u.id : userId;
            need(await one("SELECT id FROM users WHERE id=? AND role IN ('sheikh','assistant')", userId), 'اختر الشيخ');
            need(str(data.reason) && str(data.category), 'أكمل سبب المصروف ونوعه');
            if (data.receipt) need(await one('SELECT id FROM files WHERE id=? AND owner_id=?', data.receipt, u.id), 'الإيصال غير متاح');
            status = 'pending';
        }
        if (kind === 'salary_config') {
            need(await one("SELECT id FROM users WHERE id=? AND role IN ('sheikh','assistant')", userId), 'اختر الشيخ');
            pick(data.method, ['hourly', 'session', 'monthly', 'mixed']);
            data.rate = money(data.rate);
            data.fixed = money(data.fixed || 0);
        }
        if (kind === 'message') {
            need(str(data.text), 'اكتب الرسالة');
            if (u.role === 'admin') {
                if (userId) need(await one("SELECT id FROM users WHERE id=? AND status='active'", userId));
                if (cid) need(await one('SELECT id FROM circles WHERE id=?', cid));
            } else if (isStaff(u)) {
                need(cid, 'اختر حلقة');
                await circleAccess(u, cid);
                userId = null;
            } else {
                const a = await one("SELECT id FROM users WHERE role='admin' AND status='active'");
                userId = a.id;
                cid = null;
            }
        }
        if (kind === 'content') {
            if (data.receipt) need(await one("SELECT id FROM files WHERE id=? AND owner_id=? AND type LIKE 'image/%'", data.receipt, u.id), 'اختر صورة صالحة');
            need(str(data.title) && str(data.text), 'أكمل العنوان والمحتوى');
            pick(data.category, ['عن الدار', 'برنامج', 'أخبار', 'نشاط', 'إنجاز', 'شيخ', 'تواصل', 'معرض']);
            status = pick(d.status || 'draft', ['draft', 'published']);
            if (sid) {
                const s = await studentAccess(u, sid);
                need(JSON.parse(s.details).consent, 'لا يوجد إذن لنشر بيانات هذا الطالب');
            }
        }
        if (kind === 'waitlist') {
            need(await one("SELECT id FROM circles WHERE id=? AND status='active'", cid), 'اختر الحلقة');
            need(!await one("SELECT id FROM records WHERE kind='waitlist' AND student_id=? AND circle_id=? AND status IN ('waiting','notified')", sid, cid), 'الطالب في قائمة الانتظار بالفعل');
            status = 'waiting';
        }
        const id = uid();
        const value = {
            student_id: sid,
            circle_id: cid,
            user_id: userId,
            parent_id: d.parent_id || null,
            date: day,
            amount,
            status,
            data
        };
        const ops = [recordStmt(u.id, kind, value, id), auditStmt(u.id, kind, id, null, value)];
        const notificationText: Record<string, string> = {
            attendance: 'تم تحديث حضور الطالب',
            memorization: 'تم تسجيل حفظ جديد',
            revision: 'تم تسجيل المراجعة',
            assessment: 'تم تسجيل تقييم جديد',
            plan: 'تم تحديد المطلوب للحلقة القادمة',
            subscription: 'تم إضافة اشتراك مستحق',
            payment: 'تم تسجيل دفعة جديدة'
        };
        const message = notificationText[kind];
        if (sid && message) ops.push(...await notifyStudent(u.id, sid, message));
        await database().batch(ops);
        return {ok: true, id};
    }
    if (action === 'record_status') {
        const old = await one('SELECT * FROM records WHERE id=?', d.id);
        need(old, 'السجل غير موجود');
        let status = d.status;
        const ops = [];
        if (old.kind === 'expense') {
            admin(u);
            need(old.status === 'pending', 'تمت مراجعة المصروف بالفعل');
            pick(status, ['approved', 'rejected']);
            ops.push(recordStmt(u.id, 'notification', {
                user_id: old.user_id,
                data: {text: status === 'approved' ? 'تمت الموافقة على المصروف' : 'لم تتم الموافقة على المصروف'},
                status: 'unread'
            }));
        } else if (old.kind === 'plan') {
            const g = JSON.parse((await one("SELECT value FROM settings WHERE id='general'"))?.value || '{}');
            if (g.restrict_access) {
                const overdue = await one("SELECT id FROM records s WHERE kind='subscription' AND student_id=? AND status!='void' AND date(json_extract(data,'$.due'), '+' || ? || ' days')<date('now') AND amount>(SELECT COALESCE(SUM(p.amount),0) FROM records p WHERE p.kind='payment' AND p.parent_id=s.id AND p.status!='void')", old.student_id, Number(g.overdue_days) || 0);
                need(!overdue, 'راجع الإدارة بشأن الاشتراك لاستعادة الوصول إلى خطة الحفظ', 403);
            }
            need(u.role === 'student', 'حساب الطالب فقط يمكنه تعليم المهمة كمكتملة', 403);
            await studentAccess(u, old.student_id);
            status = 'completed';
        } else if (['message', 'notification'].includes(old.kind)) {
            need(old.user_id === u.id, 'غير مسموح', 403);
            status = 'read';
        } else if (old.kind === 'waitlist') {
            admin(u);
            status = 'closed';
        } else if (old.kind === 'content') {
            admin(u);
            pick(status, ['draft', 'published']);
            if (status === 'published' && old.student_id) {
                const st = await studentAccess(u, old.student_id);
                need(JSON.parse(st.details).consent, 'لا يوجد إذن بالنشر لهذا الطالب');
            }
        } else {
            admin(u);
            need(old.kind !== 'registration', 'راجع الطلب من قسم طلبات التسجيل');
            if (old.kind === 'subscription') need(!await one("SELECT id FROM records WHERE kind='payment' AND parent_id=?", old.id), 'اشتراك مرتبط بمدفوعات لا يمكن إلغاؤه');
            need(!['salary', 'payment'].includes(old.kind), 'السجل المالي المقفل يحتاج تسوية مستقلة');
            status = 'void';
        }
        ops.push(statement('UPDATE records SET status=? WHERE id=?', status, old.id), auditStmt(u.id, 'record_status', old.id, old, {status}));
        await database().batch(ops);
        return {ok: true};
    }
    if (action === 'checkout') {
        need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
        const old = await one("SELECT * FROM records WHERE id=? AND kind='attendance' AND status!='void'", d.id);
        need(old, 'السجل غير موجود');
        await studentAccess(u, old.student_id);
        const data = JSON.parse(old.data);
        need(['حاضر', 'متأخر'].includes(data.attendance) && !data.check_out, 'الانصراف مسجل بالفعل أو الطالب غائب');
        const time = str(d.time, 5);
        need(/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time) && (!data.check_in || time >= data.check_in), 'وقت الانصراف غير صحيح');
        data.check_out = time;
        await database().batch([statement('UPDATE records SET data=? WHERE id=?', JSON.stringify(data), old.id), auditStmt(u.id, 'student_checkout', old.id, JSON.parse(old.data), data)]);
        return {ok: true};
    }
    if (action === 'staff_attendance') {
        need(['admin', 'sheikh', 'assistant'].includes(u.role), 'غير مسموح', 403);
        const mode = pick(d.mode, ['in', 'out', 'absent', 'excused']);
        const userId = isStaff(u) ? u.id : d.user_id;
        need(await one("SELECT id FROM users WHERE id=? AND role IN ('sheikh','assistant') AND status='active'", userId), 'اختر شيخًا نشطًا');
        const open = await one("SELECT * FROM records WHERE kind='staff_attendance' AND user_id=? AND status='open'", userId);
        const day = ['absent', 'excused'].includes(mode) ? date(d.date || now().slice(0, 10)) : mode === 'out' && open ? open.date : new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date());
        need(!await one("SELECT id FROM records WHERE kind='salary' AND user_id=? AND date=?", userId, day.slice(0, 7) + '-01'), 'مرتب هذا الشهر مقفل؛ سجل التصحيح كتسوية في الشهر التالي', 409);
        if (mode === 'out') {
            need(open, 'لا يوجد حضور مفتوح');
            const data = JSON.parse(open.data);
            data.check_out = now();
            data.minutes = Math.max(0, Math.round((Date.now() - Date.parse(data.check_in)) / 60000));
            data.sessions = 1;
            await database().batch([statement("UPDATE records SET status='closed',data=? WHERE id=? AND status='open'", JSON.stringify(data), open.id), auditStmt(u.id, 'staff_out', open.id, open, data)]);
            return {ok: true};
        }
        need(!open, 'سجل انصراف الحلقة الحالية أولًا');
        const cid = str(d.circle_id);
        need(await one("SELECT c.id FROM circles c JOIN assignments a ON a.circle_id=c.id WHERE c.id=? AND a.user_id=? AND c.status='active'", cid, userId), 'اختر حلقة نشطة مسندة لهذا الشيخ');
        need(!await one("SELECT id FROM records WHERE kind='staff_attendance' AND user_id=? AND circle_id=? AND date=? AND status!='void'", userId, cid, day), 'تم تسجيل هذه الحلقة لهذا الشيخ في هذا اليوم');
        const id = uid();
        const value = {
            user_id: userId,
            circle_id: cid,
            date: day,
            status: mode === 'in' ? 'open' : 'closed',
            data: mode === 'in' ? {
                check_in: now(),
                attendance: 'حاضر',
                minutes: 0,
                sessions: 0
            } : {attendance: mode === 'absent' ? 'غائب' : 'بعذر', minutes: 0, sessions: 0, reason: str(d.reason)}
        };
        await database().batch([recordStmt(u.id, 'staff_attendance', value, id), auditStmt(u.id, mode === 'in' ? 'staff_in' : 'staff_absence', id, null, value)]);
        return {ok: true};
    }
    if (action === 'salary') {
        admin(u);
        const month = str(d.month);
        need(/^\d{4}-\d{2}$/.test(month), 'حدد الشهر');
        const userId = d.user_id;
        need(!await one("SELECT id FROM records WHERE kind='salary' AND user_id=? AND date=?", userId, month + '-01'), 'كشف هذا الشهر مقفل بالفعل');
        const config = await one("SELECT * FROM records WHERE kind='salary_config' AND user_id=? AND date<=? AND status!='void' ORDER BY date DESC,created DESC LIMIT 1", userId, month + '-31');
        need(config, 'حدد نظام المرتب أولًا');
        const c = JSON.parse(config.data);
        need(!await one("SELECT id FROM records WHERE kind='staff_attendance' AND user_id=? AND date LIKE ? AND status='open'", userId, month + '%'), 'سجل انصراف الحلقات المفتوحة قبل إقفال المرتب');
        const attendance = await all("SELECT * FROM records WHERE kind='staff_attendance' AND user_id=? AND date LIKE ? AND status='closed'", userId, month + '%');
        const hours = attendance.reduce((n, r) => n + JSON.parse(r.data).minutes / 60, 0);
        const sessions = attendance.reduce((n, r) => n + JSON.parse(r.data).sessions, 0);
        const expenses = await all("SELECT e.* FROM records e WHERE e.kind='expense' AND e.user_id=? AND e.date<=? AND e.status='approved' AND NOT EXISTS (SELECT 1 FROM records s,json_each(s.data,'$.expense_ids') j WHERE s.kind='salary' AND j.value=e.id)", userId, month + '-31');
        const exp = expenses.reduce((n, r) => n + r.amount, 0);
        const additions = money(d.additions || 0), deductions = money(d.deductions || 0);
        let sessionBase = 0;
        const lines: SalaryLine[] = [];
        if (c.method === 'session') {
            for (const r of attendance) {
                const rd = JSON.parse(r.data);
                if (!rd.check_in || !rd.check_out || rd.attendance !== 'حاضر') continue;
                const effective = await one("SELECT * FROM records WHERE kind='salary_config' AND user_id=? AND date<=? AND status!='void' ORDER BY date DESC,created DESC LIMIT 1", userId, r.date);
                need(effective && JSON.parse(effective.data).method === 'session', 'حدد قيمة الحلقة بتاريخ يسري على جميع سجلات الحضور في الشهر');
                const rate = JSON.parse(effective.data).rate;
                const count = r.circle_id ? 1 : Number(rd.sessions || 0);
                const amount = count * rate;
                sessionBase += amount;
                lines.push({
                    attendance_id: r.id,
                    circle_id: r.circle_id,
                    circle_name: r.circle_id ? (await one('SELECT name FROM circles WHERE id=?', r.circle_id))?.name : 'سجل حضور سابق',
                    date: r.date,
                    sessions: count,
                    rate,
                    amount
                });
            }
        }
        const base = Math.round(c.method === 'hourly' ? hours * c.rate : c.method === 'session' ? sessionBase : c.method === 'monthly' ? c.fixed : c.fixed + hours * c.rate);
        const net = base + exp + additions - deductions;
        need(net >= 0, 'صافي المرتب لا يمكن أن يكون سالبًا');
        const value = {
            user_id: userId,
            date: month + '-01',
            amount: net,
            status: 'locked',
            data: {
                hours,
                sessions,
                lines,
                base,
                expenses: exp,
                additions,
                deductions,
                method: c.method,
                notes: str(d.notes),
                expense_ids: expenses.map(x => x.id)
            }
        };
        const id = uid();
        await database().batch([recordStmt(u.id, 'salary', value, id), auditStmt(u.id, 'salary_lock', id, null, value)]);
        return {ok: true, id};
    }
    if (action === 'restore') {
        admin(u);
        const snap = d.snapshot as BackupSnapshot;
        need(snap && snap.version === 1, 'صيغة النسخة غير صحيحة');
        const columns: Record<string, string[]> = {
            users: ['id', 'name', 'phone', 'password', 'role', 'status', 'platform_id', 'details', 'created'],
            circles: ['id', 'name', 'level', 'type', 'schedule', 'capacity', 'status', 'details', 'created'],
            assignments: ['id', 'circle_id', 'user_id'],
            students: ['id', 'name', 'phone', 'circle_id', 'level', 'status', 'details', 'created'],
            links: ['id', 'user_id', 'student_id'],
            records: ['id', 'kind', 'student_id', 'circle_id', 'user_id', 'actor_id', 'parent_id', 'date', 'status', 'amount', 'data', 'created'],
            audit: ['id', 'actor_id', 'action', 'entity', 'before_value', 'after_value', 'created'],
            files: ['id', 'owner_id', 'name', 'type', 'created'],
            settings: ['id', 'value']
        };
        let count = 0;
        const ops = [];
        for (const [table, cols] of Object.entries(columns) as [string, string[]][]) {
            need(Array.isArray(snap[table]), 'نسخة ناقصة');
            const rows = snap[table];
            need(Array.isArray(rows), 'نسخة ناقصة');
            for (const row of rows) {
                need(row && typeof row === 'object' && !Array.isArray(row), 'سجل غير صالح');
                const backupRow = row as Record<string, unknown>;
                need(cols.every(c => c in backupRow), 'سجل غير صالح');
                need(++count <= 5000, 'استعادة هذه النسخة تتطلب تقسيمها من المسؤول التقني');
                ops.push(statement(`INSERT OR IGNORE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map(c => backupRow[c])));
            }
        }
        ops.push(auditStmt(u.id, 'restore', 'system', null, {records: count, source: snap.created}));
        await database().batch(ops);
        return {ok: true};
    }
    if (action === 'settings') {
        admin(u);
        const value = {
            name: 'دار الطفل المسلم',
            contact: str(d.contact),
            address: str(d.address),
            ramadan: !!d.ramadan,
            overdue_days: Math.max(0, Number(d.overdue_days) || 0),
            restrict_access: !!d.restrict_access
        };
        const old = await one("SELECT * FROM settings WHERE id='general'");
        await database().batch([statement("INSERT INTO settings VALUES('general',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value", JSON.stringify(value)), auditStmt(u.id, 'settings', 'general', old, value)]);
        return {ok: true};
    }
    throw new AppError('العملية غير متاحة', 404);
}

async function handle(req: Request, fn: (r: Request) => Promise<unknown>) {
    try {
        const r = await fn(req);
        if (r instanceof Response) return r;
        return Response.json(r, {headers: {'Cache-Control': 'no-store'}});
    } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        console.error('academy request failed', message);
        const constraint = message.includes('phone_verification_required') ? 'تأكيد الهاتف مطلوب لاستخدام نفس الرقم لحساب آخر' : message.includes('staff_salary_locked') ? 'راجع الحضور المفتوح أو كشف المرتب المقفل؛ لم يتم حفظ التغيير' : message.includes('registration_conflict') ? 'تغيرت حالة الطلب أو صلاحية مراجعته؛ حدّث الصفحة' : message.includes('circle_full') ? 'الحلقة مكتملة؛ لم يتم حفظ التغيير' : message.includes('invalid_payment_balance') ? 'تغير الرصيد المستحق؛ حدّث الصفحة وراجع المبلغ' : message.includes('UNIQUE constraint') ? 'هذا السجل موجود بالفعل؛ حدّث الصفحة' : message.includes('circle_capacity_below_enrollment') ? 'السعة أقل من عدد الطلاب الحالي' : null;
        if (constraint) return Response.json({error: constraint}, {status: 409});
        return Response.json({error: e instanceof AppError ? e.message : 'تعذر إتمام العملية الآن. بياناتك المدخلة محفوظة في النموذج؛ حاول مجددًا.'}, {
            status: e instanceof AppError ? e.status : 500,
            headers: {'Cache-Control': 'no-store'}
        });
    }
}

export const GET = (r: Request) => handle(r, get);
export const POST = (r: Request) => handle(r, post);
