// Decision: .agents/notes/implemented/architecture/2026-12-05-student-single-session-idle-expiry.md
// Decision: .agents/notes/implemented/architecture/2026-12-03-login-throttle-and-auth-gc.md
// Decision: .agents/notes/implemented/architecture/2026-11-09-managed-backend-performance.md
// Decision: .agents/notes/implemented/architecture/2026-11-04-managed-exam-audit-fixes.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-review-hardening.md
// Decision: .agents/notes/implemented/architecture/2026-11-02-managed-exam-foundation.md
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { ExamUserSchema, type ExamUser } from '@solveflow/contracts/managed-exam';
export type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;
export class ExamError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export const forbidden = () => new ExamError(404, 'NOT_FOUND', '记录不存在或无权访问。');
export const conflict = (message: string) => new ExamError(409, 'CONFLICT', message);
export async function rows<T>(db: Queryable, schema: z.ZodType<T>, sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await db.query<{
        value: unknown;
    }>(sql, params);
    return result.rows.map(row => schema.parse(row.value));
}
export async function one<T>(db: Queryable, schema: z.ZodType<T>, sql: string, params: unknown[] = []): Promise<T> {
    const value = (await rows(db, schema, sql, params))[0];
    if (value === undefined)
        throw forbidden();
    return value;
}
export async function tx<T>(pool: pg.Pool, action: (c: pg.PoolClient) => Promise<T>, snapshot = false): Promise<T> {
    const c = await pool.connect();
    try {
        await c.query(snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
        const result = await action(c);
        await c.query('COMMIT');
        return result;
    }
    catch (error) {
        await c.query('ROLLBACK');
        throw error;
    }
    finally {
        c.release();
    }
}
export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const isAdmin = (actor: ExamUser) => actor.state === 'active' && actor.roles.includes('admin');
export const isManager = (actor: ExamUser) => isAdmin(actor) || actor.state === 'active' && actor.roles.includes('manager');
export function requireManager(actor: ExamUser) { if (!isManager(actor))
    throw forbidden(); }
export const userJson = `jsonb_build_object('id',u.id,'username',u.username,'displayName',u.display_name,'state',u.state,'roles',(SELECT jsonb_agg(r.code ORDER BY r.code) FROM exam_app.user_roles ur JOIN exam_app.roles r ON r.id=ur.role_id WHERE ur.user_id=u.id))`;
export async function userById(db: Queryable, id: string) { return one(db, ExamUserSchema, `SELECT ${userJson} AS value FROM exam_app.users u WHERE u.id=$1`, [id]); }
/** Serialize a write against account updates, then reject a stale role/state snapshot. */
export async function lockActor(c: pg.PoolClient, actor: ExamUser) {
    await c.query('SELECT id FROM exam_app.users WHERE id=$1 FOR SHARE', [actor.id]);
    const current = await userById(c, actor.id);
    if (current.state !== 'active' || current.roles.length !== actor.roles.length || current.roles.some(role => !actor.roles.includes(role)))
        throw forbidden();
    return current;
}
// Fixed trusted aliases a/s; used by scoped assignment, image and sequence reads.
export const assignmentAccessSql = `($2::boolean OR a.student_id=$3 OR ($4::boolean AND s.manager_id=$3) OR ($5::boolean AND EXISTS(SELECT 1 FROM exam_app.staff_assignments f WHERE f.assignment_id=a.id AND f.staff_id=$3 AND f.revoked_at IS NULL)))`;
export async function scope(db: Queryable, actor: ExamUser, assignmentId: string, studentOnly = false) {
    const allowed = await one(db, z.boolean(), `SELECT EXISTS(SELECT 1 FROM exam_app.exam_assignments a JOIN exam_app.exam_sittings s ON s.id=a.sitting_id WHERE a.id=$1 AND ${assignmentAccessSql}) AS value`, [assignmentId, !studentOnly && isAdmin(actor), actor.id, !studentOnly && actor.roles.includes('manager'), !studentOnly && actor.roles.includes('support')]);
    if (!allowed)
        throw forbidden();
}
export async function event(c: pg.PoolClient, attemptId: string, type: string) {
    await c.query('INSERT INTO exam_app.attempt_streams(attempt_id) VALUES($1) ON CONFLICT DO NOTHING', [attemptId]);
    const seq = await one(c, z.coerce.number().int().positive(), 'UPDATE exam_app.attempt_streams SET last_seq=last_seq+1 WHERE attempt_id=$1 RETURNING last_seq AS value', [attemptId]);
    await c.query(`INSERT INTO exam_app.attempt_events(attempt_id,seq,aggregate_version,event_type,payload) VALUES($1,$2,$2,$3,'{}')`, [attemptId, seq, type]);
    await c.query(`SELECT pg_notify('exam_changes',$1)`, [attemptId]);
    if (type === 'slot.submitted' || type === 'student.run-requested' || type === 'teacher.run-requested')
        await c.query(`SELECT pg_notify('exam_jobs','1')`);
}
export async function audit(c: Queryable, actorId: string, action: string, targetId: string, targetType = 'assignment') {
    await c.query('INSERT INTO exam_app.audit_logs(id,actor_id,action,target_type,target_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(), actorId, action, targetType, targetId, randomUUID()]);
}
const normalizeLoginUsername = (username: string) => username.trim().toLowerCase();
export async function loginThrottle(pool: pg.Pool, address: string) {
    const ipHash = hash(address);
    await tx(pool, async (c) => {
        const count = await one(c, z.number(), `INSERT INTO exam_app.login_throttle(key,window_start,attempts) VALUES($1,date_trunc('minute',now()),1) ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN exam_app.login_throttle.window_start=date_trunc('minute',now()) THEN exam_app.login_throttle.attempts+1 ELSE 1 END,window_start=date_trunc('minute',now()) RETURNING attempts AS value`, [ipHash]);
        if (count > 20)
            throw new ExamError(429, 'RATE_LIMIT', '尝试过于频繁，请稍后再试。');
        const ipFailures = await one(c, z.number(), `SELECT coalesce((SELECT attempts FROM exam_app.login_throttle WHERE key=$1 AND window_start>now()-interval '15 minutes'),0) AS value`, ['ip-fail:' + ipHash]);
        if (ipFailures >= 20)
            throw new ExamError(429, 'RATE_LIMIT', '尝试过于频繁，请稍后再试。');
    });
}
export async function loginAccountThrottle(pool: pg.Pool, address: string, username: string) {
    const normalized = normalizeLoginUsername(username);
    const locked = await one(pool, z.boolean(), `SELECT EXISTS(SELECT 1 FROM exam_app.login_throttle WHERE window_start>now()-interval '15 minutes' AND ((key=$1 AND attempts>=5) OR (key=$2 AND attempts>=20))) AS value`, ['ip-user:' + hash(address + '\0' + normalized), 'user:' + hash(normalized)]);
    if (locked)
        throw new ExamError(429, 'RATE_LIMIT', '尝试过于频繁，请稍后再试。');
}
export async function recordLoginFailure(pool: pg.Pool, address: string, username: string) {
    const normalized = normalizeLoginUsername(username);
    const keys = ['ip-fail:' + hash(address), 'ip-user:' + hash(address + '\0' + normalized), 'user:' + hash(normalized)];
    await pool.query(`INSERT INTO exam_app.login_throttle(key,window_start,attempts) SELECT k,now(),1 FROM unnest($1::text[]) AS k ORDER BY k ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN exam_app.login_throttle.window_start>now()-interval '15 minutes' THEN exam_app.login_throttle.attempts+1 ELSE 1 END,window_start=CASE WHEN exam_app.login_throttle.window_start>now()-interval '15 minutes' THEN exam_app.login_throttle.window_start ELSE now() END`, [keys]);
}
export const EXAM_SESSION_IDLE_SECONDS = 24 * 3600;
export const isStudentOnly = (user: ExamUser) => user.roles.length === 1 && user.roles[0] === 'student';
export async function createSession(pool: pg.Pool, user: ExamUser, expectedAuthVersion: number) {
    const token = randomBytes(32).toString('base64url');
    return tx(pool, async (c) => {
        const locked = await c.query(`SELECT id FROM exam_app.users WHERE id=$1 AND state='active' AND auth_version=$2 FOR UPDATE`, [user.id, expectedAuthVersion]);
        if (locked.rowCount !== 1)
            throw new ExamError(401, 'LOGIN_FAILED', '用户名或密码不正确。');
        if (isStudentOnly(user)) {
            const occupied = await one(c, z.boolean(), `SELECT EXISTS(SELECT 1 FROM exam_app.auth_sessions WHERE user_id=$1 AND auth_version=$2 AND revoked_at IS NULL AND expires_at>now()) AS value`, [user.id, expectedAuthVersion]);
            if (occupied)
                throw new ExamError(409, 'SESSION_OCCUPIED', '该账号已在其他设备登录，不能同时登录。请先在原设备退出，或联系老师重置登录。');
        }
        const sessionId = randomUUID();
        const expiresAt = await one(c, z.coerce.date().transform(v => v.toISOString()), `INSERT INTO exam_app.auth_sessions(id,user_id,token_hash,auth_version,scope,expires_at) VALUES($1,$2,decode($3,'hex'),$4,'account',now()+interval '24 hours') RETURNING expires_at AS value`, [sessionId, user.id, hash(token), expectedAuthVersion]);
        await audit(c, user.id, 'auth.login', sessionId, 'session');
        return { token, expiresAt };
    });
}
export async function logoutSession(pool: pg.Pool, userId: string, token: string) {
    await tx(pool, async (c) => {
        const revoked = (await rows(c, z.uuid(), `UPDATE exam_app.auth_sessions SET revoked_at=now() WHERE user_id=$1 AND token_hash=decode($2,'hex') AND revoked_at IS NULL RETURNING id AS value`, [userId, hash(token)]))[0];
        if (revoked)
            await audit(c, userId, 'auth.logout', revoked, 'session');
    });
}
export async function forceLogoutUser(pool: pg.Pool, actor: ExamUser, targetUserId: string) {
    if (!actor.roles.some(role => role === 'admin' || role === 'manager' || role === 'support'))
        throw forbidden();
    return tx(pool, async (c) => {
        const current = await lockActor(c, actor);
        if (targetUserId === current.id)
            throw conflict('不能强制下线当前自己的账号，请使用退出登录。');
        await c.query('SELECT id FROM exam_app.users WHERE id=$1 FOR UPDATE', [targetUserId]);
        const target = await userById(c, targetUserId);
        if (!isAdmin(current)) {
            if (!target.roles.includes('student') || target.roles.some(role => role !== 'student'))
                throw forbidden();
            const allowed = await one(c, z.boolean(), `SELECT EXISTS(SELECT 1 FROM exam_app.users u WHERE u.id=$1 AND (($2::boolean AND (u.created_by=$3 OR EXISTS(SELECT 1 FROM exam_app.exam_assignments a JOIN exam_app.exam_sittings s ON s.id=a.sitting_id WHERE a.student_id=u.id AND s.manager_id=$3))) OR ($4::boolean AND EXISTS(SELECT 1 FROM exam_app.exam_assignments a JOIN exam_app.staff_assignments f ON f.assignment_id=a.id WHERE a.student_id=u.id AND f.staff_id=$3 AND f.revoked_at IS NULL)))) AS value`, [targetUserId, current.roles.includes('manager'), current.id, current.roles.includes('support')]);
            if (!allowed)
                throw forbidden();
        }
        const res = await c.query(`UPDATE exam_app.auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL`, [targetUserId]);
        await audit(c, current.id, 'auth.force-logout', targetUserId, 'user');
        return { ok: true as const, revokedCount: res.rowCount ?? 0 };
    });
}
export async function authenticateSession(pool: pg.Pool, token: string | undefined) {
    if (!token || !/^[\w-]{43}$/.test(token))
        throw new ExamError(401, 'UNAUTHORIZED', '请先登录。');
    const sessionSchema = z.strictObject({ user: ExamUserSchema, expiresAt: z.coerce.date().transform(v => v.toISOString()) });
    const predicate = `s.user_id=u.id AND s.token_hash=decode($1,'hex') AND s.revoked_at IS NULL AND s.expires_at>now() AND s.auth_version=u.auth_version AND u.state='active'`;
    const params = [hash(token)];
    const found = (await rows(pool, sessionSchema.extend({ touch: z.boolean() }), `SELECT jsonb_build_object('user',${userJson},'expiresAt',s.expires_at,'touch',s.last_seen_at<=now()-interval '5 seconds') AS value FROM exam_app.auth_sessions s JOIN exam_app.users u ON ${predicate}`, params))[0];
    if (!found)
        throw new ExamError(401, 'UNAUTHORIZED', '登录已失效，请重新登录。');
    if (!found.touch) return { user: found.user, expiresAt: found.expiresAt, renewed: false };
    // Recheck revocation after any lock wait. Concurrent readers may already have touched it.
    const touched = (await rows(pool, sessionSchema, `UPDATE exam_app.auth_sessions s SET last_seen_at=now(),expires_at=now()+interval '24 hours' FROM exam_app.users u WHERE ${predicate} AND s.last_seen_at<=now()-interval '5 seconds' RETURNING jsonb_build_object('user',${userJson},'expiresAt',s.expires_at) AS value`, params))[0];
    if (touched) return { ...touched, renewed: true };
    const current = (await rows(pool, sessionSchema, `SELECT jsonb_build_object('user',${userJson},'expiresAt',s.expires_at) AS value FROM exam_app.auth_sessions s JOIN exam_app.users u ON ${predicate}`, params))[0];
    if (!current) throw new ExamError(401, 'UNAUTHORIZED', '登录已失效，请重新登录。');
    return { ...current, renewed: false };
}
export async function authenticate(pool: pg.Pool, token: string | undefined) {
    const current = await authenticateSession(pool, token);
    return { user: current.user, expiresAt: current.expiresAt };
}
