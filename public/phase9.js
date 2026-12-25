"use strict";
/* ============ Phase 9: platform owner extras ============
   Plans, discount codes, audit log, time-limited school access, prorated plan changes, PDF invoices.
   Demo mode: fully working. Live mode: on only when the API implements API_PHASE9.md (EDUPRO_PHASE9=on).
   PDF invoices are built in the browser and are always on. */
const P9=()=>!LIVE()||window.EDUPRO_PHASE9===true;
const kobo=v=>Math.round(Number(v)*100), naira=k=>"₦"+(k/100).toLocaleString(), when=t=>new Date(t).toLocaleString();

/* ---------- demo backend additions ---------- */
const baseDemo=demo;
const lenOf=(end,period)=>{const x=new Date(end);period==="annual"?x.setFullYear(x.getFullYear()-1):x.setMonth(x.getMonth()-1);return end-x};
const priceOf=(pl,period)=>period==="annual"?pl.annual_price_kobo:pl.monthly_price_kobo;
function p9init(d){d.discounts=d.discounts||[];d.audit=d.audit||[];d.grants=d.grants||[];d.payments=d.payments||[];d.files=d.files||{};d.invites=d.invites||[]}
function p9log(d,actor,action,school,detail){d.audit.unshift({at:Date.now(),actor:actor||"system",action,school:school||null,detail:detail||""});d.audit.length=Math.min(d.audit.length,2000)}
function p9due(d){const n=Date.now();d.subs.forEach(k=>{if(k.next&&k.end&&k.end<n){k.plan=k.next.plan;k.period=k.next.period;delete k.next;p9log(d,"system","subscription.scheduled_change_applied",k.school,k.plan+" / "+k.period)}});
  d.grants.forEach(g=>{if(!g.ended&&g.expires<=n){g.ended=g.expires;g.endedBy="expired";p9log(d,"system","support.access_expired",g.school,"")}})}
/* unused value of the current paid period */
function creditOf(d,sub){const n=Date.now();if(sub.status!=="active"||!sub.end||sub.end<=n)return 0;
  const pl=d.plans.find(p=>p.code===sub.plan),value=sub.value??priceOf(pl,sub.period),start=sub.start??sub.end-lenOf(sub.end,sub.period);
  return Math.round(value*Math.min(1,(sub.end-n)/Math.max(1,sub.end-start)))}
function discountFor(d,code,school,planCode,amount){if(!code)return{off:0,code:null};const E=m=>{throw{status:409,message:m}};
  const c=d.discounts.find(k=>k.code===String(code).trim().toUpperCase());
  if(!c||!c.active)E("That discount code is not valid");
  if(c.expires&&c.expires<new Date().toISOString().slice(0,10))E("That discount code has expired");
  if(c.max_uses&&c.uses>=c.max_uses)E("That discount code has been fully used");
  if(c.plans.length&&!c.plans.includes(planCode))E("That discount code does not apply to this plan");
  if(d.payments.some(p=>p.school===school&&p.status==="success"&&p.discount_code===c.code))E("Your school has already used that code");
  return{off:Math.min(amount,c.type==="percent"?Math.round(amount*c.value/100):c.value),code:c.code}}
function quote(d,s,b){const E=m=>{throw{status:409,message:m}},sub=d.subs.filter(k=>k.school===s.id).pop();if(!sub)E("This school has no subscription yet");
  let plan=b.planCode,period=b.period,purpose,list,credit=0,end=null,prorated=false;
  if(s.status==="pending_payment"){plan=sub.plan;period=sub.period;purpose="activation"}
  else if(!["active","expired"].includes(s.status))E("This school cannot be billed in its current state");
  const np=d.plans.find(p=>p.code===plan),op=d.plans.find(p=>p.code===sub.plan);
  if(!np||!["monthly","annual"].includes(period)||(np.active===false&&np.code!==sub.plan))E("That plan is not available");
  list=priceOf(np,period);if(list<=0)E("That plan is not payable online");
  if(!purpose){const same=plan===sub.plan&&period===sub.period, live=sub.status==="active"&&sub.end>Date.now();
    const up=np.monthly_price_kobo>op.monthly_price_kobo||(plan===sub.plan&&period==="annual"&&sub.period==="monthly");
    purpose=same||plan===sub.plan&&!live?"renewal":up?"upgrade":"downgrade";
    const used=W(d,s).students.length;if(np.student_limit!=null&&used>np.student_limit)E("You have "+used+" students; "+np.name+" allows "+np.student_limit);
    if(live&&purpose==="upgrade"){credit=creditOf(d,sub);
      if(period===sub.period){prorated=true;list=Math.max(0,Math.round((priceOf(np,period)-priceOf(op,period))*(sub.end-Date.now())/lenOf(sub.end,period)));credit=0;end=sub.end}
      else credit=Math.min(credit,list)}
    if(live&&purpose==="downgrade")return{purpose,plan,period,list_kobo:0,credit_kobo:0,discount_kobo:0,amount_kobo:0,scheduled:true,effective:new Date(sub.end).toISOString(),discount_code:null}}
  const due=list-credit,x=discountFor(d,b.discountCode,s.id,plan,due);let amount=due-x.off;if(amount<10000)amount=0;
  return{purpose,plan,period,list_kobo:list,credit_kobo:credit,discount_kobo:due-amount,amount_kobo:amount,scheduled:false,prorated,effective:end?new Date(end).toISOString():null,discount_code:x.code}}
function p9settle(d,pay){const s=d.schools.find(s=>s.id===pay.school),sub=d.subs.filter(k=>k.school===s.id).pop(),n=Date.now();
  const credit=creditOf(d,sub);pay.status="success";pay.paid=n;pay.invoice="INV-"+String(d.payments.filter(k=>k.invoice).length+1).padStart(6,"0");pay.school_name=s.name;
  if(pay.discount_code){const c=d.discounts.find(k=>k.code===pay.discount_code);if(c)c.uses++}
  if(pay.purpose==="activation"){Object.assign(sub,{status:"active",period:pay.period,start:n,end:addP(n,pay.period),value:pay.amount});s.status="pending_approval"}
  else if(pay.prorated){sub.value=credit+pay.amount;sub.start=n;sub.plan=pay.plan}
  else{const from=pay.purpose==="renewal"?Math.max(sub.end||0,n):n;Object.assign(sub,{value:(pay.purpose==="renewal"?credit:0)+pay.amount+(pay.purpose==="upgrade"?pay.credit:0),start:n,plan:pay.plan,period:pay.period,status:"active",end:addP(from,pay.period),grace:null});if(s.status==="expired")s.status="active"}
  delete sub.next;
  const to=d.users.find(u=>u.id===pay.by).email;d.outbox.unshift({to,subject:"Payment received",text:"Invoice "+pay.invoice+" for "+naira(pay.amount)+" is paid. Valid until "+new Date(sub.end).toDateString()+".",at:n});
  p9log(d,to,"billing.payment_succeeded",s.id,pay.invoice+" "+pay.purpose+" "+pay.plan+" "+naira(pay.amount))}

