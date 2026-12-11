import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import matter from 'gray-matter';
import multer from 'multer';
import pg from 'pg';

import {
    AUTH_COOKIE_NAME,
    createCsrfMiddleware,
    getCookieToken,
    getRequestToken,
    isAllowedOrigin,
    isSecureCookie,
    parseCookies,
} from '../lib/auth.js';
import { parseFrontmatter, stringifyFrontmatter } from '../lib/frontmatter.js';
import { fetchJsonWithTimeout } from '../lib/fetch.js';
import { parseArrayLiteral } from '../lib/safe-literal.js';
import { renderSafeMarkdown } from '../lib/markdown.js';
import { getMaxPageBackups, pruneResourceBackups } from '../routes/pages.js';
import { detectImageType } from '../routes/settings.js';
import { getClientIp } from '../lib/http.js';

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

test('multer works with deduplicated type-is 2.x for multipart, JSON, and malformed Content-Type', async (t) => {
    const app = express();
    const upload = multer({ storage: multer.memoryStorage() });
    app.post('/upload', upload.single('avatar'), (req, res) => {
        res.json({
            hasFile: Boolean(req.file),
            filename: req.file?.originalname ?? null,
            size: req.file?.size ?? 0,
            label: req.body?.label ?? null,
        });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    // Valid multipart/form-data upload
    const form = new FormData();
    form.append('label', 'test-avatar');
    form.append('avatar', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'a.png');
    const mpRes = await fetch(`${base}/upload`, { method: 'POST', body: form });
    assert.equal(mpRes.status, 200);
    assert.deepEqual(await mpRes.json(), {
        hasFile: true,
        filename: 'a.png',
        size: 4,
        label: 'test-avatar',
    });

    // Non-multipart request is skipped cleanly by multer
    const jsonRes = await fetch(`${base}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"ok":true}',
    });
    assert.equal(jsonRes.status, 200);
    assert.deepEqual(await jsonRes.json(), {
        hasFile: false,
        filename: null,
        size: 0,
        label: null,
    });

    // Malformed Content-Type does not crash multer/type-is
    const badRes = await fetch(`${base}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': ';;;' },
        body: 'raw',
    });
    assert.equal(badRes.status, 200);
    assert.deepEqual(await badRes.json(), {
        hasFile: false,
        filename: null,
        size: 0,
        label: null,
    });
});

test('pg 8 integrates cleanly with pg-types 4.1.0 and its aligned parsers', () => {
    const { builtins } = pg.types;

    // Schema types used by mizuki-writer (users, login_history, operation_logs)
    const result = new pg.Result();
    result.addFields([
        { name: 'id', dataTypeID: builtins.INT4, format: 'text' },
        { name: 'cnt', dataTypeID: builtins.INT8, format: 'text' },
        { name: 'username', dataTypeID: builtins.VARCHAR, format: 'text' },
        { name: 'detail', dataTypeID: builtins.TEXT, format: 'text' },
        { name: 'success', dataTypeID: builtins.BOOL, format: 'text' },
        { name: 'created_at', dataTypeID: builtins.TIMESTAMPTZ, format: 'text' },
    ]);
    const parsedRow = result.parseRow([
        '42',
        '128',
        'admin',
        '登录成功',
        't',
        '2026-12-12 01:43:24.123456+08',
    ]);
    assert.equal(parsedRow.id, 42);
    assert.equal(parsedRow.cnt, '128');
    assert.equal(parsedRow.username, 'admin');
    assert.equal(parsedRow.detail, '登录成功');
    assert.equal(parsedRow.success, true);
    assert.ok(parsedRow.created_at instanceof Date);
    assert.equal(parsedRow.created_at.toISOString(), '2026-12-11T17:43:24.123Z');

    // Timestamptz / Timestamp / Date (pg-types v4 returns DATE as raw YYYY-MM-DD string)
    const parseTimestamptz = pg.types.getTypeParser(builtins.TIMESTAMPTZ, 'text');
    assert.equal(parseTimestamptz('infinity'), Infinity);
    assert.equal(parseTimestamptz('-infinity'), -Infinity);

    const parseTimestamp = pg.types.getTypeParser(builtins.TIMESTAMP, 'text');
    assert.equal(parseTimestamp('2024-01-02 03:04:05.5').toISOString(), '2024-01-02T03:04:05.500Z');

    const parseDate = pg.types.getTypeParser(builtins.DATE, 'text');
    assert.equal(parseDate('2024-01-02'), '2024-01-02');

    // Arrays, bytea, JSON, ranges, and intervals (postgres-array 3.x, postgres-bytea 3.x, postgres-interval 3.x)
    const parseIntArray = pg.types.getTypeParser(1007, 'text');
    assert.deepEqual(parseIntArray('{}'), []);
    assert.deepEqual(parseIntArray('{1,NULL,3}'), [1, null, 3]);
    assert.deepEqual(parseIntArray('{{1,2},{3,4}}'), [[1, 2], [3, 4]]);

    const parseBoolArray = pg.types.getTypeParser(1000, 'text');
    assert.deepEqual(parseBoolArray('{t,f,NULL}'), [true, false, null]);

    const parseBytea = pg.types.getTypeParser(builtins.BYTEA, 'text');
    assert.deepEqual(parseBytea('\\xdeadbeef'), Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    assert.deepEqual(parseBytea('a\\000b'), Buffer.from([0x61, 0x00, 0x62]));

    const parseByteaArray = pg.types.getTypeParser(1001, 'text');
    assert.deepEqual(parseByteaArray('{"\\\\x0102",NULL}'), [Buffer.from([0x01, 0x02]), null]);

    const parseInterval = pg.types.getTypeParser(builtins.INTERVAL, 'text');
    const interval = parseInterval('1 year 2 mons 3 days 04:05:06.789');
    assert.equal(interval.years, 1);
    assert.equal(interval.months, 2);
    assert.equal(interval.days, 3);
    assert.equal(interval.hours, 4);
    assert.equal(interval.minutes, 5);
    assert.equal(interval.seconds, 6);
    assert.equal(interval.milliseconds, 789);
    assert.equal(interval.toISOString(), 'P1Y2M3DT4H5M6.789S');

    const parseIntervalArray = pg.types.getTypeParser(1187, 'text');
    const intervals = parseIntervalArray('{"01:02:03",NULL}');
    assert.equal(intervals.length, 2);
    assert.equal(intervals[0].toISOStringShort(), 'PT1H2M3S');
    assert.equal(intervals[1], null);

    const parseJsonb = pg.types.getTypeParser(builtins.JSONB, 'text');
    assert.deepEqual(parseJsonb('{"role":"admin"}'), { role: 'admin' });

    const parseInt4Range = pg.types.getTypeParser(builtins.INT4RANGE, 'text');
    const range = parseInt4Range('[1,10)');
    assert.equal(range.lower, 1);
    assert.equal(range.upper, 10);
    assert.equal(range.isLowerBoundClosed(), true);
    assert.equal(range.isUpperBoundClosed(), false);

    // Binary parsers and TypeOverrides integration
    const parseInt4Bin = pg.types.getTypeParser(builtins.INT4, 'binary');
    assert.equal(parseInt4Bin(Buffer.from([0x00, 0x00, 0x01, 0x00])), 256);

    const overrides = new pg.TypeOverrides();
    overrides.setTypeParser(builtins.INT8, (val) => BigInt(val));
    assert.equal(overrides.getTypeParser(builtins.INT8, 'text')('9007199254740993'), 9007199254740993n);
    assert.equal(pg.types.getTypeParser(builtins.INT8, 'text')('9007199254740993'), '9007199254740993');
});

test('proxy-addr and Express trust proxy work cleanly with upgraded ipaddr.js 2.5.0', async (t) => {
    const require = createRequire(import.meta.url);
    const proxyaddr = require('proxy-addr');

    const trustLoopback = proxyaddr.compile('loopback');
    assert.equal(trustLoopback('127.0.0.1', 0), true);
    assert.equal(trustLoopback('::1', 0), true);
    assert.equal(trustLoopback('::ffff:127.0.0.1', 0), true);
    assert.equal(trustLoopback('10.0.0.1', 0), false);
    assert.equal(trustLoopback('invalid', 0), false);

    const trustMask = proxyaddr.compile('192.168.1.0/255.255.255.0');
    assert.equal(trustMask('192.168.1.42', 0), true);
    assert.equal(trustMask('192.168.2.1', 0), false);

    // Cross-family mapped subnet protections remain intact
    const trustMapped = proxyaddr.compile('::ffff:10.0.0.0/104');
    assert.equal(trustMapped('10.1.2.3', 0), true);
    assert.equal(trustMapped('::ffff:10.1.2.3', 0), true);
    assert.equal(trustMapped('2001:db8::1', 0), false);

    const trustV6 = proxyaddr.compile('2001:db8::/32');
    assert.equal(trustV6('2001:db8::1', 0), true);
    assert.equal(trustV6('10.0.0.1', 0), false);
    assert.equal(trustV6('::ffff:10.0.0.1', 0), false);

    assert.throws(() => proxyaddr.compile('not-an-ip'), TypeError);
    assert.throws(() => proxyaddr.compile('10.0.0.1/33'), TypeError);

    // End-to-end Express trust proxy check with loopback and hop-count modes
    const app = express();
    app.set('trust proxy', 'loopback');
    app.get('/ip', (req, res) => {
        res.json({ ip: getClientIp(req), ips: req.ips });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const v4Res = await fetch(`${base}/ip`, {
        headers: { 'X-Forwarded-For': '203.0.113.9, 127.0.0.1' },
    });
    assert.equal(v4Res.status, 200);
    assert.deepEqual(await v4Res.json(), {
        ip: '203.0.113.9',
        ips: ['203.0.113.9', '127.0.0.1'],
    });

    const v6Res = await fetch(`${base}/ip`, {
        headers: { 'X-Forwarded-For': '2001:db8::42' },
    });
    assert.equal(v6Res.status, 200);
    assert.deepEqual(await v6Res.json(), {
        ip: '2001:db8::42',
        ips: ['2001:db8::42'],
    });
});

test('pgpass 1.0.6 reads matching entries without split2', async () => {
    const require = createRequire(import.meta.url);
    const pgpass = require('pgpass');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mizuki-pgpass-'));
    const passFile = path.join(dir, '.pgpass');
    const prevPgPassFile = process.env.PGPASSFILE;
    const prevPgPassword = process.env.PGPASSWORD;
    try {
        fs.writeFileSync(passFile, 'localhost:5432:mizuki_admin:mizuki_write:s3cr\\:et\n', { mode: 0o600 });
        process.env.PGPASSFILE = passFile;
        delete process.env.PGPASSWORD;

        const matched = await new Promise((resolve) => {
            pgpass({ host: 'localhost', port: 5432, database: 'mizuki_admin', user: 'mizuki_write' }, resolve);
        });
        assert.equal(matched, 's3cr:et');

        const unmatched = await new Promise((resolve) => {
            pgpass({ host: 'localhost', port: 5432, database: 'other_db', user: 'mizuki_write' }, resolve);
        });
        assert.equal(unmatched, undefined);
    } finally {
        if (prevPgPassFile === undefined) delete process.env.PGPASSFILE; else process.env.PGPASSFILE = prevPgPassFile;
        if (prevPgPassword === undefined) delete process.env.PGPASSWORD; else process.env.PGPASSWORD = prevPgPassword;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('argparse 1.x formats help output with upgraded sprintf-js 1.1.3', () => {
    const require = createRequire(import.meta.url);
    const { ArgumentParser } = require('argparse');
    const parser = new ArgumentParser({ prog: 'mizuki-test', addHelp: false });
    parser.addArgument(['-c', '--compact'], { action: 'storeTrue', help: 'compact output' });
    const parsed = parser.parseArgs(['--compact']);
    assert.equal(parsed.compact, true);
    assert.match(parser.formatHelp(), /usage: mizuki-test/);
});
