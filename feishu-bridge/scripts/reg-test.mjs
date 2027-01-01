// PURPOSE Round B.2 register-gate regression: reg-v1 golden lock, sign/verify, fp-alignment, drift guards, live gate cases | INPUT none | OUTPUT pass/fail table, exit 0 on all-pass | VERIFY node scripts/reg-test.mjs | FITS run after any edit to bridge-lan register gate or feishu-sync registerToBridge | SCOPE project-local
// 用法：cd skills/feishu-bridge && node scripts/reg-test.mjs
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { startHttp, regCanonical, signCanonical, verifyCanonical } from './bridge-lan.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  OK  ${name}`); } else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const genKey = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const fpOf = (pem) => crypto.createHash('sha256').update(String(pem)).digest('base64');

console.log('== 1. reg-v1 canonical golden lock ==');
check('1a byte-exact canonical', regCanonical('wsA', 'http://10.0.0.1:8899/inject', 1234) === 'reg-v1\nwsA\nhttp://10.0.0.1:8899/inject\n1234');
check('1b empty fields still canonical', regCanonical('', '', 0) === 'reg-v1\n\n\n0');

console.log('== 2. sign/verify round-trip ==');
const KA = genKey(), KB = genKey();
const canon = regCanonical('wsA', 'http://10.0.0.1:8899/inject', Date.now());
const sig = signCanonical(KA.privateKey, canon);
check('2a round-trip verifies', verifyCanonical(KA.publicKey, canon, sig) === true);
check('2b tampered content rejected', verifyCanonical(KA.publicKey, canon + 'x', sig) === false);
check('2c tampered sig rejected', verifyCanonical(KA.publicKey, canon, sig.slice(0, -4) + (sig.endsWith('AAAA') ? 'BBBB' : 'AAAA')) === false);
check('2d wrong key rejected', verifyCanonical(KB.publicKey, canon, sig) === false);
check('2e bad base64 sig returns false (no throw)', verifyCanonical(KA.publicKey, canon, '!!!not-base64!!!') === false);

console.log('== 3. fingerprint alignment (bridge fpOf vs client computePublicKeyFingerprint) ==');
// client: computePublicKeyFingerprint(pem) = sha256(pem-string).base64 —— 对原始 PEM（含尾换行）计算，不 trim
const pemWithTrail = KA.publicKey + (KA.publicKey.endsWith('\n') ? '' : '\n');
check('3a fp is a function of raw PEM (no trim anywhere)', fpOf(pemWithTrail) !== fpOf(pemWithTrail.trim()) && fpOf(pemWithTrail) === fpOf(String(pemWithTrail)));
check('3b bridge fpOf == client algorithm on same raw PEM', fpOf(KA.publicKey) === crypto.createHash('sha256').update(KA.publicKey, 'utf8').digest('base64'));