demo=async function(m,full,b,t){
  const d=await getDB();p9init(d);p9due(d);maintain(d);
  const [p,qs]=full.split("?"),q=new URLSearchParams(qs||""),E=(s,x)=>{throw{status:s,message:x}},done=r=>{commit();return r};
  const me=()=>d.users.find(u=>u.id===d.sessions[t])||E(401,"Please sign in"), root=()=>{const u=me();if(u.role!=="super_admin")E(403,"Forbidden");return u};
  const school=id=>d.schools.find(s=>s.id===id)||E(404,"School not found");
  const mem=(id,roles=["school_owner","school_admin"])=>{const u=me(),s=school(id);if(!d.members.some(k=>k.school===id&&k.user===u.id&&roles.includes(k.role)))E(403,"Forbidden");return[u,s]};
  const owner=s=>d.users.find(u=>u.id===d.members.find(k=>k.school===s.id&&k.role==="school_owner")?.user);
  const tell=(s,subject,text)=>{const o=owner(s);if(o)d.outbox.unshift({to:o.email,subject,text,at:Date.now()})};
  let x,u,s;
  /* password reset: the link is single use, lasts 30 minutes, and only its hash is stored */
  if(m==="POST"&&p==="/auth/forgot"){const email=String(b?.email||"").trim().toLowerCase(),who=d.users.find(k=>k.email===email);
    if(who&&!(who.reset&&Date.now()-who.reset.at<12e4)){const token=rnd()+rnd();who.reset={hash:await sha(token),at:Date.now(),exp:Date.now()+18e5};
      d.outbox.unshift({to:who.email,subject:"Reset your EduPro password",text:"Use this link to choose a new password. It works once and expires in 30 minutes. If you did not ask for it, ignore this email.",token,kind:"reset",at:Date.now()});
      p9log(d,who.email,"auth.password_reset_requested",null,"")}
    return done({message:"If an account uses that email, we have sent a link to reset the password."})}
  if(m==="POST"&&p==="/auth/reset"){const h=await sha(String(b?.token||"")),who=d.users.find(k=>k.reset&&k.reset.hash===h&&k.reset.exp>Date.now());
    if(!who)E(400,"This link is invalid or has expired. Ask for a new one.");
    const min=who.role==="super_admin"?12:10,pw=b.password;if(typeof pw!=="string"||pw.length<min||pw.length>128)E(400,"Use a password of "+min+" to 128 characters.");
    who.pw=typeof pwHash==="function"?await pwHash(pw):await sha(pw);delete who.reset;
    for(const k of Object.keys(d.sessions))if(d.sessions[k]===who.id)delete d.sessions[k];
    d.outbox.unshift({to:who.email,subject:"Your EduPro password was changed",text:"Your password has just been changed and other sessions were signed out. If this was not you, reset it again and contact support.",at:Date.now()});
    p9log(d,who.email,"auth.password_reset",null,"");return done({ok:true})}
  if(m==="GET"&&p==="/plans")return done(d.plans.filter(k=>k.active!==false));
  if(x=p.match(/^\/onboarding\/.+\/plan$/)){if(d.plans.find(k=>k.code===b.planCode)?.active===false)E(409,"That plan is no longer offered")}
  if(p==="/platform/plans"&&m==="GET"){root();return done(d.plans.map(k=>({...k,active:k.active!==false,subscribers:d.schools.filter(s=>d.subs.filter(z=>z.school===s.id).pop()?.plan===k.code).length})))}
  if(p==="/platform/plans"&&m==="POST"){u=root();const num=(v,n,nul)=>{if(v===null&&nul)return null;if(!Number.isInteger(v)||v<0)E(400,n+" must be a whole number of zero or more");return v};
    const code=String(b.code||"").trim().toLowerCase();if(!/^[a-z0-9_-]{2,30}$/.test(code))E(400,"Code: 2 to 30 letters, numbers, - or _");if(!String(b.name||"").trim())E(400,"Name is required");
    const v={code,name:String(b.name).trim().slice(0,60),monthly_price_kobo:num(b.monthly_price_kobo,"Monthly price"),annual_price_kobo:num(b.annual_price_kobo,"Annual price"),trial_days:num(b.trial_days,"Trial days"),
      student_limit:num(b.student_limit,"Student limit",true),staff_limit:num(b.staff_limit,"Staff limit",true),storage_mb:num(b.storage_mb,"Storage"),active:!!b.active};
    const old=d.plans.find(k=>k.code===code);if(b.isNew&&old)E(409,"A plan with that code already exists");
    const diff=old?Object.keys(v).filter(k=>k!=="code"&&(old[k]??(k==="active"?true:null))!==v[k]).map(k=>k+": "+(old[k]??(k==="active"?true:"unlimited"))+" → "+(v[k]??"unlimited")).join(", "):"created";
    old?Object.assign(old,v):d.plans.push(v);p9log(d,u.email,old?"plan.updated":"plan.created",null,code+" · "+diff);return done({code})}
  if(p==="/platform/discounts"&&m==="GET"){root();return done(d.discounts)}
  if(p==="/platform/discounts"&&m==="POST"){u=root();const code=String(b.code||"").trim().toUpperCase();
    if(!/^[A-Z0-9_-]{3,30}$/.test(code))E(400,"Code: 3 to 30 letters, numbers, - or _");if(d.discounts.some(k=>k.code===code))E(409,"That code already exists");
    if(!["percent","fixed"].includes(b.type)||!Number.isInteger(b.value)||b.value<=0||(b.type==="percent"&&b.value>100))E(400,"Enter a valid discount value");
    if(b.max_uses!==null&&(!Number.isInteger(b.max_uses)||b.max_uses<1))E(400,"Maximum uses must be 1 or more");
    d.discounts.unshift({code,type:b.type,value:b.value,max_uses:b.max_uses,uses:0,expires:b.expires||null,plans:b.plans||[],active:true});p9log(d,u.email,"discount.created",null,code+" · "+(b.type==="percent"?b.value+"%":naira(b.value)));return done({code})}
  if(m==="POST"&&(x=p.match(/^\/platform\/discounts\/([^/]+)\/toggle$/))){u=root();const c=d.discounts.find(k=>k.code===x[1])||E(404,"Not found");c.active=!c.active;p9log(d,u.email,c.active?"discount.enabled":"discount.disabled",null,c.code);return done({active:c.active})}
  if(p==="/platform/audit"){root();const f=(q.get("q")||"").toLowerCase(),sid=q.get("school"),from=q.get("from"),to=q.get("to"),page=Math.max(1,+q.get("page")||1),size=q.get("all")?2000:25;
    const rows=d.audit.map(a=>({...a,school_name:d.schools.find(s=>s.id===a.school)?.name||null})).filter(a=>(!sid||a.school===sid)&&(!from||a.at>=+new Date(from+"T00:00:00"))&&(!to||a.at<=+new Date(to+"T23:59:59"))&&(!f||[a.actor,a.action,a.detail,a.school_name].join(" ").toLowerCase().includes(f)));
    return done({total:rows.length,page,size,rows:rows.slice((page-1)*size,page*size)})}
  const view9=g=>({...g,school_name:school(g.school).name,active:!g.ended});
  if(p==="/platform/support"&&m==="GET"){root();return done(d.grants.map(view9))}
  if(p==="/platform/support"&&m==="POST"){u=root();s=school(b.schoolId);const reason=String(b.reason||"").trim();
    if(reason.length<10)E(400,"Give a reason of at least 10 characters");if(![15,60,240].includes(b.minutes))E(400,"Choose 15 minutes, 1 hour or 4 hours");
    if(d.grants.some(g=>g.school===s.id&&!g.ended&&g.by===u.id))E(409,"You already have open access to this school");
    const g={id:"g-"+rnd(),school:s.id,by:u.id,byEmail:u.email,reason,start:Date.now(),expires:Date.now()+b.minutes*6e4,ended:null};d.grants.unshift(g);
    tell(s,"EduPro support has opened your school records",u.email+" has read-only access to "+s.name+" until "+when(g.expires)+".\nReason: "+reason+"\nYou can end it at any time from My profile.");
    p9log(d,u.email,"support.access_started",s.id,b.minutes+" min · "+reason);return done({id:g.id})}
  if(x=p.match(/^\/platform\/support\/([^/]+)\/(data|end)$/)){u=root();const g=d.grants.find(k=>k.id===x[1]&&k.by===u.id)||E(404,"Not found");s=school(g.school);
    if(x[2]==="end"){if(!g.ended){g.ended=Date.now();g.endedBy=u.email;p9log(d,u.email,"support.access_ended",s.id,"")}return done({ok:true})}
    if(g.ended)E(403,"This access has ended");const w=W(d,s);p9log(d,u.email,"support.records_viewed",s.id,"");
    return done({grant:view9(g),school:{name:s.name,code:s.school_code,status:s.status,city:s.city,state:s.state},
      students:w.students.map(k=>({code:k.student_code,name:k.full_name,class:w.classes.find(c=>c.id===k.class_id)?.name||null,status:k.status})),staff:w.staff.map(k=>({code:k.staff_code,name:k.full_name,position:k.position})),
      counts:{classes:w.classes.length,applications:w.apps.length,parents:w.parents.length},fees:{billed:w.fee.lines.reduce((a,l)=>a+l.amount-l.disc,0),collected:w.fee.pays.filter(k=>k.status==="success").reduce((a,k)=>a+k.amount,0)}})}
  if(m==="GET"&&(x=p.match(/^\/billing\/([^/]+)\/support$/))){[,s]=mem(x[1]);return done(d.grants.filter(g=>g.school===s.id).slice(0,5).map(view9))}
  if(m==="POST"&&(x=p.match(/^\/billing\/([^/]+)\/support\/([^/]+)\/end$/))){[u,s]=mem(x[1],["school_owner"]);const g=d.grants.find(k=>k.id===x[2]&&k.school===s.id)||E(404,"Not found");if(!g.ended){g.ended=Date.now();g.endedBy=u.email;p9log(d,u.email,"support.access_revoked",s.id,"")}return done({ok:true})}
  if(m==="POST"&&(x=p.match(/^\/billing\/([^/]+)\/quote$/))){[,s]=mem(x[1]);return done(quote(d,s,b))}
  if(m==="POST"&&(x=p.match(/^\/billing\/([^/]+)\/checkout$/))){[u,s]=mem(x[1]);const v=quote(d,s,b),sub=d.subs.filter(k=>k.school===s.id).pop();
    if(v.scheduled){sub.next={plan:v.plan,period:v.period};p9log(d,u.email,"subscription.change_scheduled",s.id,v.plan+" / "+v.period+" from "+new Date(sub.end).toDateString());return done({scheduled:true,effective:v.effective})}
    d.payments.forEach(k=>{if(k.school===s.id&&k.status==="pending")k.status="abandoned"});
    const pay={reference:"EDP-"+rnd().slice(0,20).toUpperCase(),school:s.id,plan:v.plan,period:v.period,purpose:v.purpose,amount:v.amount_kobo,list:v.list_kobo,credit:v.credit_kobo,discount:v.discount_kobo,discount_code:v.discount_code,prorated:v.prorated,status:"pending",at:Date.now(),by:u.id};
    d.payments.push(pay);if(pay.amount===0){p9settle(d,pay);return done({applied:true,invoice_no:pay.invoice})}
    return done({reference:pay.reference,amountKobo:pay.amount,email:u.email,purpose:pay.purpose,publicKey:PAYSTACK_PUBLIC_KEY})}
  if(m==="POST"&&(x=p.match(/^\/billing\/([^/]+)\/cancel-change$/))){[u,s]=mem(x[1]);const sub=d.subs.filter(k=>k.school===s.id).pop();if(sub?.next){delete sub.next;p9log(d,u.email,"subscription.change_cancelled",s.id,"")}return done({ok:true})}
  if(m==="POST"&&p==="/billing/verify"){const pay=d.payments.find(k=>k.reference===b.reference)||E(404,"Unknown payment");mem(pay.school);
    if(pay.status!=="success"){if(b.simulate==="failed"){if(pay.status==="pending")pay.status="failed"}else if(pay.status==="pending")p9settle(d,pay)}return done({status:pay.status})}
  if(m==="GET"&&(x=p.match(/^\/billing\/([^/]+)$/))){const r=await baseDemo(m,full,b,t),sub=d.subs.filter(k=>k.school===x[1]).pop();
    r.subscription&&(r.subscription.next=sub.next||null);
    r.payments.forEach(v=>{const k=d.payments.find(z=>z.reference===v.reference);Object.assign(v,{list_kobo:k.list??k.amount,credit_kobo:k.credit||0,discount_kobo:k.discount||0,discount_code:k.discount_code||null,prorated:!!k.prorated,school_name:k.school_name||null})});return done(r)}
  /* everything else runs unchanged; successful and failed actions are recorded */
  const actor=d.users.find(k=>k.id===d.sessions[t])?.email;
  let r;try{r=await baseDemo(m,full,b,t)}catch(e){if(p==="/auth/login"){p9log(d,String(b.email).toLowerCase(),"auth.login_failed",null,"");commit()}throw e}
  if(m!=="GET"&&!/^\/(auth\/me|auth\/schools|platform\/(stats|schools|revenue)|public\/stats)$/.test(p)){
    let y;if(p==="/auth/login")p9log(d,String(b.email).toLowerCase(),"auth.login",null,"");
    else if(y=p.match(/^\/platform\/schools\/([^/]+)\/review$/))p9log(d,actor,"school."+b.action,y[1],b.reason||"");
    else if(y=p.match(/^\/school\/([^/]+)\/(.+)$/))p9log(d,actor,"school.change",d.schools.find(k=>k.slug===y[1])?.id,m+" "+y[2]);
    else if(!/^\/(platform|billing)/.test(p))p9log(d,actor||b?.adminEmail||"public",p.startsWith("/register")?"registration":"request",null,m+" "+p.replace(/[0-9A-F]{8,}|[a-z]+-[0-9a-f]{32}/gi,":id"));
    commit()}
  return r};

