import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const compile = source => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText).toString('base64')}`;
const { api } = await import(compile(await readFile(new URL('../src/lib/auth/client.ts', import.meta.url), 'utf8')));
const server = new URL('../node_modules/next/server.js', import.meta.url).href;
const cookieCrypto = compile((await readFile(new URL('../src/lib/auth/cookie-crypto.ts', import.meta.url), 'utf8')).replace('import "server-only";', ''));
const { sealCookieToken, unsealCookieToken } = await import(cookieCrypto);
const activation = compile((await readFile(new URL('../src/lib/auth/pending-activation.ts', import.meta.url), 'utf8'))
  .replace('import "server-only";', '')
  .replace('"./cookie-crypto"', JSON.stringify(cookieCrypto)));
const { activationCookie, sealActivationToken } = await import(activation);
let source = await readFile(new URL('../src/app/api/[...path]/route.ts', import.meta.url), 'utf8');
source = source.replace('"@/lib/auth/pending-activation"', JSON.stringify(activation))
  .replace('"next/server"', JSON.stringify(server))
  .replace(/^import .*auth\/server.*;$/m, `import { sealCookieToken, unsealCookieToken } from ${JSON.stringify(cookieCrypto)};
const accessCookie = "droneops_access";
const sealAccessToken = token => sealCookieToken(token, "droneops:access");
const unsealAccessToken = value => unsealCookieToken(value, "droneops:access");
const backendUrl = () => "http://backend.test";
const sessionFromToken = async token => token === "fixture-access-token"
  ? { account: { role: "uav_operator" }, expiresAt: new Date(Date.now() + 3600000).toISOString() }
  : null;`);
const { POST } = await import(compile(source));
const { NextRequest } = await import(server);

function activationPost(path, body, cookie) {
  const headers = { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  return [
    new NextRequest(`http://localhost:3000/api/${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    { params: Promise.resolve({ path: path.split('/') }) },
  ];
}

test('activation uses the backend ticket across separate proxy instances and hides it from JSON', async () => {
  const ticket = 'fixture-header.fixture-payload.fixture-signature';
  const credentials = { email: 'operator@example.test', password: 'fixture-password' };
  const verify = 'pilot-registrations/first-time-login';
  const expires = new Date(Date.now() + 30 * 60000).toISOString();
  const expected = [
    ['auth/login', credentials, { code: 'first_login_required', requiresFirstLogin: true, activationToken: ticket, activationExpiresAt: expires }],
    [`${verify}/resend-otp`, { activationToken: ticket }, { message: 'sent', retryAfterSeconds: 60 }],
    [verify, { activationToken: ticket, otp: '123456' }, { accessToken: 'fixture-access-token' }],
  ];
  const mock = test.mock.method(globalThis, 'fetch', async (url, options) => {
    const [path, body, response] = expected.shift();
    assert.equal(url, `http://backend.test/api/${path}`);
    assert.deepEqual(JSON.parse(options.body), body);
    return Response.json(response);
  });
  try {
    const login = await POST(...activationPost('auth/login', credentials));
    assert.equal(login.status, 200);
    assert.equal((await login.json()).activationToken, undefined);
    const cookie = login.cookies.get(activationCookie);
    assert.notEqual(cookie.value, ticket);
    assert.ok(cookie.value.startsWith('v1.'));
    assert.equal(unsealCookieToken(cookie.value, 'droneops:activation'), ticket);
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.sameSite, 'strict');
    assert.ok(Math.abs(cookie.expires.getTime() - Date.parse(expires)) < 1000);
    const cookieHeader = `${activationCookie}=${cookie.value}`;

    const resendWorker = await import(compile(source + '\nexport const instance = "resend";'));
    const resend = await resendWorker.POST(...activationPost(`${verify}/resend-otp`, credentials, cookieHeader));
    assert.equal(resend.status, 200);
    const verifyWorker = await import(compile(source + '\nexport const instance = "verify";'));
    const result = await verifyWorker.POST(...activationPost(verify, { otp: '123456' }, cookieHeader));
    assert.equal(result.status, 200);
    assert.equal(result.cookies.get(activationCookie).maxAge, 0);
    const accessCookieValue = result.cookies.get('droneops_access').value;
    assert.notEqual(accessCookieValue, 'fixture-access-token');
    assert.ok(accessCookieValue.startsWith('v1.'));
    assert.equal(unsealCookieToken(accessCookieValue, 'droneops:access'), 'fixture-access-token');
    assert.deepEqual(expected, []);
  } finally { mock.mock.restore(); }
});

