'use strict';
// Loads the business rules that the web app already contains (public/index.html and public/phase9.js)
// and runs them on the server, so the screens and the API cannot drift apart. Do not remove the marker comments.
const fs = require('fs'), path = require('path'), vm = require('vm'), crypto = require('crypto');
const read = (f) => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8').replace(/\r\n/g, '\n');
const cut = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); if (a < 0 || b < 0) throw new Error('marker not found: ' + from); return s.slice(a, b); };
const patch = (s, find, put, times) => { const n = s.split(find).length - 1; if (n !== times) throw new Error(`expected ${times} of "${find}", found ${n}`); return s.split(find).join(put); };

const scrypt = (p, salt) => new Promise((ok, no) => crypto.scrypt(p, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? no(e) : ok(k))));
const pwHash = async (p) => { const salt = crypto.randomBytes(16); return 'scrypt$' + salt.toString('hex') + '$' + (await scrypt(String(p), salt)).toString('hex'); };
const sha = async (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const pwCheck = async (p, stored) => { const [, salt, hash] = String(stored).split('$'); if (!hash) return false; return crypto.timingSafeEqual(await scrypt(String(p), Buffer.from(salt, 'hex')), Buffer.from(hash, 'hex')); };

function load({ publicKey, storageCap }) {
  const html = read('index.html'), p9 = read('phase9.js');
  let core = cut(html, 'const rnd=', '/* ============ UI');
  core = patch(core, cut(core, 'let D=null;', 'const commit='), '', 1);
  core = patch(core, cut(core, 'const commit=', 'const GENERIC='), '', 1);
  core = patch(core, 'u.pw!==await sha(b.password)', '!await pwCheck(b.password,u.pw)', 1);
  core = patch(core, 'pw:await sha(b.password)', 'pw:await pwHash(b.password)', 3);
  core = patch(core, '>3e6)', '>STORAGE_CAP)', 2);
  core = patch(core, 'Demo storage is full. Reset the demo data, or use a live deployment.', 'File storage is full.', 2);
  const extra = cut(p9, '/* ---------- demo backend additions', '/* ---------- PDF invoices');
  const ctx = vm.createContext({ crypto: globalThis.crypto, TextEncoder, URLSearchParams, pwHash, pwCheck, sha, STORAGE_CAP: storageCap, PAYSTACK_PUBLIC_KEY: publicKey });
  vm.runInContext(`let STATE=null, DIRTY=false;
const getDB=async()=>STATE, commit=()=>{DIRTY=true};
const fmt=k=>k===0?"Free":"₦"+(k/100).toLocaleString();
const naira=k=>"₦"+(k/100).toLocaleString(), when=t=>new Date(t).toLocaleString("en-GB",{timeZone:"Africa/Lagos"});
${core}
${extra}
globalThis.run=async(state,method,path,body,token)=>{STATE=state;DIRTY=false;
  try{return{result:await demo(method,path,body,token),dirty:DIRTY}}catch(e){e.dirty=DIRTY;throw e}};`, ctx);
  return ctx.run;
}

const initialState = () => ({
  users: [], schools: [], members: [], subs: [], tokens: [], sessions: {}, sessionExp: {}, outbox: [], seq: 0,
  plans: [['starter', 'Starter', 0, 0, 14, 200, 15, 1024], ['basic', 'Basic', 500000, 5000000, 0, 600, 40, 5120], ['professional', 'Professional', 1200000, 12000000, 0, 2000, 120, 20480], ['enterprise', 'Enterprise', 3000000, 30000000, 0, null, null, 102400]]
    .map(([code, name, m, a, t, s, f, st]) => ({ code, name, monthly_price_kobo: m, annual_price_kobo: a, trial_days: t, student_limit: s, staff_limit: f, storage_mb: st })),
});

module.exports = { load, initialState, pwHash };