/* ---------- PDF invoices (drawn on a canvas, so ₦ and names such as "Ọlá" print correctly) ---------- */
function makePdf(jpeg,w,h){const parts=[],off=[];let len=0;const add=v=>{const u=typeof v==="string"?new TextEncoder().encode(v):v;parts.push(u);len+=u.length};
  const obj=(n,body)=>{off[n]=len;add(n+" 0 obj\n");body();add("\nendobj\n")},content="q 595 0 0 842 0 0 cm /I Do Q";
  add("%PDF-1.4\n");obj(1,()=>add("<</Type/Catalog/Pages 2 0 R>>"));obj(2,()=>add("<</Type/Pages/Kids[3 0 R]/Count 1>>"));
  obj(3,()=>add("<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</XObject<</I 4 0 R>>>>/Contents 5 0 R>>"));
  obj(4,()=>{add(`<</Type/XObject/Subtype/Image/Width ${w}/Height ${h}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpeg.length}>>\nstream\n`);add(jpeg);add("\nendstream")});
  obj(5,()=>add(`<</Length ${content.length}>>\nstream\n${content}\nendstream`));
  const xref=len;add("xref\n0 6\n0000000000 65535 f \n"+[1,2,3,4,5].map(n=>String(off[n]).padStart(10,"0")+" 00000 n \n").join("")+`trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`);
  return new Blob(parts,{type:"application/pdf"})}
