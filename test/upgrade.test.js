import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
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
import { getClientIp } from '../lib/http.js';

test('front matter parsing with js-yaml 5 is stateless and returns isolated objects', () => {
    const input = '---\ntitle: Post 0\ntags:\n  - a\n---\nBody 0\n';
    const first = parseFrontmatter(input);
    first.data.title = 'Mutated';
    first.data.tags.push('b');

    const second = parseFrontmatter(input);
    assert.equal(second.data.title, 'Post 0');
    assert.deepEqual(second.data.tags, ['a']);
    assert.equal(second.content.trim(), 'Body 0');
});

test('front matter rejects JavaScript eval blocks and unsupported languages', () => {
    assert.throws(
        () => parseFrontmatter('---js\n{ title: (function(){ throw new Error("should not run"); })() }\n---\nBody\n'),
        /不支持 JavaScript frontmatter/,
    );
    assert.throws(
        () => parseFrontmatter('---javascript\n{ title: "x" }\n---\nBody\n'),
        /不支持 JavaScript frontmatter/,
    );
    assert.throws(
        () => parseFrontmatter('---toml\ntitle = "x"\n---\nBody\n'),
        /不支持的 frontmatter 语言/,
    );
    assert.throws(
        () => parseFrontmatter('---\n- just-an-array\n---\nBody\n'),
        /frontmatter 必须是对象/,
    );
});

test('front matter parses YAML, JSON, BOM, CRLF, comments, merge keys, and horizontal rules', () => {
    assert.deepEqual(parseFrontmatter('Hello world\n'), {
        data: {},
        content: 'Hello world\n',
        isEmpty: false,
        excerpt: '',
    });

    const hr = parseFrontmatter('----\nnot frontmatter\n----\n');
    assert.deepEqual(hr.data, {});
    assert.equal(hr.content, '----\nnot frontmatter\n----\n');

    const bomCrlf = parseFrontmatter('\uFEFF---yaml\r\ntitle: CRLF\r\nyesWord: yes\r\nnoWord: no\r\n---\r\nBody\r\n');
    assert.equal(bomCrlf.data.title, 'CRLF');
    assert.equal(bomCrlf.data.yesWord, 'yes');
    assert.equal(bomCrlf.data.noWord, 'no');
    assert.equal(bomCrlf.content, 'Body\r\n');

    const jsonFm = parseFrontmatter('---json\n{"title":"JSON Post","draft":false}\n---\nJson body\n');
    assert.deepEqual(jsonFm.data, { title: 'JSON Post', draft: false });
    assert.equal(jsonFm.content, 'Json body\n');

    const emptyFm = parseFrontmatter('---\n# comment only\n---\nAfter empty\n');
    assert.deepEqual(emptyFm.data, {});
    assert.equal(emptyFm.isEmpty, true);
    assert.equal(emptyFm.content, 'After empty\n');

    const merged = parseFrontmatter('---\nbase: &base\n  category: Tech\n<<: *base\ntitle: Merged\ndescription: |\n  line1\n  ---\n  line2\n---\nBody\n');
    assert.equal(merged.data.category, 'Tech');
    assert.equal(merged.data.title, 'Merged');
    assert.equal(merged.data.description, 'line1\n---\nline2\n');
    assert.equal(merged.content, 'Body\n');

    assert.equal(stringifyFrontmatter('Plain body', {}), 'Plain body\n');
    assert.equal(stringifyFrontmatter('---\nold: 1\n---\nBody\n', { title: 'New' }), '---\nold: 1\ntitle: New\n---\nBody\n');
});

