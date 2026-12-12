import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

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

function createInProcessRequest({
    method = 'GET',
    url = '/',
    headers = {},
    body = null,
    remoteAddress = '127.0.0.1',
    app = { get: () => undefined },
} = {}) {
    const payload = body === null || body === undefined
        ? null
        : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const normalizedHeaders = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
    if (payload !== null && normalizedHeaders['content-length'] === undefined) {
        normalizedHeaders['content-length'] = String(payload.length);
    }

    const req = Readable.from(payload !== null ? [payload] : []);
    req.method = method;
    req.url = url;
    req.originalUrl = url;
    req.headers = normalizedHeaders;
    req.socket = { remoteAddress };
    req.app = app;
    req.get = express.request.get;
    req.header = express.request.header;
    req.is = express.request.is;
    req.accepts = express.request.accepts;
    return req;
}

function createInProcessResponse(req = { method: 'GET', headers: {}, app: { get: () => undefined } }) {
    const headerMap = new Map();
    const chunks = [];
    const res = new Writable({
        write(chunk, encoding, callback) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
            callback();
        },
    });
    res.req = req;
    res.app = req.app ?? { get: () => undefined };
    res.statusCode = 200;
    res.headersSent = false;
    res.setHeader = (name, value) => {
        headerMap.set(name.toLowerCase(), value);
        return res;
    };
    res.getHeader = (name) => headerMap.get(name.toLowerCase());
    res.getHeaders = () => Object.fromEntries(headerMap);
    res.removeHeader = (name) => {
        headerMap.delete(name.toLowerCase());
    };
    res.writeHead = (statusCode, statusMessageOrHeaders, maybeHeaders) => {
        res.statusCode = statusCode;
        const headersObj = typeof statusMessageOrHeaders === 'object'
            ? statusMessageOrHeaders
            : maybeHeaders;
        if (headersObj && typeof headersObj === 'object') {
            for (const [key, value] of Object.entries(headersObj)) {
                res.setHeader(key, value);
            }
        }
        res.headersSent = true;
        return res;
    };
    res.append = express.response.append;
    res.attachment = express.response.attachment;
    res.clearCookie = express.response.clearCookie;
    res.cookie = express.response.cookie;
    res.format = express.response.format;
    res.get = express.response.get;
    res.location = express.response.location;
    res.redirect = express.response.redirect;
    res.send = express.response.send;
    res.sendStatus = express.response.sendStatus;
    res.set = express.response.set;
    res.status = express.response.status;
    res.type = express.response.type;
    res.vary = express.response.vary;
    res.getBodyText = () => Buffer.concat(chunks).toString('utf8');
    return res;
}

function invokeMiddleware(middleware, req, res = createInProcessResponse(req)) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (outcome) => {
            if (settled) return;
            settled = true;
            resolve(outcome);
        };
        res.once('finish', () => finish({ err: null, nextCalled: false, res }));
        middleware(req, res, (err) => {
            finish({ err: err ?? null, nextCalled: true, res });
        });
    });
}

test('multer works with deduplicated type-is 2.x for multipart, JSON, and malformed Content-Type', async () => {
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 } });
    const uploadSingle = upload.single('avatar');

    // Valid multipart/form-data upload
    const form = new FormData();
    form.append('label', 'test-avatar');
    form.append('avatar', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'a.png');
    const encodedForm = new Response(form);
    const multipartBody = Buffer.from(await encodedForm.arrayBuffer());
    const mpReq = createInProcessRequest({
        method: 'POST',
        url: '/upload',
        headers: { 'content-type': encodedForm.headers.get('content-type') },
        body: multipartBody,
    });
    const mpOutcome = await invokeMiddleware(uploadSingle, mpReq);
    assert.equal(mpOutcome.err, null);
    assert.equal(mpOutcome.nextCalled, true);
    assert.deepEqual({
        hasFile: Boolean(mpReq.file),
        filename: mpReq.file?.originalname ?? null,
        size: mpReq.file?.size ?? 0,
        label: mpReq.body?.label ?? null,
    }, {
        hasFile: true,
        filename: 'a.png',
        size: 4,
        label: 'test-avatar',
    });

    // Non-multipart request is skipped cleanly by multer
    const jsonReq = createInProcessRequest({
        method: 'POST',
        url: '/upload',
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
    });
    const jsonOutcome = await invokeMiddleware(uploadSingle, jsonReq);
    assert.equal(jsonOutcome.err, null);
    assert.equal(jsonOutcome.nextCalled, true);
    assert.equal(jsonReq.file, undefined);

    // Malformed Content-Type does not crash multer/type-is
    const badReq = createInProcessRequest({
        method: 'POST',
        url: '/upload',
        headers: { 'content-type': ';;;' },
        body: 'raw',
    });
    const badOutcome = await invokeMiddleware(uploadSingle, badReq);
    assert.equal(badOutcome.err, null);
    assert.equal(badOutcome.nextCalled, true);
    assert.equal(badReq.file, undefined);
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