function invoiceLines(p){const L=[[`${String(p.plan).replace(/^./,c=>c.toUpperCase())} plan, ${p.period} (${p.purpose}${p.prorated?", price difference for the time left":""})`,p.list_kobo??p.amount_kobo]];
  if(p.credit_kobo)L.push(["Credit for unused time",-p.credit_kobo]);if(p.discount_kobo)L.push(["Discount"+(p.discount_code?" ("+p.discount_code+")":""),-p.discount_kobo]);return L}
function invoicePdf(p,s){const S=2,c=document.createElement("canvas");c.width=595*S;c.height=842*S;const g=c.getContext("2d");g.scale(S,S);g.fillStyle="#fff";g.fillRect(0,0,595,842);
  const t=(v,x,y,o={})=>{g.font=`${o.b?700:400} ${o.s||11}px system-ui,Arial,sans-serif`;g.fillStyle=o.c||"#111827";g.textAlign=o.r?"right":"left";g.fillText(v,x,y)};
  const wrap=(v,x,y,max,o={})=>{g.font=`${o.b?700:400} ${o.s||11}px system-ui,Arial,sans-serif`;let line="";for(const w of String(v).split(" ")){if(line&&g.measureText(line+" "+w).width>max){t(line,x,y,o);y+=15;line=w}else line=line?line+" "+w:w}t(line,x,y,o);return y+15};
  const rule=y=>{g.strokeStyle="#d1d5db";g.beginPath();g.moveTo(48,y);g.lineTo(547,y);g.stroke()},money=k=>(k<0?"-":"")+naira(Math.abs(k));
  t("EduPro",48,70,{b:1,s:24,c:"#0b2a5b"});t("INVOICE",547,70,{r:1,b:1,s:20,c:"#0b2a5b"});t(p.invoice_no,547,90,{r:1});t("Date: "+new Date(p.paid_at).toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric"}),547,105,{r:1});
  t("Billed to",48,140,{c:"#6b7280"});let y=wrap(p.school_name||s.name,48,157,499,{b:1,s:13})+25;
  t("Description",48,y,{b:1});t("Amount",547,y,{r:1,b:1});rule(y+8);y+=28;
  for(const[d,a] of invoiceLines(p)){t(money(a),547,y,{r:1});y=wrap(d,48,y,370)+7}
  rule(y);y+=24;t("Total paid",48,y,{b:1,s:14});t(money(p.amount_kobo),547,y,{r:1,b:1,s:14});
  y+=40;t("Status: PAID",48,y,{b:1,c:"#13795b"});t("Payment reference: "+p.reference,48,y+17);t((p.amount_kobo?"Paid through Paystack":"Nothing to pay")+" · Currency: NGN",48,y+34);
  const bin=atob(c.toDataURL("image/jpeg",.92).split(",")[1]);return makePdf(Uint8Array.from(bin,x=>x.charCodeAt(0)),c.width,c.height)}
function download(blob,name){const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),4000)}
showInvoice=function(p,s){$("#dlgBody").innerHTML=`<h2>Invoice ${esc(p.invoice_no)}</h2><p>${dt(p.paid_at)} · <b>${esc(p.school_name||s.name)}</b></p><table style="min-width:0">${invoiceLines(p).map(([d,a])=>`<tr><td>${esc(d)}</td><td style="text-align:right">${a<0?"-":""}${naira(Math.abs(a))}</td></tr>`).join("")}<tr><th>Total paid</th><th style="text-align:right">${naira(p.amount_kobo)}</th></tr></table><p class="row"><button class="btn" id="dlinv">Download PDF</button><button class="btn o" id="cl2">Close</button></p>`;
  $("#cl2").onclick=()=>$("#dlg").close();$("#dlinv").onclick=()=>download(invoicePdf(p,s),p.invoice_no.replace(/[^A-Za-z0-9_-]/g,"-")+".pdf");$("#dlg").showModal()};

