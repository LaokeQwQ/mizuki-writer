import jwt from 'jsonwebtoken';
import pool from './db.js';
import { sendInternalError } from './http.js';

const VALID_ROLES = new Set(['admin', 'editor']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const AUTH_COOKIE_NAME = 'mizuki_token';
const AUTH_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function parseCookies(cookieHeader) {
    const cookies = Object.create(null);
    if (typeof cookieHeader !== 'string' || !cookieHeader) return cookies;
    for (const part of cookieHeader.split(';')) {
        const eqIndex = part.indexOf('=');
        if (eqIndex <= 0) continue;
        const name = part.slice(0, eqIndex).trim();
        if (!name) continue;
        const rawValue = part.slice(eqIndex + 1).trim();
        try {
            cookies[name] = decodeURIComponent(rawValue);
        } catch {
            cookies[name] = rawValue;
        }
    }
    return cookies;
}

export function getBearerToken(req) {
    const value = req.headers?.authorization;
    if (typeof value !== 'string') return null;
    const match = value.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
}

export function getCookieToken(req) {
    const value = parseCookies(req.headers?.cookie)[AUTH_COOKIE_NAME];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function getRequestToken(req) {
    const bearer = getBearerToken(req);
    if (bearer) return { token: bearer, source: 'bearer' };
    const cookie = getCookieToken(req);
    if (cookie) return { token: cookie, source: 'cookie' };
    return { token: null, source: null };
}

export function isSecureCookie(req) {
    if (process.env.COOKIE_SECURE === 'true') return true;
    if (process.env.COOKIE_SECURE === 'false') return false;
    return Boolean(req?.secure || process.env.ENABLE_HSTS === 'true');
}

export function getAuthCookieOptions(req) {
    return {
        httpOnly: true,
        sameSite: 'lax',
        secure: isSecureCookie(req),
        path: '/api',
        maxAge: AUTH_COOKIE_MAX_AGE_MS,
    };
}

export function setAuthCookie(res, req, token) {
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions(req));
}

export function clearAuthCookie(res, req) {
    // Express 5 deprecates passing maxAge/expires to clearCookie.
    const { maxAge: _maxAge, ...clearOptions } = getAuthCookieOptions(req);
    res.clearCookie(AUTH_COOKIE_NAME, clearOptions);
}

export function signAuthToken({ username, role, token_version: tokenVersion = 0 }) {
    return jwt.sign(
        { username, role, tv: tokenVersion },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: '7d' },
    );
}

export function isAllowedOrigin(origin, req, allowedOrigins = []) {
    if (typeof origin !== 'string' || !origin) return false;
    let parsed;
    try {
        parsed = new URL(origin);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (allowedOrigins.includes(parsed.origin)) return true;

    const host = typeof req?.get === 'function' ? req.get('host') : req?.headers?.host;
    if (!host) return false;
    // Allow https Origin when running behind a TLS proxy without TRUST_PROXY=true,
    // but never allow an http Origin to target a known-HTTPS endpoint.
    if (req?.secure && parsed.protocol !== 'https:') return false;
    return parsed.host === host;
}

export function createCsrfMiddleware(allowedOrigins = []) {
    return (req, res, next) => {
        if (SAFE_METHODS.has(req.method)) return next();

        const origin = typeof req.get === 'function' ? req.get('origin') : req.headers?.origin;
        if (origin !== undefined && !isAllowedOrigin(origin, req, allowedOrigins)) {
            return res.status(403).json({ error: '跨站请求被拒绝' });
        }

        const secFetchSite = typeof req.get === 'function' ? req.get('sec-fetch-site') : req.headers?.['sec-fetch-site'];
        if (secFetchSite === 'cross-site' && (!origin || !isAllowedOrigin(origin, req, allowedOrigins))) {
            return res.status(403).json({ error: '跨站请求被拒绝' });
        }

        // Cookie-authenticated state changes must also present a non-simple custom
        // header that HTML forms and no-cors fetches cannot forge.
        if (getCookieToken(req) && !getBearerToken(req)) {
            const requestedWith = typeof req.get === 'function' ? req.get('x-requested-with') : req.headers?.['x-requested-with'];
            if (requestedWith !== 'fetch') {
                return res.status(403).json({ error: '缺少请求校验头' });
            }
        }

        return next();
    };
}

export async function userFromToken(token) {
    if (!token || !process.env.JWT_SECRET) return null;

    let payload;
    try {
        payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    } catch {
        return null;
    }

    if (!payload || typeof payload.username !== 'string' || !payload.username) {
        return null;
    }
    if (payload.tv !== undefined && (!Number.isSafeInteger(payload.tv) || payload.tv < 0)) {
        return null;
    }

    const { rows } = await pool.query(
        'SELECT username, nickname, avatar, role, token_version, created_at FROM users WHERE username = $1',
        [payload.username],
    );
    if (rows.length === 0 || !VALID_ROLES.has(rows[0].role)) return null;

    const currentVersion = Number.isSafeInteger(rows[0].token_version) ? rows[0].token_version : 0;
    const tokenVersion = payload.tv ?? 0;
    if (tokenVersion !== currentVersion) return null;

    // Use the current database role instead of trusting the value embedded in an old JWT.
    return { ...payload, ...rows[0] };
}

export async function authMiddleware(req, res, next) {
    const { token } = getRequestToken(req);
    if (!token) return res.status(401).json({ error: '未授权' });
    if (!process.env.JWT_SECRET) return res.status(503).json({ error: '认证服务未配置' });

    try {
        const user = await userFromToken(token);
        if (!user) return res.status(401).json({ error: 'Token 无效或已失效' });
        req.user = user;
        return next();
    } catch (error) {
        return sendInternalError(res, error, '认证失败');
    }
}

export function requireRole(...roles) {
    const allowed = new Set(roles);
    return (req, res, next) => {
        if (!req.user || !allowed.has(req.user.role)) {
            return res.status(403).json({ error: '权限不足' });
        }
        return next();
    };
}

export { VALID_ROLES };
