import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import pool from '../lib/db.js';
import { logLogin, logAction } from '../lib/logger.js';
import {
    authMiddleware,
    clearAuthCookie,
    getCookieToken,
    getRequestToken,
    setAuthCookie,
    signAuthToken,
    userFromToken,
    VALID_ROLES,
} from '../lib/auth.js';
import { getClientIp, sendInternalError } from '../lib/http.js';

const router = express.Router();

// ─── Rate limiting (simple in-memory) ──
const WINDOW_MS = 15 * 60 * 1000; // 15 min
const MAX_TRACKED_KEYS = 10_000;
const BCRYPT_COST = 12;

function createRateLimiter(maxAttempts) {
    const attempts = new Map();

    function prune(now) {
        for (const [key, record] of attempts) {
            if (now - record.firstAttempt > WINDOW_MS) attempts.delete(key);
        }
        if (attempts.size < MAX_TRACKED_KEYS) return;
        const oldest = attempts.keys().next().value;
        if (oldest !== undefined) attempts.delete(oldest);
    }

    return {
        allow(key) {
            const now = Date.now();
            prune(now);
            const record = attempts.get(key);
            if (!record) return true;
            if (now - record.firstAttempt > WINDOW_MS) {
                attempts.delete(key);
                return true;
            }
            return record.count < maxAttempts;
        },
        record(key) {
            const now = Date.now();
            prune(now);
            const record = attempts.get(key);
            if (!record || now - record.firstAttempt > WINDOW_MS) {
                attempts.set(key, { count: 1, firstAttempt: now });
            } else {
                record.count++;
            }
        },
        clear(key) {
            attempts.delete(key);
        },
    };
}

const loginLimiter = createRateLimiter(5);
const setupLimiter = createRateLimiter(10);
const passwordLimiter = createRateLimiter(5);

function isValidPassword(password) {
    return typeof password === 'string'
        && password.length >= 6
        && Buffer.byteLength(password, 'utf8') <= 72;
}

// Hash used to equalize login timing for unknown users (same cost as real hashes).
let dummyHashPromise = null;
function getDummyHash() {
    dummyHashPromise ??= bcrypt.hash(crypto.randomBytes(32).toString('hex'), BCRYPT_COST);
    return dummyHashPromise;
}

// ─── Setup Token ───────────────────────
let setupToken = null;
let setupTokenPromise = null;