/* ---------- school billing card (quote, discount code, scheduled change, support access) ---------- */
const basePay=pay, baseBilling=billing;
async function pay9(id,body,out){const c=await api("POST","/billing/"+id+"/checkout",body);
  const after=(msg,k="k")=>{out.innerHTML=alertBox(msg,k);setTimeout(()=>pages.profile(),1400)};
  if(c.scheduled)return after("Change scheduled for "+dt(c.effective)+". You keep your current plan until then.");
  if(c.applied)return after("Done. Nothing to pay, and your plan has been updated.");
  const done=async(ref,sim)=>{const r=await api("POST","/billing/verify",{reference:ref,simulate:sim});after(r.status==="success"?"Payment confirmed. Thank you.":r.status==="pending"?"Payment is still processing. We will confirm it shortly.":"Payment was not completed.",r.status==="success"?"k":"e")};
  const fail=e=>{out.innerHTML=alertBox(e.message||"Payment error")};
  if(LIVE()){await loadPaystack();new window.PaystackPop().newTransaction({key:c.publicKey||PAYSTACK_PUBLIC_KEY,email:c.email,amount:c.amountKobo,currency:"NGN",reference:c.reference,onSuccess:v=>done(v.reference).catch(fail),onCancel:()=>fail({message:"Payment cancelled"}),onError:fail});return}
  const dl=$("#dlg");$("#dlgBody").innerHTML=`<h2>Paystack test checkout (simulated)</h2><p>Pay <b>${naira(c.amountKobo)}</b> to EduPro<br><span class="mut sm">Reference ${esc(c.reference)} · ${esc(c.email)}</span></p><div class="row"><button class="btn" id="yes">Pay (simulate success)</button><button class="btn d" id="no">Simulate failure</button><button class="btn o" id="cx">Cancel</button></div>`;
  $("#yes").onclick=()=>{dl.close();done(c.reference,"success").catch(fail)};$("#no").onclick=()=>{dl.close();done(c.reference,"failed").catch(fail)};$("#cx").onclick=()=>dl.close();dl.showModal()}
