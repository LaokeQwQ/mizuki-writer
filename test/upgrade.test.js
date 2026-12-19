import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import matter from 'gray-matter';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import pg from 'pg';

import {
    AUTH_COOKIE_NAME,
    clearAuthCookie,
    createCsrfMiddleware,
    getCookieToken,
    getRequestToken,
    isAllowedOrigin,
    isSecureCookie,
    parseCookies,
    setAuthCookie,
} from '../lib/auth.js';
import { parseFrontmatter, stringifyFrontmatter } from '../lib/frontmatter.js';
import { fetchJsonWithTimeout } from '../lib/fetch.js';
import { parseArrayLiteral } from '../lib/safe-literal.js';
import { renderSafeMarkdown } from '../lib/markdown.js';
import { getMaxPageBackups, pruneResourceBackups } from '../routes/pages.js';
import { detectImageType } from '../routes/settings.js';

test('front matter parsing does not grow gray-matter\'s global cache', () => {
    const before = Object.keys(matter.cache).length;
    for (let i = 0; i < 5; i++) {
        const { data, content } = parseFrontmatter(`---\ntitle: Post ${i}\n---\nBody ${i}\n`);
        assert.equal(data.title, `Post ${i}`);
        assert.equal(content.trim(), `Body ${i}`);
    }
    assert.equal(Object.keys(matter.cache).length, before);
});

test('front matter disables gray-matter JavaScript eval engine', () => {
    assert.throws(
        () => parseFrontmatter('---js\n{ title: (function(){ throw new Error("should not run"); })() }\n---\nBody\n'),
        /不支持 JavaScript frontmatter/,
    );
    assert.throws(
        () => parseFrontmatter('---javascript\n{ title: "x" }\n---\nBody\n'),
        /不支持 JavaScript frontmatter/,
    );
});

test('front matter round-trips through stringify and preserves YYYY-MM-DD dates', () => {
    const output = stringifyFrontmatter('Hello\n', {
        title: 'T',
        published: new Date('2024-01-02T00:00:00.000Z'),
        updated: new Date('2024-03-04T00:00:00.000Z'),
        precise: new Date('2024-01-02T10:30:00.000Z'),
        note: '2024-01-02T00:00:00.000Z',
        description: 'line1\npublished: 2024-01-02T00:00:00.000Z',
        tags: ['a', 'b'],
        draft: false,
    });
    assert.match(output, /^published: 2024-01-02$/m);
    assert.match(output, /^updated: 2024-03-04$/m);
    assert.match(output, /^precise: 2024-01-02T10:30:00\.000Z$/m);
    assert.match(output, /note: '2024-01-02T00:00:00\.000Z'/);

    const { data, content } = parseFrontmatter(output);
    assert.ok(data.published instanceof Date);
    assert.equal(data.published.toISOString(), '2024-01-02T00:00:00.000Z');
    assert.ok(data.updated instanceof Date);
    assert.equal(data.updated.toISOString(), '2024-03-04T00:00:00.000Z');
    assert.equal(data.precise.toISOString(), '2024-01-02T10:30:00.000Z');
    assert.equal(data.note, '2024-01-02T00:00:00.000Z');
    assert.equal(data.description, 'line1\npublished: 2024-01-02T00:00:00.000Z');
    assert.deepEqual(data.tags, ['a', 'b']);
    assert.equal(data.draft, false);
    assert.equal(content.trim(), 'Hello');
});

test('cookie auth helpers parse tokens and choose Secure flag appropriately', () => {
    const cookies = parseCookies(`other=1; ${AUTH_COOKIE_NAME}=abc.def.ghi; theme=dark`);
    assert.equal(cookies[AUTH_COOKIE_NAME], 'abc.def.ghi');
    assert.equal(getCookieToken({ headers: { cookie: `${AUTH_COOKIE_NAME}=tok123` } }), 'tok123');

    assert.deepEqual(
        getRequestToken({ headers: { authorization: 'Bearer b1', cookie: `${AUTH_COOKIE_NAME}=c1` } }),
        { token: 'b1', source: 'bearer' },
    );
    assert.deepEqual(
        getRequestToken({ headers: { cookie: `${AUTH_COOKIE_NAME}=c1` } }),
        { token: 'c1', source: 'cookie' },
    );
    assert.deepEqual(getRequestToken({ headers: {} }), { token: null, source: null });

    const prevSecure = process.env.COOKIE_SECURE;
    const prevHsts = process.env.ENABLE_HSTS;
    try {
        delete process.env.COOKIE_SECURE;
        delete process.env.ENABLE_HSTS;
        assert.equal(isSecureCookie({ secure: false }), false);
        assert.equal(isSecureCookie({ secure: true }), true);
        process.env.ENABLE_HSTS = 'true';
        assert.equal(isSecureCookie({ secure: false }), true);
        process.env.COOKIE_SECURE = 'false';
        assert.equal(isSecureCookie({ secure: true }), false);
    } finally {
        if (prevSecure === undefined) delete process.env.COOKIE_SECURE; else process.env.COOKIE_SECURE = prevSecure;
        if (prevHsts === undefined) delete process.env.ENABLE_HSTS; else process.env.ENABLE_HSTS = prevHsts;
    }
});