test('front matter parser resists ReDoS, strips prototype-polluting keys, and bounds YAML aliases', () => {
    const start = performance.now();
    const whitespaceHeavy = `---\n${'   \n'.repeat(50_000)}---\nBody\n`;
    const parsedEmpty = parseFrontmatter(whitespaceHeavy);
    const elapsedMs = performance.now() - start;
    assert.equal(parsedEmpty.isEmpty, true);
    assert.equal(parsedEmpty.content, 'Body\n');
    assert.ok(elapsedMs < 1000, `expected linear-time parse, got ${elapsedMs.toFixed(1)}ms`);

    const yamlProto = parseFrontmatter('---\n__proto__:\n  polluted: true\nconstructor:\n  bad: 1\ntitle: Safe\n---\nBody\n');
    assert.equal(Object.hasOwn(yamlProto.data, '__proto__'), false);
    assert.equal(Object.hasOwn(yamlProto.data, 'constructor'), false);
    assert.equal(yamlProto.data.title, 'Safe');
    assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);

    assert.throws(
        () => parseFrontmatter('---\nfn: !!js/function "function() { return 1; }"\n---\nBody\n'),
        /unknown scalar tag/,
    );

    const jsonProto = parseFrontmatter('---json\n{"__proto__":{"polluted":true},"prototype":{"bad":1},"title":"Safe"}\n---\nBody\n');
    assert.equal(Object.hasOwn(jsonProto.data, '__proto__'), false);
    assert.equal(Object.hasOwn(jsonProto.data, 'prototype'), false);
    assert.equal(jsonProto.data.title, 'Safe');

    const stringified = stringifyFrontmatter('---json\n{"__proto__":{"polluted":true},"old":1}\n---\nBody\n', { title: 'Safe' });
    assert.equal(stringified, '---\nold: 1\ntitle: Safe\n---\nBody\n');

    const aliasLines = ['a: &a [1, 2]'];
    for (let i = 0; i < 60; i += 1) {
        aliasLines.push(`k${i}: *a`);
    }
    assert.throws(
        () => parseFrontmatter(`---\n${aliasLines.join('\n')}\n---\nBody\n`),
        /maxAliases/,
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
    let captured = null;
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 } });
    const uploadSingle = upload.single('avatar');
    const server = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/upload') {
            res.writeHead(404).end();
            return;
        }
        uploadSingle(req, res, (err) => {
            if (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end('{"ok":false}');
                return;
            }
            captured = {
                hasFile: Boolean(req.file),
                filename: req.file?.originalname ?? null,
                size: req.file?.size ?? 0,
                label: req.body?.label ?? null,
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        });
    });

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
    assert.deepEqual(await mpRes.json(), { ok: true });
    assert.deepEqual(captured, {
        hasFile: true,
        filename: 'a.png',
        size: 4,
        label: 'test-avatar',
    });

    // Non-multipart request is skipped cleanly by multer
    captured = null;
    const jsonRes = await fetch(`${base}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"ok":true}',
    });
    assert.equal(jsonRes.status, 200);
    assert.deepEqual(await jsonRes.json(), { ok: true });
    assert.deepEqual(captured, {
        hasFile: false,
        filename: null,
        size: 0,
        label: null,
    });

    // Malformed Content-Type does not crash multer/type-is
    captured = null;
    const badRes = await fetch(`${base}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': ';;;' },
        body: 'raw',
    });
    assert.equal(badRes.status, 200);
    assert.deepEqual(await badRes.json(), { ok: true });
    assert.deepEqual(captured, {
        hasFile: false,
        filename: null,
        size: 0,
        label: null,
    });
});