billing=async function(s,box,plans){if(!["school_owner","school_admin"].includes(s.role_code))return;if(!P9())return baseBilling(s,box,plans);
  let o;try{o=await api("GET","/billing/"+s.school_id)}catch(e){box.innerHTML=alertBox(e.message);return}
  const sub=o.subscription,id=s.school_id,waiting=s.status==="pending_payment",grants=await api("GET","/billing/"+id+"/support").catch(()=>[]);
  const all=plans.filter(p=>p.monthly_price_kobo>0);if(o.plan&&o.plan.monthly_price_kobo>0&&!all.some(p=>p.code===o.plan.code))all.unshift(o.plan);
  let sel=sub&&all.some(p=>p.code===sub.plan)?sub.plan:all[0]?.code,per=sub?.period||"monthly",code="",seq=0;
  box.innerHTML=`<hr style="border:0;border-top:1px solid var(--bd);margin:16px 0"><h3 style="margin:0 0 8px">Subscription and billing</h3>
  ${sub?`<p><b>${esc(o.plan?.name)}</b> <span class="badge b-${esc(sub.status)}">${esc(SL[sub.status]||sub.status)}</span><br><span class="mut sm">${esc(sub.period||"")} · ${sub.status==="grace"?"Grace period ends "+dt(sub.grace):"Valid until "+dt(sub.end)} · ${o.plan?.student_limit??"Unlimited"} students, ${o.plan?.staff_limit??"unlimited"} staff</span></p>`:""}
  ${sub?.next?`<div class="alert k">Changes to <b>${esc(plans.find(p=>p.code===sub.next.plan)?.name||sub.next.plan)}</b> (${esc(sub.next.period)}) on ${dt(sub.end)}. <button class="btn o s undo">Keep current plan</button></div>`:""}
  ${sub?.status==="grace"?alertBox("Your subscription has lapsed. Renew before the grace period ends to keep access."):""}${s.status==="expired"?alertBox("Access is paused. Your data is safe; renew to restore it."):""}
  ${sel?`<div class="row">${waiting?"":`<select class="psel" aria-label="Plan" style="width:auto">${all.map(p=>`<option value="${esc(p.code)}" ${p.code===sel?"selected":""}>${esc(p.name)}</option>`).join("")}</select><select class="pper" aria-label="Billing period" style="width:auto"><option value="monthly" ${per==="monthly"?"selected":""}>Monthly</option><option value="annual" ${per==="annual"?"selected":""}>Annual</option></select>`}
  <input class="pcode" placeholder="Discount code" aria-label="Discount code" style="width:170px"><button class="btn o s papply">Apply code</button></div><div class="pq"></div><div class="po"></div><p class="row"><button class="btn s pbtn" disabled>Continue</button>${LIVE()?"":`<button class="btn o s xp" title="Demo only">Simulate expiry</button>`}</p>`:""}
  ${o.payments.length?`<div class="tw"><table><thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Status</th><th>Invoice</th></tr></thead><tbody>${o.payments.map((p,i)=>`<tr><td>${dt(p.paid_at||p.created_at)}</td><td>${esc(p.purpose)}</td><td>${naira(p.amount_kobo)}</td><td>${esc(p.status)}</td><td>${p.invoice_no?`<button class="btn o s" data-i="${i}">${esc(p.invoice_no)}</button>`:"–"}</td></tr>`).join("")}</tbody></table></div>`:""}
  ${grants.length?`<h3 style="margin:16px 0 4px">Platform support access</h3>${grants.map(g=>`<p class="sm"><b>${esc(g.byEmail)}</b> · ${esc(when(g.start))} · ${g.active?"open until "+esc(when(g.expires)):"ended"}<br><span class="mut">${esc(g.reason)}</span> ${g.active&&s.role_code==="school_owner"?`<button class="btn d s" data-g="${esc(g.id)}">End access now</button>`:""}</p>`).join("")}`:""}`;
  const $$=c=>box.querySelector(c),pb=$$(".pbtn"),po=$$(".po"),pq=$$(".pq"),body=()=>({planCode:sel,period:per,discountCode:code||undefined});
  const price=async()=>{if(!pb)return;const n=++seq;pb.disabled=true;po.innerHTML="";
    try{const v=await api("POST","/billing/"+id+"/quote",body());if(n!==seq)return;
      pq.innerHTML=v.scheduled?`<p>Nothing to pay now. The change starts on <b>${dt(v.effective)}</b>.</p>`:`<p>${v.prorated?"Price difference until "+dt(v.effective):"Price"}: ${naira(v.list_kobo)}${v.credit_kobo?`<br>Credit for unused time: -${naira(v.credit_kobo)}`:""}${v.discount_kobo?`<br>Discount: -${naira(v.discount_kobo)}`:""}<br><b>To pay: ${naira(v.amount_kobo)}</b></p>`;
      pb.textContent=waiting?"Pay now":v.scheduled?"Schedule change":{renewal:"Renew",upgrade:"Upgrade",downgrade:"Change plan"}[v.purpose]||"Continue";pb.disabled=false}
    catch(e){if(n===seq){pq.innerHTML=alertBox(e.message);pb.textContent="Continue"}}};
  if(pb){if($$(".psel")){$$(".psel").onchange=e=>{sel=e.target.value;price()};$$(".pper").onchange=e=>{per=e.target.value;price()}}
    $$(".papply").onclick=()=>{code=$$(".pcode").value.trim();price()};pb.onclick=()=>busy(pb,()=>pay9(id,body(),po),po)}
  if($$(".undo"))$$(".undo").onclick=async()=>{await api("POST","/billing/"+id+"/cancel-change");pages.profile()};
  box.querySelectorAll("[data-i]").forEach(x=>x.onclick=()=>showInvoice(o.payments[+x.dataset.i],s));
  box.querySelectorAll("[data-g]").forEach(x=>x.onclick=async()=>{await api("POST","/billing/"+id+"/support/"+x.dataset.g+"/end");pages.profile()});
  if($$(".xp"))$$(".xp").onclick=async()=>{await api("POST","/demo/expire/"+id);pages.profile()};await price()};

/* ---------- platform owner screens ---------- */
const TABS=[["admin","Overview"],["plans","Plans"],["discounts","Discount codes"],["audit","Audit log"],["access","School access"]];
const tabs=on=>`<nav class="row" aria-label="Platform sections" style="margin-bottom:14px">${TABS.map(([h,l])=>`<a class="btn s ${h===on?"":"o"}" href="#${h}" ${h===on?'aria-current="page" style="color:#fff"':""}>${l}</a>`).join("")}</nav>`;
const owner9=()=>{if(!me||me.platform_role!=="super_admin"){location.hash="login";return false}if(!P9()){view.innerHTML=`<div class="card narrow"><h2>Not available yet</h2><p class="mut">Your API does not have these features switched on.</p></div>`;return false}return true};
const table=(heads,rows,empty)=>`<div class="tw"><table><thead><tr>${heads.map(h=>`<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")||`<tr><td colspan="${heads.length}" class="mut">${empty}</td></tr>`}</tbody></table></div>`;
const baseAdmin=pages.admin;pages.admin=async()=>{await baseAdmin();if(me?.platform_role==="super_admin"&&P9())view.insertAdjacentHTML("afterbegin",tabs("admin"))};

pages.plans=async()=>{if(!owner9())return;const list=await api("GET","/platform/plans");
  view.innerHTML=tabs("plans")+`<h1>Plans</h1><p class="mut">New prices apply from each school’s next payment. Turning a plan off hides it from new subscribers; current ones can still renew it.</p><div class="card">
  ${table(["Plan","Monthly","Annual","Trial","Students","Staff","Schools","Status",""],list.map((p,i)=>`<tr><td><b>${esc(p.name)}</b><br><span class="mut sm">${esc(p.code)}</span></td><td>${naira(p.monthly_price_kobo)}</td><td>${naira(p.annual_price_kobo)}</td><td>${p.trial_days} days</td><td>${p.student_limit??"No limit"}</td><td>${p.staff_limit??"No limit"}</td><td>${p.subscribers}</td><td>${p.active?"On sale":"Hidden"}</td><td><button class="btn o s" data-e="${i}">Edit</button></td></tr>`),"No plans.")}<p><button class="btn s" id="new">New plan</button></p></div>`;
  const edit=p=>{const f=(n,l,v,x="")=>`<label for="${n}">${l}</label><input id="${n}" type="number" min="0" value="${v??""}" ${x}>`;
    $("#dlgBody").innerHTML=`<h2>${p?"Edit "+esc(p.name):"New plan"}</h2><div id="e"></div><form id="pf">${field("pc","Code","text",p?`value="${esc(p.code)}" readonly`:"")}${field("pn","Name","text",p?`value="${esc(p.name)}"`:"")}
    ${f("pm","Monthly price (₦)",p?p.monthly_price_kobo/100:"",'step="0.01" required')}${f("pa","Annual price (₦)",p?p.annual_price_kobo/100:"",'step="0.01" required')}${f("pt","Free trial (days)",p?p.trial_days:0,"required")}${f("ps","Student limit (blank = no limit)",p?.student_limit)}${f("pf2","Staff limit (blank = no limit)",p?.staff_limit)}${f("pg","Storage (MB)",p?p.storage_mb:1024,"required")}
    <label class="row"><input type="checkbox" id="pon" style="width:auto" ${!p||p.active?"checked":""}> On sale</label><p class="row"><button class="btn">Save plan</button><button type="button" class="btn o" id="cx">Cancel</button></p></form>`;
    $("#cx").onclick=()=>$("#dlg").close();const opt=v=>v===""?null:Number(v);
    $("#pf").onsubmit=e=>{e.preventDefault();busy($("#pf button"),async()=>{await api("POST","/platform/plans",{isNew:!p,code:$("#pc").value,name:$("#pn").value,monthly_price_kobo:kobo($("#pm").value),annual_price_kobo:kobo($("#pa").value),trial_days:Number($("#pt").value),student_limit:opt($("#ps").value),staff_limit:opt($("#pf2").value),storage_mb:Number($("#pg").value),active:$("#pon").checked});$("#dlg").close();pages.plans()},$("#e"))};$("#dlg").showModal()};
  view.querySelectorAll("[data-e]").forEach(b=>b.onclick=()=>edit(list[+b.dataset.e]));$("#new").onclick=()=>edit(null)};