function timingSafeStringEqual(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false;
    const leftBuffer = Buffer.from(left, 'utf8');
    const rightBuffer = Buffer.from(right, 'utf8');
    if (leftBuffer.length !== rightBuffer.length) return false;
    return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

async function ensureSetupToken() {
    if (setupToken) return;
    if (setupTokenPromise) return setupTokenPromise;

    setupTokenPromise = (async () => {
        // 检查数据库中是否已有用户
        const { rows } = await pool.query('SELECT COUNT(*) as cnt FROM users');
        if (Number.parseInt(rows[0].cnt, 10) > 0) return; // 已有用户

        if (setupToken) return; // 已生成
        setupToken = crypto.randomBytes(16).toString('hex');
        console.log('\n' + '='.repeat(60));
        console.log('⚠️  管理员密码未设置！');
        console.log('   请使用以下安全令牌完成初始化设置：');
        console.log(`   🔑 Setup Token: ${setupToken}`);
        console.log('   打开管理后台后输入此令牌才能设置密码');
        console.log('='.repeat(60) + '\n');
    })();

    try {
        await setupTokenPromise;
    } finally {
        setupTokenPromise = null;
    }
}

// 检查是否需要初始设置
router.get('/check', async (req, res) => {
    try {
        const { rows } = await pool.query('SELECT COUNT(*) as cnt FROM users');
        const needsSetup = Number.parseInt(rows[0].cnt, 10) === 0;

        const { token, source } = getRequestToken(req);
        let user = null;

        if (token && process.env.JWT_SECRET) {
            user = await userFromToken(token);
            if (!user && source === 'cookie') {
                clearAuthCookie(res, req);
            }
        }

        const response = {
            needsSetup,
            needsToken: needsSetup,
            loggedIn: Boolean(user),
        };
        if (user) {
            response.user = {
                username: user.username,
                nickname: user.nickname || user.username,
                avatar: user.avatar || '',
                role: user.role,
            };
        }

        res.json(response);
    } catch (err) {
        sendInternalError(res, err, '检查认证状态失败');
    }
});

// 首次设置密码 — 需要 setup token
router.post('/setup', async (req, res) => {
    try {
        const ip = getClientIp(req);
        if (!setupLimiter.allow(ip)) {
            return res.status(429).json({ error: '初始化尝试次数过多，请15分钟后再试' });
        }

        const { username, password, token } = req.body || {};

        if (!timingSafeStringEqual(token, setupToken)) {
            setupLimiter.record(ip);
            return res.status(403).json({ error: '安全令牌无效，请查看服务器日志获取令牌' });
        }

        const uname = typeof username === 'string' && username.trim() ? username.trim() : 'admin';
        if (!/^[a-zA-Z0-9_-]{2,32}$/.test(uname)) {
            setupLimiter.record(ip);
            return res.status(400).json({ error: '用户名只能包含字母、数字、下划线和连字符，2-32 位' });
        }
        if (!isValidPassword(password)) {
            setupLimiter.record(ip);
            return res.status(400).json({ error: '密码长度需为 6-72 字节' });
        }

        // Serialize first-time setup across all app processes and re-check the
        // user count while holding the transaction lock.
        const client = await pool.connect();
        let transactionActive = false;
        try {
            await client.query('BEGIN');
            transactionActive = true;
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mizuki-writer-setup', 0))");

            const { rows } = await client.query('SELECT COUNT(*) as cnt FROM users');
            if (Number.parseInt(rows[0].cnt, 10) > 0) {
                await client.query('ROLLBACK');
                transactionActive = false;
                return res.status(400).json({ error: '管理员密码已设置' });
            }

            // Another process may have changed the in-memory token while this
            // request was waiting for the database lock.
            if (!timingSafeStringEqual(token, setupToken)) {
                await client.query('ROLLBACK');
                transactionActive = false;
                setupLimiter.record(ip);
                return res.status(403).json({ error: '安全令牌无效，请查看服务器日志获取令牌' });
            }

            const hash = await bcrypt.hash(password, BCRYPT_COST);
            await client.query(
                'INSERT INTO users (username, nickname, password_hash, role) VALUES ($1, $2, $3, $4)',
                [uname, uname, hash, 'admin']
            );
            await client.query('COMMIT');
            transactionActive = false;
        } catch (error) {
            if (transactionActive) await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }

        // Invalidate setup token
        setupToken = null;
        setupLimiter.clear(ip);
        console.log(`✅ 管理员账户已设置 (来自 IP: ${ip})`);
        await logAction('初始化设置', `管理员 "${uname}" 已创建`, uname, ip);

        const jwtToken = signAuthToken({ username: uname, role: 'admin', token_version: 0 });
        setAuthCookie(res, req, jwtToken);

        res.json({ success: true, username: uname, nickname: uname, avatar: '', role: 'admin' });
    } catch (err) {
        if (err?.code === '23505') {
            return res.status(409).json({ error: '管理员账户已被创建，请重新登录' });
        }
        sendInternalError(res, err, '初始化管理员失败');
    }
});

// 登录
router.post('/login', async (req, res) => {
    const ip = getClientIp(req);
    const ua = req.headers['user-agent'] || '';

    if (!loginLimiter.allow(ip)) {
        return res.status(429).json({ error: '登录尝试次数过多，请15分钟后再试' });
    }

    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
        loginLimiter.record(ip);
        return res.status(400).json({ error: '用户名和密码不能为空' });
    }
    if (username.length > 64) {
        loginLimiter.record(ip);
        return res.status(400).json({ error: '用户名格式无效' });
    }
    if (Buffer.byteLength(password, 'utf8') > 256) {
        loginLimiter.record(ip);
        return res.status(400).json({ error: '密码长度无效' });
    }

    try {
        const { rows } = await pool.query(
            'SELECT username, nickname, password_hash, avatar, role, token_version FROM users WHERE username = $1',
            [username]
        );

        const user = rows[0];
        const accountUsable = Boolean(user) && VALID_ROLES.has(user.role);
        // Always run one bcrypt comparison so response time does not reveal
        // whether the username exists.
        const valid = await bcrypt.compare(password, accountUsable ? user.password_hash : await getDummyHash());

        if (!accountUsable || !valid) {
            loginLimiter.record(ip);
            await logLogin(username, ip, ua, false);
            return res.status(401).json({ error: '用户名或密码错误' });
        }

        loginLimiter.clear(ip);
        await logLogin(username, ip, ua, true);
        await logAction('用户登录', `IP: ${ip}`, username, ip);

        const jwtToken = signAuthToken(user);
        setAuthCookie(res, req, jwtToken);

        res.json({
            success: true,
            username: user.username,
            nickname: user.nickname || user.username,
            avatar: user.avatar || '',
            role: user.role,
        });
    } catch (err) {
        sendInternalError(res, err, '用户登录失败');
    }
});