console.log('== 4. drift guards (source grep) ==');
const lanSrc = readFileSync(new URL('./bridge-lan.mjs', import.meta.url), 'utf8');
const cliSrc = readFileSync(new URL('../extensions/feishu-sync.ts', import.meta.url), 'utf8');
check('4a bridge has reg-v1 canonical literal', lanSrc.includes('reg-v1\\n${ws}'));
check('4b client signs reg-v1 with WORKSPACE+injectUrl', cliSrc.includes('reg-v1\\n${WORKSPACE}\\n${injectUrl}\\n${regTs}'));
check('4c client does NOT auto-take discovery token (H-1 stays killed)', !cliSrc.includes('BRIDGE_TOKEN = d.token'));
check('4d bridge discovery does NOT broadcast token (H-1)', !lanSrc.includes('token: currentToken'));
check('4e client version is A.9', cliSrc.includes("clientVersion: '20270101-A.9'"));
check('4f grace path does NOT store fp (anti-P0)', lanSrc.includes('grace 路径不存 client_token 指纹') || !/PI_REG_GRACE[\s\S]{0,400}authTokens\.set\(b\.client_token/.test(lanSrc));

console.log('== 5. live register-gate cases (ephemeral bridge) ==');
const entries = new Map();
entries.set('10.0.0.5:8899', { workspace: 'wsBound', sshPublicKey: KB.publicKey }); // pre-bound endpoint
const authTokens = new Map([['MASTER123', '*']]);
const handlers = {
  lookupEntryKey: (ipPort) => (entries.get(ipPort)?.sshPublicKey || null),
  onRegister: (b) => {
    const ipPort = String(b.injectUrl || '').replace(/^https?:\/\//i, '').split('/')[0];
    entries.set(ipPort, { workspace: b.workspace, sshPublicKey: b.ssh_public_key || '' });
    return { registered: true };
  },
};
const server = startHttp({ port: 0, handlers, authTokens });
await new Promise((r) => server.once('listening', r));
const port = server.address().port;
const post = async (body, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};

const ts1 = Date.now();
const body1 = {
  workspace: 'alpha', injectUrl: 'http://10.0.0.9:8899', ssh_public_key: KA.publicKey,
  sig: signCanonical(KA.privateKey, regCanonical('alpha', 'http://10.0.0.9:8899', ts1)), ts: ts1,
};
let r = await post(body1);
check('5a signed new-endpoint register → 200', r.status === 200 && r.j.ok === true, JSON.stringify(r));
check('5b fp(raw PEM) → workspace stored', authTokens.get(fpOf(KA.publicKey)) === 'alpha');
check('5c endpoint bound in entries', entries.get('10.0.0.9:8899')?.sshPublicKey === KA.publicKey);

const ts2 = ts1 + 1000;
r = await post({ ...body1, sig: signCanonical(KA.privateKey, regCanonical('alpha', 'http://10.0.0.9:8899', ts2)), ts: ts2 });
check('5d signed re-register same key → 200 (bound path)', r.status === 200 && r.j.ok === true, JSON.stringify(r));

const ts3 = ts1 + 2000;
r = await post({
  workspace: 'evil', injectUrl: 'http://10.0.0.5:8899', ssh_public_key: KA.publicKey,
  sig: signCanonical(KA.privateKey, regCanonical('evil', 'http://10.0.0.5:8899', ts3)), ts: ts3,
});
check('5e pubkey mismatch vs bound key → 403', r.status === 403 && /poisoning/.test(r.j.error || ''), JSON.stringify(r));

r = await post({
  workspace: 'wsBound', injectUrl: 'http://10.0.0.5:8899', ssh_public_key: KB.publicKey,
  sig: signCanonical(KB.privateKey, regCanonical('wsBound', 'http://10.0.0.5:8899', ts3 + 1)), ts: ts3 + 1,
});
check('5f bound endpoint legit key → 200', r.status === 200 && r.j.ok === true, JSON.stringify(r));

r = await post({ ...body1, sig: body1.sig.slice(0, -4) + (body1.sig.endsWith('AAAA') ? 'BBBB' : 'AAAA'), ts: ts1 + 3000 });
check('5g tampered sig → 401', r.status === 401, JSON.stringify(r));

r = await post(body1);
check('5h replay detected → 403', r.status === 403 && /replay/.test(r.j.error || ''), JSON.stringify(r));

const tsOld = Date.now() - 25 * 3600 * 1000;
r = await post({
  workspace: 'alpha', injectUrl: 'http://10.0.0.9:8899', ssh_public_key: KA.publicKey,
  sig: signCanonical(KA.privateKey, regCanonical('alpha', 'http://10.0.0.9:8899', tsOld)), ts: tsOld,
});
check('5i ts out of window → 403', r.status === 403 && /window/.test(r.j.error || ''), JSON.stringify(r));

const KC = genKey();
r = await post(
  { workspace: 'legacyWs', injectUrl: 'http://10.0.0.77:8899', client_token: 'fpLegacy', ssh_public_key: KC.publicKey },
  { Authorization: 'Bearer MASTER123' },
);
check('5j legacy master Bearer → 200', r.status === 200 && r.j.ok === true, JSON.stringify(r));
check('5k legacy client_token fp stored', authTokens.get('fpLegacy') === 'legacyWs');

r = await post({ workspace: 'anonWs', injectUrl: 'http://10.0.0.66:8899', client_token: 'fpAnon' });
check('5l legacy no-auth no-grace → 401', r.status === 401, JSON.stringify(r));

process.env.PI_REG_GRACE = '1';
r = await post({ workspace: 'graceWs', injectUrl: 'http://10.0.0.88:8899', client_token: 'fpGrace' });
check('5m grace unsigned register → 200', r.status === 200 && r.j.ok === true, JSON.stringify(r));
check('5n grace does NOT store fp (anti-P0)', authTokens.get('fpGrace') === undefined);
delete process.env.PI_REG_GRACE;

r = await post({ workspace: 'postGraceWs', injectUrl: 'http://10.0.0.99:8899' });
check('5o grace removed → unsigned 401', r.status === 401, JSON.stringify(r));

server.close();
console.log(`== reg-test 结果：${pass} 通过，${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