pages.discounts=async()=>{if(!owner9())return;const[list,plans]=await Promise.all([api("GET","/platform/discounts"),api("GET","/platform/plans")]);
  view.innerHTML=tabs("discounts")+`<h1>Discount codes</h1><div class="card"><div id="out"></div><form id="f"><div class="grid g2"><div>${field("dc","Code","text",'maxlength="30"')}</div><div><label for="dy">Type</label><select id="dy"><option value="percent">Percentage off</option><option value="fixed">Fixed amount off (₦)</option></select></div><div>${field("dv","Value","number",'min="1" step="1"')}</div><div><label for="dm">Maximum uses (blank = no limit)</label><input id="dm" type="number" min="1"></div><div><label for="dx">Last valid day (optional)</label><input id="dx" type="date"></div></div>
  <fieldset style="border:1px solid var(--bd);border-radius:12px"><legend class="sm">Plans (none ticked = all plans)</legend><div class="row">${plans.filter(p=>p.monthly_price_kobo>0).map(p=>`<label class="row" style="margin:0"><input type="checkbox" name="pl" value="${esc(p.code)}" style="width:auto">${esc(p.name)}</label>`).join("")}</div></fieldset><p><button class="btn">Create code</button></p></form></div>
  <div class="card" style="margin-top:14px"><p class="mut sm">Each school can use a code once.</p>${table(["Code","Discount","Used","Expires","Plans","Status",""],list.map(c=>`<tr><td><b>${esc(c.code)}</b></td><td>${c.type==="percent"?c.value+"%":naira(c.value)}</td><td>${c.uses}${c.max_uses?" of "+c.max_uses:""}</td><td>${c.expires?esc(c.expires):"Never"}</td><td>${esc(c.plans.join(", ")||"All")}</td><td>${c.active?"Active":"Off"}</td><td><button class="btn o s" data-c="${esc(c.code)}">${c.active?"Turn off":"Turn on"}</button></td></tr>`),"No discount codes yet.")}</div>`;
  $("#f").onsubmit=e=>{e.preventDefault();busy($("#f button"),async()=>{const type=$("#dy").value,v=$("#dv").value;await api("POST","/platform/discounts",{code:$("#dc").value,type,value:type==="fixed"?kobo(v):Number(v),max_uses:$("#dm").value?Number($("#dm").value):null,expires:$("#dx").value||null,plans:[...view.querySelectorAll("[name=pl]:checked")].map(x=>x.value)});pages.discounts()},$("#out"))};
  view.querySelectorAll("[data-c]").forEach(b=>b.onclick=()=>busy(b,async()=>{await api("POST","/platform/discounts/"+encodeURIComponent(b.dataset.c)+"/toggle");pages.discounts()},$("#out")))};