// 退出登录 — 清除 HttpOnly Cookie
router.post('/logout', async (req, res) => {
    try {
        const { token } = getRequestToken(req);
        if (token && process.env.JWT_SECRET) {
            const user = await userFromToken(token).catch(() => null);
            if (user) {
                await logAction('退出登录', `IP: ${getClientIp(req)}`, user.username, getClientIp(req));
            }
        }
        clearAuthCookie(res, req);
        res.json({ success: true });
    } catch (err) {
        sendInternalError(res, err, '退出登录失败');
    }
});

// 修改当前用户密码 — 同时使该账户其他已签发会话失效
router.post('/password', authMiddleware, async (req, res) => {
    const ip = getClientIp(req);
    const limiterKey = `${ip}:${req.user.username}`;

    if (!passwordLimiter.allow(limiterKey)) {
        return res.status(429).json({ error: '修改密码尝试次数过多，请15分钟后再试' });
    }

    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !currentPassword || Buffer.byteLength(currentPassword, 'utf8') > 256) {
        passwordLimiter.record(limiterKey);
        return res.status(400).json({ error: '请输入当前密码' });
    }
    if (!isValidPassword(newPassword)) {
        return res.status(400).json({ error: '新密码长度需为 6-72 字节' });
    }
    if (newPassword === currentPassword) {
        return res.status(400).json({ error: '新密码不能与当前密码相同' });
    }

    try {
        const { rows } = await pool.query(
            'SELECT password_hash FROM users WHERE username = $1',
            [req.user.username]
        );
        if (rows.length === 0) {
            return res.status(401).json({ error: '用户不存在' });
        }

        const valid = await bcrypt.compare(currentPassword, rows[0].password_hash);
        if (!valid) {
            passwordLimiter.record(limiterKey);
            return res.status(400).json({ error: '当前密码错误' });
        }

        const nextHash = await bcrypt.hash(newPassword, BCRYPT_COST);
        const updated = await pool.query(
            'UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE username = $2 RETURNING token_version',
            [nextHash, req.user.username]
        );
        if (updated.rowCount === 0) {
            return res.status(401).json({ error: '用户不存在' });
        }

        passwordLimiter.clear(limiterKey);
        await logAction('修改密码', '已更新账户密码并刷新会话', req.user.username, ip);

        // Rotate the current browser's cookie to the new token_version so this
        // session stays signed in while all other sessions are revoked.
        if (getCookieToken(req)) {
            const nextToken = signAuthToken({
                username: req.user.username,
                role: req.user.role,
                token_version: updated.rows[0].token_version,
            });
            setAuthCookie(res, req, nextToken);
        }

        res.json({ success: true });
    } catch (err) {
        sendInternalError(res, err, '修改密码失败');
    }
});

// 获取当前用户信息
router.get('/profile', authMiddleware, async (req, res) => {
    try {
        res.json({
            username: req.user.username,
            nickname: req.user.nickname,
            avatar: req.user.avatar || '',
            role: req.user.role,
            created_at: req.user.created_at,
        });
    } catch (err) {
        sendInternalError(res, err, '获取用户信息失败');
    }
});

// 导出 ensureSetupToken 供启动时调用
export { ensureSetupToken };
export default router;