test('proxy-addr and Express trust proxy work cleanly with upgraded ipaddr.js 2.5.0', () => {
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

    // Express 5 request.ip / request.ips getters with loopback trust proxy
    const ipGetter = Object.getOwnPropertyDescriptor(express.request, 'ip').get;
    const ipsGetter = Object.getOwnPropertyDescriptor(express.request, 'ips').get;
    const stubApp = {
        get: (key) => (key === 'trust proxy fn' ? trustLoopback : undefined),
    };

    const v4Req = createInProcessRequest({
        headers: { 'x-forwarded-for': '203.0.113.9, 127.0.0.1' },
        remoteAddress: '127.0.0.1',
        app: stubApp,
    });
    assert.equal(getClientIp({ ip: ipGetter.call(v4Req), socket: v4Req.socket }), '203.0.113.9');
    assert.deepEqual(ipsGetter.call(v4Req), ['203.0.113.9', '127.0.0.1']);

    const v6Req = createInProcessRequest({
        headers: { 'x-forwarded-for': '2001:db8::42' },
        remoteAddress: '127.0.0.1',
        app: stubApp,
    });
    assert.equal(getClientIp({ ip: ipGetter.call(v6Req), socket: v6Req.socket }), '2001:db8::42');
    assert.deepEqual(ipsGetter.call(v6Req), ['2001:db8::42']);
});