const AF={q:"",school:"",from:"",to:"",page:1};
const csvCell=v=>{v=String(v??"");if(/^[=+\-@\t\r]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'};
pages.audit=async()=>{if(!owner9())return;const schools=await api("GET","/platform/schools");
  view.innerHTML=tabs("audit")+`<h1>Audit log</h1><div class="card"><form id="f"><div class="grid g4"><div><label for="aq">Search</label><input id="aq" value="${esc(AF.q)}" placeholder="person, action, detail"></div><div><label for="as">School</label><select id="as"><option value="">All schools</option>${schools.map(s=>`<option value="${esc(s.id)}" ${s.id===AF.school?"selected":""}>${esc(s.name)}</option>`).join("")}</select></div><div><label for="af">From</label><input id="af" type="date" value="${esc(AF.from)}"></div><div><label for="at">To</label><input id="at" type="date" value="${esc(AF.to)}"></div></div><p class="row"><button class="btn s">Filter</button><button type="button" class="btn o s" id="csv">Export CSV</button></p></form><div id="res"></div></div>`;
  const query=extra=>"/platform/audit?"+new URLSearchParams({...AF,...extra});
  const load=async()=>{const r=await api("GET",query()),last=Math.max(1,Math.ceil(r.total/r.size));
    $("#res").innerHTML=table(["When","Who","Action","School","Detail"],r.rows.map(a=>`<tr><td>${esc(when(a.at))}</td><td>${esc(a.actor)}</td><td>${esc(a.action)}</td><td>${esc(a.school_name||"–")}</td><td>${esc(a.detail)}</td></tr>`),"Nothing matches.")+`<p class="row"><button class="btn o s" id="pv" ${r.page<=1?"disabled":""}>Newer</button><span class="mut sm">Page ${r.page} of ${last} · ${r.total} entries</span><button class="btn o s" id="nx" ${r.page>=last?"disabled":""}>Older</button></p>`;
    $("#pv").onclick=()=>{AF.page--;load()};$("#nx").onclick=()=>{AF.page++;load()}};
  $("#f").onsubmit=e=>{e.preventDefault();Object.assign(AF,{q:$("#aq").value,school:$("#as").value,from:$("#af").value,to:$("#at").value,page:1});load()};
  $("#csv").onclick=async()=>{const r=await api("GET",query({page:1,all:1}));download(new Blob(["\ufeff"+[["When","Who","Action","School","Detail"],...r.rows.map(a=>[new Date(a.at).toISOString(),a.actor,a.action,a.school_name,a.detail])].map(x=>x.map(csvCell).join(",")).join("\r\n")],{type:"text/csv"}),"audit-log.csv")};await load()};

let openGrant=null;
pages.access=async()=>{if(!owner9())return;const[schools,grants]=await Promise.all([api("GET","/platform/schools"),api("GET","/platform/support")]);
  let data=null,err="";if(openGrant){try{data=await api("GET","/platform/support/"+openGrant+"/data")}catch(e){err=e.message;openGrant=null}}
  view.innerHTML=tabs("access")+`<h1>School access</h1><p class="mut">Temporary, read-only access for support. The school owner is told why, can end it at any time, and every view is logged.</p><div class="card"><div id="out">${err?alertBox(err):""}</div><form id="f"><label for="gs">School</label><select id="gs" required><option value="">Choose a school</option>${schools.map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}</select>${field("gr","Reason (the school will see this)","text",'minlength="10" maxlength="300"')}<label for="gm">How long</label><select id="gm"><option value="15">15 minutes</option><option value="60">1 hour</option><option value="240">4 hours</option></select><p><button class="btn">Start access</button></p></form></div>
  ${data?`<div class="card" style="margin-top:14px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(data.school.name)} <span class="badge">Read only</span></h2><button class="btn o s" id="hide">Hide records</button></div><p class="mut sm">${esc(data.school.code)} · ${esc(data.school.city)}, ${esc(data.school.state)} · access ends ${esc(when(data.grant.expires))}</p><p>${data.students.length} students · ${data.staff.length} staff · ${data.counts.classes} classes · ${data.counts.parents} parents · ${data.counts.applications} applications<br>Fees billed ${naira(data.fees.billed)}, collected ${naira(data.fees.collected)}</p>
  <h3>Students</h3>${table(["ID","Name","Class","Status"],data.students.map(k=>`<tr><td>${esc(k.code)}</td><td>${esc(k.name)}</td><td>${esc(k.class||"–")}</td><td>${esc(k.status)}</td></tr>`),"No students.")}<h3>Staff</h3>${table(["ID","Name","Position"],data.staff.map(k=>`<tr><td>${esc(k.code)}</td><td>${esc(k.name)}</td><td>${esc(k.position||"–")}</td></tr>`),"No staff.")}</div>`:""}
  <div class="card" style="margin-top:14px"><h2>Access history</h2>${table(["School","Reason","Started","Status",""],grants.map(g=>`<tr><td>${esc(g.school_name)}</td><td>${esc(g.reason)}</td><td>${esc(when(g.start))}</td><td>${g.active?"Open until "+esc(when(g.expires)):"Ended"}</td><td class="row">${g.active&&g.by===me.id?`<button class="btn s" data-o="${esc(g.id)}">Open</button><button class="btn d s" data-x="${esc(g.id)}">End</button>`:""}</td></tr>`),"No access has been used.")}</div>`;
  $("#f").onsubmit=e=>{e.preventDefault();busy($("#f button"),async()=>{const r=await api("POST","/platform/support",{schoolId:$("#gs").value,reason:$("#gr").value,minutes:Number($("#gm").value)});openGrant=r.id;await pages.access()},$("#out"))};
  if($("#hide"))$("#hide").onclick=()=>{openGrant=null;pages.access()};
  view.querySelectorAll("[data-o]").forEach(b=>b.onclick=()=>{openGrant=b.dataset.o;pages.access()});
  view.querySelectorAll("[data-x]").forEach(b=>b.onclick=()=>busy(b,async()=>{await api("POST","/platform/support/"+b.dataset.x+"/end");openGrant=null;await pages.access()},$("#out")));
  /* clear records from the screen the moment access expires */
  clearTimeout(pages.access.t);if(data)pages.access.t=setTimeout(()=>{if(location.hash==="#access")pages.access()},Math.max(0,data.grant.expires-Date.now())+500)};

/* ---------- forgot and reset password ---------- */
const baseLogin=pages.login;pages.login=()=>{baseLogin();if(P9())$("#f").insertAdjacentHTML("afterend",'<p class="sm"><a href="#forgot">Forgot password?</a></p>')};
pages.forgot=()=>{view.innerHTML=`<div class="card narrow"><h2>Forgot password</h2><p class="mut">Enter your account email and we will send you a reset link.</p><div id="out"></div><form id="f">${field("email","Email","email","autocomplete=username")}<p><button class="btn">Send reset link</button></p></form><p class="sm"><a href="#login">Back to Sign In</a></p></div>`;
  $("#f").onsubmit=e=>{e.preventDefault();busy($("#f button"),async()=>{const r=await api("POST","/auth/forgot",{email:$("#email").value});$("#out").innerHTML=alertBox(r.message,"k")},$("#out"))}};
let resetToken="";
pages.reset=()=>{const q=new URLSearchParams(location.search).get("token");
  if(q){resetToken=q;history.replaceState(null,"",location.pathname+"#reset")}  /* keep the token out of the address bar */
  if(!resetToken){location.hash="forgot";return}
  view.innerHTML=`<div class="card narrow"><h2>Choose a new password</h2><div id="out"></div><form id="f">${field("p1","New password","password",'minlength="10" maxlength="128" autocomplete=new-password')}${field("p2","Type it again","password","autocomplete=new-password")}<p><button class="btn">Save password</button></p></form><p class="sm"><a href="#forgot">Ask for a new link</a></p></div>`;
  $("#f").onsubmit=e=>{e.preventDefault();if($("#p1").value!==$("#p2").value){$("#out").innerHTML=alertBox("The two passwords do not match.");return}
    busy($("#f button"),async()=>{await api("POST","/auth/reset",{token:resetToken,password:$("#p1").value});resetToken="";try{sessionStorage.removeItem("tok")}catch{}me=null;renderNav();
      view.innerHTML=`<div class="card narrow"><h2>Password changed</h2><p><a class="btn" style="color:#fff" href="#login">Sign In</a></p></div>`},$("#out"))}};

/* start the router (moved here from index.html so the screens above exist on first load) */
addEventListener("hashchange",route); route();
/* a live site has a fixed server: hide the demo connection panel */
if(window.EDUPRO_DEMO===false&&LIVE())document.getElementById("apiUrl")?.closest("details")?.remove();
