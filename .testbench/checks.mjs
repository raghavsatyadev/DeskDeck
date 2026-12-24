// Host checks for .testbench/{static,auth,pairing}.yaml. Read-only: never logs in or triggers PC actions.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const root = new URL('../', import.meta.url);
const file = (p) => new URL(p, root);
const HTTP_BASE = process.env.DESKDECK_CHECK_URL || 'http://127.0.0.1:8420';
let BASE = HTTP_BASE;
const failures = [];
const check = (ok, label) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (!ok) failures.push(label);
};

function request(path, { method = 'GET', headers = {}, body, verify = false } = {}) {
  const url = new URL(path, BASE);
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method, headers, rejectUnauthorized: verify, timeout: 10000 }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout: ${path}`)));
    req.on('error', reject);
    req.end(body);
  });
}

const suites = {
  syntax() {
    const files = ['server.js'];
    for (const dir of ['lib', 'scripts', 'public']) {
      for (const name of fs.readdirSync(file(`${dir}/`))) {
        if (name.endsWith('.js')) files.push(`${dir}/${name}`);
      }
    }
    for (const f of files) {
      const res = spawnSync(process.execPath, ['--check', f], { cwd: root, encoding: 'utf8' });
      check(res.status === 0, `node --check ${f}${res.status === 0 ? '' : `\n${res.stderr}`}`);
    }
  },
  json() {
    const read = (p) => JSON.parse(fs.readFileSync(file(p), 'utf8').replace(/^﻿/, ''));
    for (const p of ['package.json', 'config.schema.json', 'config.example.json', 'auth.example.json']) {
      read(p);
      check(true, `valid JSON ${p}`);
    }
    const manifest = read('public/manifest.json');
    check(manifest.start_url === '/' && manifest.display === 'standalone', 'manifest is an installable standalone PWA');
    for (const icon of manifest.icons) check(fs.existsSync(file(`public${icon.src}`)), `manifest icon ${icon.src}`);
    const html = fs.readFileSync(file('public/index.html'), 'utf8');
    for (const [, ref] of html.matchAll(/(?:href|src)="\/([\w.-]+\.(?:css|js|svg|png|json))"/g)) {
      check(fs.existsSync(file(`public/${ref}`)), `index.html asset /${ref}`);
    }
  },
  async auth() {
    const status = await request('/api/auth/status');
    const data = JSON.parse(status.text);
    check(status.status === 200 && data.authenticated === false, '/api/auth/status is public and unauthenticated');
    check(data.username === null && data.permissions === null, 'status leaks no username or permissions');
    check(data.webauthn.credentialIds.length === 0, 'status leaks no passkey ids');
    for (const p of ['/api/apps', '/api/system/status', '/api/diagnostics/state', '/api/diagnostics/logs']) {
      check((await request(p)).status === 401, `GET ${p} requires a session (401)`);
    }
    const json = { 'Content-Type': 'application/json' };
    const power = await request('/api/system/power', { method: 'POST', headers: json, body: '{}' });
    check(power.status === 401, 'POST /api/system/power requires a session (401)');
    const cross = await request('/api/logout', {
      method: 'POST',
      headers: { ...json, Origin: 'https://cross-origin.invalid' },
      body: '{}',
    });
    check(cross.status === 403, 'cross-origin POST is rejected (403)');
  },
  async pairing() {
    const { wifi } = JSON.parse((await request('/api/auth/status')).text);
    const ca = await request('/deskdeck-ca.crt');
    if (publicMode) {
      check(/^https:\/\/deskdeck\.[\w.-]+$/.test(wifi.httpsUrl || ''), 'status advertises the public HTTPS URL');
      check(wifi.caCertUrl === null && ca.status === 404, 'no CA certificate is offered');
      const secure = await request(`${wifi.httpsUrl}/api/auth/status`, { verify: true });
      check(JSON.parse(secure.text).wifi.isHttps === true, 'public URL answers with a trusted certificate');
    } else {
      check(wifi.isHttps === true && wifi.port === 8443, 'status reports the HTTPS listener');
      check(/^https:\/\/deskdeck\.[\d-]+\.nip\.io:\d+$/.test(wifi.httpsUrl || ''), 'status advertises the nip.io HTTPS URL');
      check(wifi.caCertUrl === '/deskdeck-ca.crt', 'status advertises the CA certificate');
      check(ca.status === 200 && ca.headers['content-type'] === 'application/x-x509-ca-cert', 'CA certificate downloads');
    }
    const plain = JSON.parse((await request(`${HTTP_BASE}/api/auth/status`)).text);
    check(plain.wifi.isHttps === false, 'HTTP listener answers on this PC');
    const page = await request('/');
    check(page.status === 200 && page.headers['x-frame-options'] === 'DENY', '/ is served with frame protection');
    for (const p of ['/setup', '/login', '/auth.json', '/..%2fauth.json']) {
      const res = await request(p);
      check(res.status === 403 || res.status === 404, `GET ${p} is not served (${res.status})`);
    }
  },
};

const suite = suites[process.argv[2]];
if (!suite) throw new Error(`Usage: node .testbench/checks.mjs <${Object.keys(suites).join('|')}>`);
// The local-CA setup is tested over its own HTTPS port; behind Caddy the loopback listener is used.
let publicMode = false;
if (['auth', 'pairing'].includes(process.argv[2])) {
  publicMode = JSON.parse((await request('/api/auth/status')).text).wifi.publicHttps === true;
  if (!publicMode) BASE = 'https://127.0.0.1:8443';
}
await suite();
if (failures.length) {
  console.error(`${failures.length} check(s) failed: ${failures.join('; ')}`);
  process.exit(1);
}