test('CSRF middleware protects cookie-authenticated mutations while allowing valid same-origin fetch', () => {
    const middleware = createCsrfMiddleware(['https://panel.example.com']);

    const run = ({ method = 'POST', headers = {}, secure = false }) => {
        let nextCalled = false;
        let statusCode = 200;
        let payload = null;
        const req = {
            method,
            secure,
            headers,
            get: (name) => headers[name.toLowerCase()],
        };
        const res = {
            status(code) { statusCode = code; return this; },
            json(body) { payload = body; return this; },
        };
        middleware(req, res, () => { nextCalled = true; });
        return { nextCalled, statusCode, payload };
    };

    // Safe method passes.
    assert.equal(run({ method: 'GET', headers: { cookie: `${AUTH_COOKIE_NAME}=t` } }).nextCalled, true);

    // Same-origin cookie POST with X-Requested-With passes.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'https://admin.example.com',
            'sec-fetch-site': 'same-origin',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
        secure: true,
    }).nextCalled, true);

    // Cookie POST missing X-Requested-With is rejected (HTML form / no-cors CSRF).
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'https://admin.example.com',
            cookie: `${AUTH_COOKIE_NAME}=t`,
        },
    }).statusCode, 403);

    // Cross-site Origin is rejected even with header.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'https://evil.example.com',
            'sec-fetch-site': 'cross-site',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
    }).statusCode, 403);

    // Sandboxed iframe Origin: null is rejected.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'null',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
    }).statusCode, 403);

    // Explicitly allowed CORS_ORIGIN passes with header.
    assert.equal(run({
        headers: {
            host: 'api.example.com',
            origin: 'https://panel.example.com',
            'sec-fetch-site': 'cross-site',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
    }).nextCalled, true);

    // Explicit Bearer auth without browser Origin passes.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            authorization: 'Bearer t',
        },
    }).nextCalled, true);

    // HTTP Origin targeting known-HTTPS endpoint is rejected.
    assert.equal(isAllowedOrigin('http://admin.example.com', { secure: true, headers: { host: 'admin.example.com' } }), false);
});