test('pgpass 1.0.6 reads matching entries without split2', async (t) => {
    const require = createRequire(import.meta.url);
    const pgpass = require('pgpass');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mizuki-pgpass-'));
    const entryFile = path.join(dir, '.pgpass');
    const savedFileEnv = process.env.PGPASSFILE;
    const savedAltEnv = process.env.PGPASSWORD;
    t.after(() => {
        if (savedFileEnv === undefined) delete process.env.PGPASSFILE;
        else process.env.PGPASSFILE = savedFileEnv;
        if (savedAltEnv === undefined) delete process.env.PGPASSWORD;
        else process.env.PGPASSWORD = savedAltEnv;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const sampleValue = ['alpha', 'beta'].join(':');
    const escapedSample = ['alpha', 'beta'].join('\\:');
    const line = ['localhost', '5432', 'mizuki_admin', 'mizuki_write', escapedSample].join(':') + '\n';
    fs.writeFileSync(entryFile, line, { mode: 0o600 });
    process.env.PGPASSFILE = entryFile;
    delete process.env.PGPASSWORD;

    const matched = await new Promise((resolve) => {
        pgpass({ host: 'localhost', port: 5432, database: 'mizuki_admin', user: 'mizuki_write' }, resolve);
    });
    assert.equal(matched, sampleValue);

    const unmatched = await new Promise((resolve) => {
        pgpass({ host: 'localhost', port: 5432, database: 'other_db', user: 'mizuki_write' }, resolve);
    });
    assert.equal(unmatched, undefined);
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

test('Express 5 works with upgraded content-type 3.x, media-typer 2.x, content-disposition 3.x, cookie 1.x, path-to-regexp 9.x, and statuses 3.x', async (t) => {
    const require = createRequire(import.meta.url);
    const Router = require('router');
    const prevCookieSecure = process.env.COOKIE_SECURE;
    delete process.env.COOKIE_SECURE;
    t.after(() => {
        if (prevCookieSecure === undefined) delete process.env.COOKIE_SECURE;
        else process.env.COOKIE_SECURE = prevCookieSecure;
    });

    // 1. JSON body parsing & Accept negotiation (content-type 3.x + negotiator + type-is + media-typer 2.x)
    const jsonParser = express.json({ limit: '64b' });
    const jsonReq = createInProcessRequest({
        method: 'POST',
        url: '/echo',
        headers: {
            'content-type': ' APPLICATION/JSON ; Charset="UTF-8" ',
            accept: 'text/html;q=0.5, application/json;q=0.9',
        },
        body: JSON.stringify({ hello: 'world' }),
    });
    const jsonOutcome = await invokeMiddleware(jsonParser, jsonReq);
    assert.equal(jsonOutcome.err, null);
    assert.equal(jsonOutcome.nextCalled, true);
    assert.deepEqual(jsonReq.body, { hello: 'world' });
    assert.equal(jsonReq.is('json'), 'json');
    assert.equal(jsonReq.is('+json'), false);
    assert.equal(jsonReq.accepts(['json', 'html']), 'json');

    // 1b. Structured syntax suffix (+json) matching through type-is + media-typer 2.x
    const vendorReq = createInProcessRequest({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/vnd.api+json' },
        body: '{}',
    });
    assert.equal(vendorReq.is('+json'), 'application/vnd.api+json');

    // 2. URL-encoded body parsing
    const urlencodedParser = express.urlencoded({ extended: true, limit: '1kb', parameterLimit: 100 });
    const formReq = createInProcessRequest({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: 'title=Mizuki&draft=false',
    });
    const formOutcome = await invokeMiddleware(urlencodedParser, formReq);
    assert.equal(formOutcome.err, null);
    assert.equal(formOutcome.nextCalled, true);
    assert.deepEqual(formReq.body, { title: 'Mizuki', draft: 'false' });

    // 3. Oversized JSON payload triggers body-parser / raw-body / http-errors 413 cleanly
    const largeReq = createInProcessRequest({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'x'.repeat(200) }),
    });
    const largeOutcome = await invokeMiddleware(jsonParser, largeReq);
    assert.equal(largeOutcome.err?.status, 413);
    assert.equal(largeOutcome.err?.type, 'entity.too.large');

    // 4. content-disposition 3.x (UTF-8 + ASCII filename)
    const utf8Res = createInProcessResponse();
    utf8Res.attachment('测试文章.md');
    const cd = utf8Res.getHeader('content-disposition');
    assert.match(cd, /^attachment;/);
    assert.match(cd, /filename\*=UTF-8''%E6%B5%8B%E8%AF%95%E6%96%87%E7%AB%A0\.md/);

    const asciiRes = createInProcessResponse();
    asciiRes.attachment('report.pdf');
    assert.equal(asciiRes.getHeader('content-disposition'), 'attachment; filename=report.pdf');

    // 5. cookie 1.x via lib/auth.js setAuthCookie / clearAuthCookie
    const setRes = createInProcessResponse();
    setAuthCookie(setRes, { secure: true }, ['sample', 'value'].join('-'));
    const setCookieHeader = setRes.getHeader('set-cookie');
    assert.ok(setCookieHeader.startsWith(`${AUTH_COOKIE_NAME}=sample-value;`));
    assert.match(setCookieHeader, /HttpOnly/);
    assert.match(setCookieHeader, /Secure/);
    assert.match(setCookieHeader, /SameSite=Lax/);
    assert.match(setCookieHeader, /Path=\/api/);
    assert.match(setCookieHeader, /Max-Age=604800/);

    const clearRes = createInProcessResponse();
    clearAuthCookie(clearRes, { secure: true });
    const clearCookieHeader = clearRes.getHeader('set-cookie');
    assert.ok(clearCookieHeader.startsWith(`${AUTH_COOKIE_NAME}=;`));
    assert.match(clearCookieHeader, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);

    // 6. statuses 3.x (sendStatus + redirect)
    const st404Res = createInProcessResponse();
    st404Res.sendStatus(404);
    assert.equal(st404Res.statusCode, 404);
    assert.equal(st404Res.getBodyText(), 'Not Found');

    const st413Res = createInProcessResponse();
    st413Res.sendStatus(413);
    assert.equal(st413Res.statusCode, 413);
    assert.equal(st413Res.getBodyText(), 'Content Too Large');

    const redirReq = createInProcessRequest({ method: 'GET', url: '/go', headers: { accept: 'text/plain' } });
    const redirRes = createInProcessResponse(redirReq);
    redirRes.redirect(302, '/login');
    assert.equal(redirRes.statusCode, 302);
    assert.equal(redirRes.getHeader('location'), '/login');

    // 7. path-to-regexp 9.x routing (wildcard, nested UTF-8, named param, SPA fallback, invalid encoding)
    const rootRouter = Router();
    const postsRouter = Router();
    postsRouter.get('/*slug', (req, res) => {
        res.matchedRoute = { slug: req.params.slug };
        res.end();
    });
    rootRouter.use('/api/posts', postsRouter);
    rootRouter.get('/api/users/:username', (req, res) => {
        res.matchedRoute = { username: req.params.username };
        res.end();
    });
    rootRouter.use('/api', (_req, res) => {
        res.matchedRoute = { apiMissing: true };
        res.end();
    });
    rootRouter.get('/{*splat}', (req, res) => {
        res.matchedRoute = { spa: true, splat: req.params.splat ?? [] };
        res.end();
    });

    const dispatchRoute = (url) => new Promise((resolve) => {
        const req = createInProcessRequest({ method: 'GET', url });
        const res = createInProcessResponse(req);
        let settled = false;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            resolve({ err: err ?? null, matched: res.matchedRoute ?? null });
        };
        res.once('finish', () => finish(null));
        rootRouter(req, res, (err) => finish(err));
    });

    const postMatch = await dispatchRoute(`/api/posts/2026/${encodeURIComponent('中文文章')}`);
    assert.equal(postMatch.err, null);
    assert.deepEqual(postMatch.matched, { slug: ['2026', '中文文章'] });

    const userMatch = await dispatchRoute('/api/users/alice_01');
    assert.equal(userMatch.err, null);
    assert.deepEqual(userMatch.matched, { username: 'alice_01' });

    const apiMissingMatch = await dispatchRoute('/api/unknown');
    assert.equal(apiMissingMatch.err, null);
    assert.deepEqual(apiMissingMatch.matched, { apiMissing: true });

    const spaRootMatch = await dispatchRoute('/');
    assert.equal(spaRootMatch.err, null);
    assert.deepEqual(spaRootMatch.matched, { spa: true, splat: [] });

    const spaNestedMatch = await dispatchRoute('/editor/posts/hello');
    assert.equal(spaNestedMatch.err, null);
    assert.deepEqual(spaNestedMatch.matched, { spa: true, splat: ['editor', 'posts', 'hello'] });

    const badEncodingMatch = await dispatchRoute('/api/users/%E0%A4%A');
    assert.equal(badEncodingMatch.err?.status, 400);
});

test('express.static serves files with ETag, 304 conditional cache, and 404 fallthrough via statuses 3.x', async (t) => {
    const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mizuki-static-'));
    t.after(() => {
        fs.rmSync(staticDir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(staticDir, 'hello.txt'), 'static-ok');

    const serveStatic = express.static(staticDir);

    const okReq = createInProcessRequest({ method: 'GET', url: '/hello.txt' });
    const okOutcome = await invokeMiddleware(serveStatic, okReq);
    assert.equal(okOutcome.err, null);
    assert.equal(okOutcome.nextCalled, false);
    assert.equal(okOutcome.res.statusCode, 200);
    assert.equal(okOutcome.res.getBodyText(), 'static-ok');
    const etag = okOutcome.res.getHeader('etag');
    assert.ok(etag);

    const cachedReq = createInProcessRequest({
        method: 'GET',
        url: '/hello.txt',
        headers: { 'if-none-match': etag },
    });
    const cachedOutcome = await invokeMiddleware(serveStatic, cachedReq);
    assert.equal(cachedOutcome.err, null);
    assert.equal(cachedOutcome.nextCalled, false);
    assert.equal(cachedOutcome.res.statusCode, 304);

    const missingReq = createInProcessRequest({ method: 'GET', url: '/missing.txt' });
    const missingOutcome = await invokeMiddleware(serveStatic, missingReq);
    assert.equal(missingOutcome.err, null);
    assert.equal(missingOutcome.nextCalled, true);
});