test('activation distinguishes expired ticket, expired OTP, and stale cookies from the previous version', async () => {
  const verify = 'pilot-registrations/first-time-login';
  let calls = 0;
  const mock = test.mock.method(globalThis, 'fetch', async () =>
    ++calls === 1
      ? Response.json({ message: 'OTP code has expired.' }, { status: 400 })
      : Response.json({ code: 'activation_session_expired' }, { status: 409 }));
  try {
    const oldCookie = await POST(...activationPost(verify, { otp: '123456' }, `${activationCookie}=${'a'.repeat(64)}`));
    assert.equal(oldCookie.status, 409);
    assert.equal(mock.mock.calls.length, 0);
    const cookie = `${activationCookie}=${sealActivationToken('fixture.header.signature')}`;
    const expiredOtp = await POST(...activationPost(verify, { otp: '123456' }, cookie));
    assert.equal(expiredOtp.status, 400);
    assert.equal(expiredOtp.cookies.get(activationCookie), undefined);
    const expiredTicket = await POST(...activationPost(verify, { otp: '123456' }, cookie));
    assert.equal(expiredTicket.status, 409);
    assert.equal(expiredTicket.cookies.get(activationCookie).maxAge, 0);
  } finally { mock.mock.restore(); }
});

function request(action, origin = 'http://localhost:3000') {
  return new NextRequest(`http://localhost:3000/api/users/change-email/${action}`, {method:'POST', headers: { host:'localhost:3000', origin, cookie:`droneops_access=${sealCookieToken('fixture', 'droneops:access')}`, 'content-type':'application/json'}, body: JSON.stringify({newEmail:'new@example.test', otp:'ABCDE'})});
}
test('email proxy preserves errors and clears cookie only after successful confirmation', async () => {
  for (const [action,status] of [['request',200],['request',429],['confirm',400],['confirm',200]]) {
    const mock = test.mock.method(globalThis,'fetch',async (url, options) => {
      assert.equal(url,`http://backend.test/api/users/change-email/${action}`);
      assert.equal(options.headers.get('authorization'),'Bearer fixture');
      return Response.json({message:'fixture result'}, {status});
    });
    try {
      const result = await POST(request(action),{params:Promise.resolve({path:['users','change-email',action]})});
      assert.equal(result.status,status);
      assert.equal(result.headers.get('cache-control'),'no-store');
      assert.equal(result.headers.get('set-cookie')?.includes('Max-Age=0') ?? false, action === 'confirm' && status === 200);
    } finally { mock.mock.restore(); }
  }
});
test('email proxy rejects foreign origins before contacting backend',async()=>{
  const mock=test.mock.method(globalThis,'fetch',async()=>{throw Error('must not forward');});
  try { assert.equal((await POST(request('confirm','https://other.test'),{params:Promise.resolve({path:['users','change-email','confirm']})})).status,403); assert.equal(mock.mock.calls.length,0); }
  finally {mock.mock.restore();}
});
test('client preserves duplicate, cooldown, expired code and delivery failures',async()=>{
  for(const [status,message] of [[409,'Email already registered'],[429,'Wait 60 seconds'],[400,'Verification code expired'],[503,'Email delivery failed']]) {
    const mock=test.mock.method(globalThis,'fetch',async(url, options)=>{
      assert.equal(url,'/api/users/change-email/request'); assert.equal(options.credentials,'same-origin'); assert.equal(options.cache,'no-store');
      assert.deepEqual(JSON.parse(options.body),{newEmail:'new@example.test',currentPassword:'fixture'});
      return Response.json({message},{status});
    });
    try {await assert.rejects(api('/users/change-email/request',{method:'POST',body:JSON.stringify({newEmail:'new@example.test',currentPassword:'fixture'})}),error=>error.status===status && error.message===message);}
    finally {mock.mock.restore();}
  }
});
const documentUrl=compile(await readFile(new URL('../src/lib/license-document.ts',import.meta.url),'utf8'));
const {validateLicenseChange}=await import(compile((await readFile(new URL('../src/lib/license-change.ts',import.meta.url),'utf8')).replace('"./license-document"',JSON.stringify(documentUrl))));
test('operator profile edits send the shared version and the SRS flight experience text', async () => {
  const formSource = await readFile(new URL('../src/app/portal/profile/operator-edit.tsx', import.meta.url), 'utf8');
  const profileSource = await readFile(new URL('../src/app/portal/profile/profile-client.tsx', import.meta.url), 'utf8');
  assert.match(formSource, /expectedVersion: pilot\.profileVersion/);
  assert.match(formSource, /name="flightExperienceDescription"/);
  assert.match(formSource, /Briefly describe your flight experience/);
  assert.match(formSource, /maxLength=\{500\}/);
  assert.match(profileSource, /Flight experience summary/);
});
test('license validation rejects empty number, nonfuture expiry, invalid issue date and oversized images',()=>{
 const now=new Date(2026,9,31,12); const image={name:'scan.png',type:'image/png',size:5*1024*1024};
 const validate=(number='LIC-02',issued='2026-01-01',expires='2027-01-01',files=[image])=>validateLicenseChange(number,issued,expires,files,now);
 assert.equal(validate(),null);
 assert.match(validate('   '),/number is required/);
 assert.match(validate('LIC-02','2026-01-01','2026-10-31'),/future/);
 assert.match(validate('LIC-02','invalid'),/valid issue date/);
 assert.match(validate('LIC-02','2026-11-01'),/not in the future/);
 assert.match(validate('LIC-02','2026-01-01','2027-01-01',[{...image,size:image.size+1}]),/5 MB/);
 assert.match(validate('LIC-02','2026-01-01','2027-01-01',[]),/Attach one/);
 assert.match(validate('LIC-02','2026-01-01','2027-01-01',[image,image]),/Attach one/);
 assert.match(validate('LIC-02','2026-01-01','2027-01-01',[{...image,type:'application/octet-stream'}]),/Attach one/);
});
test('license client sends the backend form fields in one multipart transaction and preserves conflicts',async()=>{
 const formSource=await readFile(new URL('../src/app/portal/profile/license-changes.tsx',import.meta.url),'utf8');
 assert.match(formSource,/body\.set\("PilotLicenseNo"/);
 assert.match(formSource,/body\.set\("LicenseIssuedDate"/);
 assert.match(formSource,/body\.set\("LicenseExpiredDate"/);
 assert.match(formSource,/body\.append\("Files"/);
 assert.doesNotMatch(formSource,/body\.set\("data"/);
 assert.match(formSource,/detail\?\.status === "Rejected"/);
 assert.match(formSource,/defaultValue=\{source\?\.pilotLicenseNo/);
 assert.match(formSource,/Submit revised license/);
 assert.match(formSource,/rejected request remains in your history/i);
 assert.match(formSource,/detailAnchorRef\.current\?\.scrollIntoView/);
 assert.match(formSource,/Loading private documents…/);
 for(const status of [200,409,503]) {
  const body=new FormData(); body.set('PilotLicenseNo','LIC-02'); body.set('LicenseIssuedDate','2026-01-01'); body.set('LicenseExpiredDate','2027-01-01'); body.append('Files',new Blob(['synthetic']), 'license.png');
  const mock=test.mock.method(globalThis,'fetch',async(url,options)=>{
   assert.equal(url,'/api/users/pilot-update-requests');assert.equal(options.body,body);assert.equal(options.headers.has('content-type'),false);
   return Response.json({message:status===409?'Pending request already exists':'Upload result'},{status});
  });
  try {const result=api('/users/pilot-update-requests',{method:'POST',body});if(status===200) await result;else await assert.rejects(result,error=>error.status===status);assert.equal(mock.mock.calls.length,1);}
  finally{mock.mock.restore();}
 }
});