test('backup pruning keeps only the newest N backups per resource and ignores unrelated files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mizuki-backups-'));
    try {
        const files = [
            'friends-data-1000-aa01.bak',
            'friends-data-2000-aa02.bak',
            'friends-data-3000-aa03.bak',
            'friends-data-4000-aa04.bak',
            'about-1000-bb01.bak',
            'notes.txt',
        ];
        for (const name of files) fs.writeFileSync(path.join(dir, name), name);
        fs.symlinkSync(path.join(dir, 'notes.txt'), path.join(dir, 'friends-data-500-cc01.bak'));

        const removed = pruneResourceBackups(dir, 'friends-data', 2, 'friends-data-4000-aa04.bak');
        assert.equal(removed, 2);

        const remaining = fs.readdirSync(dir).sort();
        assert.deepEqual(remaining, [
            'about-1000-bb01.bak',
            'friends-data-3000-aa03.bak',
            'friends-data-4000-aa04.bak',
            'friends-data-500-cc01.bak', // symlink untouched
            'notes.txt',
        ]);

        const prevEnv = process.env.MAX_PAGE_BACKUPS;
        try {
            delete process.env.MAX_PAGE_BACKUPS;
            assert.equal(getMaxPageBackups(), 20);
            process.env.MAX_PAGE_BACKUPS = '5';
            assert.equal(getMaxPageBackups(), 5);
            process.env.MAX_PAGE_BACKUPS = '9999';
            assert.equal(getMaxPageBackups(), 500);
            process.env.MAX_PAGE_BACKUPS = 'invalid';
            assert.equal(getMaxPageBackups(), 20);
        } finally {
            if (prevEnv === undefined) delete process.env.MAX_PAGE_BACKUPS; else process.env.MAX_PAGE_BACKUPS = prevEnv;
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('safe literal parser follows JS string escape semantics', () => {
    const values = parseArrayLiteral("['line\\\none', 'cr\\\r\ntwo', '\\u{1F600}', '\\u0041\\x42']");
    assert.deepEqual(values, ['lineone', 'crtwo', '😀', 'AB']);
    assert.throws(() => parseArrayLiteral("['\\u{110000}']"), /转义无效/);
    assert.throws(() => parseArrayLiteral("['\\u{zz}']"), /转义无效/);
});

test('avatar magic bytes are detected', () => {
    assert.equal(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
    assert.equal(detectImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png');
    assert.equal(detectImageType(Buffer.from('GIF89a')), 'gif');
    assert.equal(detectImageType(Buffer.from('RIFF\0\0\0\0WEBP')), 'webp');
    assert.equal(detectImageType(Buffer.from('<svg onload=alert(1)>')), null);
    assert.equal(detectImageType(Buffer.alloc(0)), null);
});

test('markdown renderer still works with the current marked major version', () => {
    const html = renderSafeMarkdown('# Title\n\n**bold** [link](https://example.com "t") ![img](/a.png)');
    assert.match(html, /<h1>Title<\/h1>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<a href="https:\/\/example\.com" title="t" rel="noopener noreferrer">link<\/a>/);
    assert.match(html, /<img src="\/a\.png" alt="img" loading="lazy" referrerpolicy="no-referrer">/);
});

test('fetchJsonWithTimeout bounds slow response bodies, not just headers', async (t) => {
    const server = http.createServer((req, res) => {
        if (req.url === '/ok') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
            return;
        }
        if (req.url === '/error') {
            res.writeHead(502);
            res.end('<html>bad gateway</html>');
            return;
        }
        // Send headers immediately, then never finish the body.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"partial":');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    assert.deepEqual(await fetchJsonWithTimeout(`${base}/ok`), { ok: true });
    await assert.rejects(fetchJsonWithTimeout(`${base}/error`), /HTTP 502/);
    await assert.rejects(fetchJsonWithTimeout(`${base}/slow-body`, {}, 200), /超时/);
});

function runMulterMiddleware(middleware, { method = 'POST', headers = {}, body = null }) {
    const req = Readable.from(body ? [body] : []);
    req.method = method;
    req.headers = headers;
    return new Promise((resolve, reject) => {
        middleware(req, {}, (err) => {
            if (err) reject(err);
            else resolve(req);
        });
    });
}

test('multer shares root type-is@2.1.0 and handles bounded multipart and malformed headers', async () => {
    const rootRequire = createRequire(import.meta.url);
    const multerDir = path.dirname(rootRequire.resolve('multer/package.json'));
    const multerRequire = createRequire(path.join(multerDir, 'package.json'));
    const rootTypeIsPkg = rootRequire('type-is/package.json');
    const multerTypeIsPkg = multerRequire('type-is/package.json');
    const rootMimeDbPkg = rootRequire('mime-db/package.json');

    assert.equal(multerTypeIsPkg.version, rootTypeIsPkg.version);
    assert.equal(multerTypeIsPkg.version, '2.1.0');
    assert.equal(rootMimeDbPkg.version, '1.54.0');

    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 1024 * 1024, files: 1, fields: 5 },
        fileFilter: (_req, file, cb) => {
            cb(null, file.mimetype === 'image/png');
        },
    });
    const middleware = upload.single('avatar');

    // Multipart upload via multer (exercises aligned type-is@2.1.0 + mime-types@3.0.2 + mime-db@1.54.0 + append-field)
    const form = new FormData();
    form.append('note', 'avatar-upload');
    form.append('avatar', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'pic.png');
    const encoded = new Response(form);
    const bodyBuffer = Buffer.from(await encoded.arrayBuffer());
    const contentType = encoded.headers.get('content-type');

    const multipartReq = await runMulterMiddleware(middleware, {
        headers: {
            'content-type': contentType,
            'content-length': String(bodyBuffer.length),
        },
        body: bodyBuffer,
    });
    assert.equal(multipartReq.file?.originalname, 'pic.png');
    assert.equal(multipartReq.file?.size, 4);
    assert.equal(multipartReq.body?.note, 'avatar-upload');

    // Non-multipart and malformed Content-Type headers do not crash multer/type-is
    const jsonReq = await runMulterMiddleware(middleware, {
        headers: {
            'content-type': 'application/json',
            'content-length': '2',
        },
        body: Buffer.from('{}'),
    });
    assert.equal(jsonReq.file, undefined);

    const malformedReq = await runMulterMiddleware(middleware, {
        headers: {
            'content-type': 'not-a-valid-type; ???',
            'content-length': '3',
        },
        body: Buffer.from('raw'),
    });
    assert.equal(malformedReq.file, undefined);
});

test('express cookie helpers serialize and clear Secure HttpOnly cookies with Express 5', () => {
    const createMockExpressRes = () => {
        const headers = new Map();
        const res = Object.create(express.response);
        res.req = { secret: undefined };
        res.setHeader = (name, value) => {
            headers.set(String(name).toLowerCase(), value);
        };
        res.getHeader = (name) => headers.get(String(name).toLowerCase());
        return res;
    };

    const sampleValue = crypto.randomBytes(16).toString('hex');
    const secureReq = { secure: true, headers: {} };

    const setRes = createMockExpressRes();
    setAuthCookie(setRes, secureReq, sampleValue);
    const setCookieHeader = String(setRes.getHeader('set-cookie') || '');
    assert.ok(setCookieHeader.includes(`${AUTH_COOKIE_NAME}=${sampleValue}`));
    assert.ok(setCookieHeader.includes('HttpOnly'));
    assert.ok(setCookieHeader.includes('Secure'));
    assert.ok(setCookieHeader.includes('Path=/api'));

    const clearRes = createMockExpressRes();
    clearAuthCookie(clearRes, secureReq);
    const clearCookieHeader = String(clearRes.getHeader('set-cookie') || '');
    assert.ok(clearCookieHeader.includes(`${AUTH_COOKIE_NAME}=;`));
    assert.ok(clearCookieHeader.includes('Path=/api'));
    assert.ok(clearCookieHeader.includes('Expires=Thu, 01 Jan 1970'));
});

test('express, cors, and json middleware handle CORS headers, JSON bodies, and wildcard routes', async (t) => {
    const app = express();
    app.disable('x-powered-by');
    app.use(cors({ origin: ['https://panel.example.com'] }));
    app.use(express.json({ limit: '1mb' }));

    app.post('/echo-check', (req, res) => {
        res.json({ ok: true, matched: req.body?.name === 'alice' });
    });
    app.get('/{*splat}', (req, res) => {
        const segments = Array.isArray(req.params.splat) ? req.params.splat : [];
        res.json({ count: segments.length, matched: segments.join('/') === 'posts/2026/hello' });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const jsonRes = await fetch(`${base}/echo-check`, {
        method: 'POST',
        headers: {
            Origin: 'https://panel.example.com',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'alice' }),
    });
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.headers.get('access-control-allow-origin'), 'https://panel.example.com');
    assert.match(jsonRes.headers.get('vary') || '', /Origin/i);
    assert.deepEqual(await jsonRes.json(), { ok: true, matched: true });

    // Express 5 wildcard route syntax
    const spaRes = await fetch(`${base}/posts/2026/hello`);
    assert.equal(spaRes.status, 200);
    assert.deepEqual(await spaRes.json(), { count: 3, matched: true });
});

test('pg keeps pg-types 2.2.0 column parser semantics', () => {
    const dateVal = pg.types.getTypeParser(1082)('2024-01-02');
    assert.ok(dateVal instanceof Date);
    assert.equal(dateVal.getFullYear(), 2024);
    assert.equal(dateVal.getMonth(), 0);
    assert.equal(dateVal.getDate(), 2);

    const numericArray = pg.types.getTypeParser(1231)('{1.5,2.25,NULL}');
    assert.deepEqual(numericArray, [1.5, 2.25, null]);
});

test('pg parses bytea, timestamptz and intervals using the refreshed codecs', () => {
    assert.deepEqual(pg.types.getTypeParser(17)('\\x0041ff'), Buffer.from([0, 65, 255]));
    const instant = pg.types.getTypeParser(1184)('2026-12-19 08:25:57+08');
    assert.equal(instant.toISOString(), '2026-12-19T00:25:57.000Z');
    const interval = pg.types.getTypeParser(1186)('1 day 02:03:04.567');
    assert.deepEqual(
        [interval.days, interval.hours, interval.minutes, interval.seconds, interval.milliseconds],
        [1, 2, 3, 4, 567],
    );
});