test('pg 8 integrates cleanly with pg-types 4.1.0 and postgres-interval 4.1.1', () => {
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

    // Arrays, bytea, JSON, ranges, and intervals (postgres-array 3.x, postgres-bytea 3.x, postgres-interval 4.x)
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
    assert.equal(interval.toPostgres(), '1 year 2 months 3 days 4 hours 5 minutes 6.789 seconds');

    const negInterval = parseInterval('-1 year -2 mons -3 days -04:05:06.5');
    assert.equal(negInterval.years, -1);
    assert.equal(negInterval.hours, -4);
    assert.equal(negInterval.milliseconds, -500);
    assert.equal(parseInterval('').toISOString(), 'P0Y0M0DT0H0M0S');
    assert.equal(parseInterval('').toISOStringShort(), 'PT0S');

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
    let observedClient = null;
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');
    app.get('/ip', (req, res) => {
        observedClient = { ip: getClientIp(req), ips: req.ips };
        res.json({ ok: true });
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
    assert.deepEqual(await v4Res.json(), { ok: true });
    assert.deepEqual(observedClient, {
        ip: '203.0.113.9',
        ips: ['203.0.113.9', '127.0.0.1'],
    });

    const v6Res = await fetch(`${base}/ip`, {
        headers: { 'X-Forwarded-For': '2001:db8::42' },
    });
    assert.equal(v6Res.status, 200);
    assert.deepEqual(await v6Res.json(), { ok: true });
    assert.deepEqual(observedClient, {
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
        fs.writeFileSync(passFile, 'localhost:5432:mizuki_admin:mizuki_write:alpha\\:beta\n', { mode: 0o600 });
        process.env.PGPASSFILE = passFile;
        delete process.env.PGPASSWORD;

        const matched = await new Promise((resolve) => {
            pgpass({ host: 'localhost', port: 5432, database: 'mizuki_admin', user: 'mizuki_write' }, resolve);
        });
        assert.equal(matched, 'alpha:beta');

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

test('argparse 3.x parses arguments and formats help output cleanly', () => {
    const require = createRequire(import.meta.url);
    const { ArgumentParser } = require('argparse');
    const parser = new ArgumentParser({ prog: 'mizuki-test', add_help: false });
    parser.add_argument('-c', '--compact', { action: 'store_true', help: 'compact output' });
    const parsed = parser.parse_args(['--compact']);
    assert.equal(parsed.compact, true);
    assert.match(parser.format_help(), /usage: mizuki-test/);
});

test('Express 5 works end-to-end with upgraded content-type 3.x, media-typer 2.x, content-disposition 3.x, cookie 1.x, path-to-regexp 9.x, and statuses 3.x', async (t) => {
    const prevCookieSecure = process.env.COOKIE_SECURE;
    delete process.env.COOKIE_SECURE;
    t.after(() => {
        if (prevCookieSecure === undefined) delete process.env.COOKIE_SECURE;
        else process.env.COOKIE_SECURE = prevCookieSecure;
    });

    let lastEcho = null;
    let lastRoute = null;
    let lastErrorType = null;

    const app = express();
    app.disable('x-powered-by');
    app.use(express.json({ limit: '64b' }));
    app.use(express.urlencoded({ extended: true, limit: '1kb', parameterLimit: 100 }));

    // content-type 3.x + media-typer 2.x + body-parser + negotiator
    app.post('/echo', (req, res) => {
        lastEcho = {
            body: req.body,
            isJson: req.is('json'),
            isVendorJson: req.is('+json'),
            accepted: req.accepts(['json', 'html']),
        };
        res.json({ ok: true });
    });

    // content-disposition 3.x
    app.get('/download', (_req, res) => {
        res.attachment('测试文章.md');
        res.send('file-bytes');
    });
    app.get('/download-ascii', (_req, res) => {
        res.attachment('report.pdf');
        res.send('file-bytes');
    });

    // cookie 1.x via lib/auth.js setAuthCookie / clearAuthCookie
    app.post('/cookie/set', (_req, res) => {
        setAuthCookie(res, { secure: true }, 'sample-value');
        res.json({ ok: true });
    });
    app.post('/cookie/clear', (_req, res) => {
        clearAuthCookie(res, { secure: true });
        res.json({ ok: true });
    });

    // statuses 3.x + redirect
    app.get('/status/404', (_req, res) => {
        res.sendStatus(404);
    });
    app.get('/status/413', (_req, res) => {
        res.sendStatus(413);
    });
    app.get('/go', (_req, res) => {
        res.redirect(302, '/login');
    });

    // path-to-regexp 9.x: nested wildcard (*slug), named param (:username), and SPA fallback ({*splat})
    const postsRouter = express.Router();
    postsRouter.get('/*slug', (req, res) => {
        lastRoute = { slug: req.params.slug };
        res.json({ ok: true });
    });
    app.use('/api/posts', postsRouter);
    app.get('/api/users/:username', (req, res) => {
        lastRoute = { username: req.params.username };
        res.json({ ok: true });
    });
    app.use('/api', (_req, res) => {
        res.status(404).json({ error: '接口不存在' });
    });
    app.get('/{*splat}', (req, res) => {
        lastRoute = { spa: true, splat: req.params.splat ?? [] };
        res.json({ ok: true });
    });

    // Error handler verifying http-errors + statuses 3.x (e.g. 413 entity.too.large, 400 decode error)
    app.use((err, _req, res, _next) => {
        const status = Number.isInteger(err?.status) ? err.status : 500;
        lastErrorType = err?.type ?? null;
        res.status(status).json({ status });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    // 1. JSON body parsing & Accept negotiation (content-type 3.x + negotiator + type-is + media-typer 2.x)
    const jsonRes = await fetch(`${base}/echo`, {
        method: 'POST',
        headers: {
            'Content-Type': ' APPLICATION/JSON ; Charset="UTF-8" ',
            Accept: 'text/html;q=0.5, application/json;q=0.9',
        },
        body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(jsonRes.status, 200);
    assert.deepEqual(await jsonRes.json(), { ok: true });
    assert.deepEqual(lastEcho, {
        body: { hello: 'world' },
        isJson: 'json',
        isVendorJson: false,
        accepted: 'json',
    });

    // 1b. Structured syntax suffix (+json) matching through type-is + media-typer 2.x
    const vendorRes = await fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.api+json' },
        body: '{}',
    });
    assert.equal(vendorRes.status, 200);
    assert.equal(lastEcho.isVendorJson, 'application/vnd.api+json');

    // 2. URL-encoded body parsing
    const formRes = await fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: 'title=Mizuki&draft=false',
    });
    assert.equal(formRes.status, 200);
    assert.deepEqual(lastEcho.body, { title: 'Mizuki', draft: 'false' });

    // 3. Oversized JSON payload triggers body-parser / raw-body / http-errors 413 cleanly
    lastErrorType = null;
    const largeRes = await fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: 'x'.repeat(200) }),
    });
    assert.equal(largeRes.status, 413);
    assert.deepEqual(await largeRes.json(), { status: 413 });
    assert.equal(lastErrorType, 'entity.too.large');

    // 4. content-disposition 3.x (ASCII + UTF-8 filename)
    const dlRes = await fetch(`${base}/download`);
    assert.equal(dlRes.status, 200);
    const cd = dlRes.headers.get('content-disposition');
    assert.match(cd, /^attachment;/);
    assert.match(cd, /filename\*=UTF-8''%E6%B5%8B%E8%AF%95%E6%96%87%E7%AB%A0\.md/);

    const dlAsciiRes = await fetch(`${base}/download-ascii`);
    assert.equal(dlAsciiRes.status, 200);
    assert.equal(dlAsciiRes.headers.get('content-disposition'), 'attachment; filename=report.pdf');

    // 5. cookie 1.x via setAuthCookie / clearAuthCookie
    const setRes = await fetch(`${base}/cookie/set`, { method: 'POST' });
    assert.equal(setRes.status, 200);
    const setCookieHeader = setRes.headers.get('set-cookie');
    assert.ok(setCookieHeader.startsWith(`${AUTH_COOKIE_NAME}=sample-value;`));
    assert.match(setCookieHeader, /HttpOnly/);
    assert.match(setCookieHeader, /Secure/);
    assert.match(setCookieHeader, /SameSite=Lax/);
    assert.match(setCookieHeader, /Path=\/api/);
    assert.match(setCookieHeader, /Max-Age=604800/);

    const clearRes = await fetch(`${base}/cookie/clear`, { method: 'POST' });
    assert.equal(clearRes.status, 200);
    const clearCookieHeader = clearRes.headers.get('set-cookie');
    assert.ok(clearCookieHeader.startsWith(`${AUTH_COOKIE_NAME}=;`));
    assert.match(clearCookieHeader, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);

    // 6. statuses 3.x (sendStatus + redirect)
    const st404 = await fetch(`${base}/status/404`);
    assert.equal(st404.status, 404);
    assert.equal(await st404.text(), 'Not Found');

    const st413 = await fetch(`${base}/status/413`);
    assert.equal(st413.status, 413);
    assert.equal(await st413.text(), 'Content Too Large');

    const redir = await fetch(`${base}/go`, { redirect: 'manual' });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get('location'), '/login');

    // 7. path-to-regexp 9.x routing (wildcard, nested UTF-8, named param, SPA fallback, invalid encoding)
    const postRes = await fetch(`${base}/api/posts/2026/${encodeURIComponent('中文文章')}`);
    assert.equal(postRes.status, 200);
    assert.deepEqual(lastRoute, { slug: ['2026', '中文文章'] });

    const userRes = await fetch(`${base}/api/users/alice_01`);
    assert.equal(userRes.status, 200);
    assert.deepEqual(lastRoute, { username: 'alice_01' });

    const apiMissing = await fetch(`${base}/api/unknown`);
    assert.equal(apiMissing.status, 404);
    assert.deepEqual(await apiMissing.json(), { error: '接口不存在' });

    const spaRoot = await fetch(`${base}/`);
    assert.equal(spaRoot.status, 200);
    assert.deepEqual(lastRoute, { spa: true, splat: [] });

    const spaNested = await fetch(`${base}/editor/posts/hello`);
    assert.equal(spaNested.status, 200);
    assert.deepEqual(lastRoute, { spa: true, splat: ['editor', 'posts', 'hello'] });

    const badEncoding = await fetch(`${base}/api/users/%E0%A4%A`);
    assert.equal(badEncoding.status, 400);
});

test('express.static serves files with ETag, 304 conditional cache, and 404 via statuses 3.x', async (t) => {
    const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mizuki-static-'));
    t.after(() => {
        fs.rmSync(staticDir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(staticDir, 'hello.txt'), 'static-ok');

    const serveStatic = express.static(staticDir);
    const server = http.createServer((req, res) => {
        serveStatic(req, res, () => {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const staticOk = await fetch(`${base}/hello.txt`);
    assert.equal(staticOk.status, 200);
    assert.equal(await staticOk.text(), 'static-ok');
    const etag = staticOk.headers.get('etag');
    assert.ok(etag);

    const notModifiedStatus = await new Promise((resolve, reject) => {
        const req = http.get(`${base}/hello.txt`, { headers: { 'If-None-Match': etag } }, (res) => {
            res.resume();
            resolve(res.statusCode);
        });
        req.on('error', reject);
    });
    assert.equal(notModifiedStatus, 304);

    const missing = await fetch(`${base}/missing.txt`);
    assert.equal(missing.status, 404);
});
