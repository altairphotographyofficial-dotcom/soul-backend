const http=require('http'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
let pg=null;
if(process.env.DATABASE_URL){const {Pool}=require('pg');
 pg=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}})}
async function q(sql,p){return (await pg.query(sql,p)).rows}
let db={users:[],messages:[],txns:[],friends:[],calllogs:[],notifs:[],blocks:[],reports:[],activity:[],verifications:[],withdrawals:[]};
const clients={},waiting={audio:[],video:[]},waitingAt={},calls={},pendingCalls={},presenceMem={},_presSig={},_wsCloseTimers={};
const _rl={},_resetTries={},_locks={};
function rateLimit(key,max,windowMs){const now=Date.now();const a=(_rl[key]||[]).filter(t=>now-t<windowMs);if(a.length>=max){_rl[key]=a;return false}a.push(now);_rl[key]=a;return true}
function clientIp(req){return String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim()}
async function withLock(key,fn){const prev=_locks[key]||Promise.resolve();let release;const cur=new Promise(r=>release=r);_locks[key]=prev.then(()=>cur);await prev;try{return await fn()}finally{release()}}
function newId(suffix){return Date.now()+''+Math.random().toString(36).slice(2,9)+(suffix||'')}
async function isBlockedPair(a,b){if(pg)return (await q('SELECT 1 FROM soul_blocks WHERE (a=$1 AND b=$2) OR (a=$2 AND b=$1)',[a,b])).length>0;return db.blocks.some(x=>(x.a===a&&x.b===b)||(x.a===b&&x.b===a))}
function hash(p){return crypto.scryptSync(p,'soul-salt',32).toString('hex')}
function hashNew(p){const salt=crypto.randomBytes(16).toString('hex');return 's2$'+salt+'$'+crypto.scryptSync(String(p||''),salt,32).toString('hex')}
function verifyPass(p,stored){stored=String(stored||'');if(stored.startsWith('s2$')){const parts=stored.split('$');if(parts.length!==3)return false;const h=crypto.scryptSync(String(p||''),parts[1],32).toString('hex');return h.length===parts[2].length&&crypto.timingSafeEqual(Buffer.from(h),Buffer.from(parts[2]))}return stored===hash(p||'')}
const AUTH_SECRET=process.env.AUTH_SECRET||process.env.ADMIN_KEY||crypto.randomBytes(32).toString('hex'); /* set AUTH_SECRET env in production; random fallback = tokens reset on restart, never a known literal */
function adminAuthorized(req){const expected=process.env.ADMIN_KEY||'';const given=String(req.headers['x-admin-key']||'');if(!expected||!given)return false;const a=Buffer.from(given),b=Buffer.from(expected);return a.length===b.length&&crypto.timingSafeEqual(a,b)}
function token(u){const body=Buffer.from(JSON.stringify({id:u.id,exp:Date.now()+3650*864e5})).toString('base64url');const sig=crypto.createHmac('sha256',AUTH_SECRET).update(body).digest('base64url');return body+'.'+sig}
function auth(req){try{const t=(req.headers.authorization||'').replace('Bearer ','');const parts=t.split('.');if(parts.length!==2)return null;const sig=crypto.createHmac('sha256',AUTH_SECRET).update(parts[0]).digest('base64url');if(sig.length!==parts[1].length||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(parts[1])))return null;const d=JSON.parse(Buffer.from(parts[0],'base64url').toString());return d.exp>Date.now()?String(d.id):null}catch(e){return null}}
function send(res,c,o){res.writeHead(c,{'Content-Type':'application/json','Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'*'});res.end(JSON.stringify(o))}
function push(id,m){const set=clients[id];if(!set)return false;let ok=false;for(const ws of set)if(ws.readyState===1){try{ws.send(JSON.stringify(m));ok=true}catch(e){}}return ok}
function isOnline(id){const set=clients[id];if(!set)return false;for(const ws of set)if(ws.readyState===1)return true;return false}
function isBusyUser(u){return !!u&&(Number(u.dnd_until||0)>Date.now()||u.manual_status==='busy')}
function isLiveAvail(u){const a=String((u&&u.avail)||'').toLowerCase();return a==='audio'||a==='video'||a==='audio/video'}
function inCallUser(id){sweepStaleCalls();return Object.values(calls).some(c=>String(c.a)===String(id)||String(c.b)===String(id))}
/* Stuck-call sweep: call end miss aana (app close/net cut) rendu perum
   forever busy+in_call aagi Available Souls/Discover-la marainjiduvanga.
   Ringing call 60 sec, answered call rendu peroda heartbeat-um 90 sec
   varalana stale-nu clear pannidu. Call pesum bodhu 5-sec heartbeat
   varum, so real call clear aagaadhu. */
/* Missed call Calls-la add: ringing call answer aagama mudinja ella
   vazhiyilum (caller cut / cancel / timeout sweep) ore log + receiver-ku
   missed notification. Receiver decline pannina log mattum, self-notify illa. */
async function recordMissedCall(c,endedBy){try{
 const log={id:newId(),a:c.a,b:c.b,kind:c.kind,status:'missed',at:Date.now(),hearts_deducted:0,earn_amount:0};
 if(pg)await q('INSERT INTO soul_calllogs(id,a,b,kind,status,at,hearts_deducted,earn_amount) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[log.id,log.a,log.b,log.kind,log.status,log.at,0,0]);
 else db.calllogs.push(log);
 if(String(endedBy||'')!==String(c.b)){const caller=await getUser(c.a);
  await notify(c.b,'📞 Missed '+c.kind+' call from '+((caller&&caller.name)||'Soul'))}
}catch(e){}}
let _sweepAt=0;
function sweepStaleCalls(){const now=Date.now();if(now-_sweepAt<3000)return;_sweepAt=now;
 for(const id in calls){const c=calls[id];let stale=false;
  if(!c.answered&&now-Number(c.started||0)>60000)stale=true;
  if(c.answered){/* real call-la 60 sec-ku charge/signal varum; 150 sec varalana stuck */
   if(now-Math.max(Number(c.answeredAt||0),Number(c.lastAlive||0),Number(c.started||0))>150000)stale=true}
  if(stale){delete calls[id];delete pendingCalls[c.a];delete pendingCalls[c.b];
   push(c.a,{type:'call_ended',callId:id});push(c.b,{type:'call_ended',callId:id});
   if(!c.answered){recordMissedCall(c,null)}
   if(c.answered){settleCallBilling(c).then(async()=>{try{const log={id:newId(),a:c.a,b:c.b,kind:c.kind,status:'completed',at:Date.now(),hearts_deducted:c.charged||0,earn_amount:Number(c.earnPaid||0)};
     if(pg)await q('INSERT INTO soul_calllogs(id,a,b,kind,status,at,hearts_deducted,earn_amount) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[log.id,log.a,log.b,log.kind,log.status,log.at,log.hearts_deducted,log.earn_amount]);else db.calllogs.push(log)}catch(e){}}).catch(()=>{})}
   setTimeout(()=>{broadcastPresence(c.a);broadcastPresence(c.b)},50)}}}
setInterval(()=>{try{sweepStaleCalls()}catch(e){}},15000);
function presenceSource(u){const m=presenceMem[u.id],dbAt=Number(u.last_seen||0);
 /* Memory stale background, DB fresh heartbeat-na DB dhaan win pannanum
    (WS flap / restart / vera instance). Rendum-la pudhusu dhaan final. */
 if(m&&Number(m.at||0)>=dbAt)return{state:m.state,at:Number(m.at||0)};
 return{state:u.presence_state||'',at:dbAt}}
function presenceOfUser(u){if(!u)return'offline';
 if(isBusyUser(u)||inCallUser(u.id))return'busy'; /* call pesitu irundha Available Souls-la varakoodadhu */
 const _src=presenceSource(u),at=_src.at,st=_src.state;
 if(st==='offline')return'offline'; /* logout = udane red, away illa */
 const fresh=at&&Date.now()-at<=60000&&st&&st!=='background'; /* heartbeat 5 sec; net slow aanaalum 1 min vara green */
 if(fresh)return'available'; /* app ulla active = green */
 if(at&&Date.now()-at<=1800000)return'away'; /* veliya / heartbeat miss: 30 min vara yellow */
 return'offline'} /* 30 min inactive / logout = red */
function presenceStateOf(u){if(!u)return'';return presenceSource(u).state}
function needsFcm(u){if(!u||!u.fcm_token)return false;const _s=presenceSource(u),at=_s.at,st=_s.state;return st==='background'||!at||Date.now()-at>50000||!isOnline(u.id)}
function canRingOutside(u){return !!(u&&u.fcm_token&&!isBusyUser(u)&&u.account_status!=='suspended'&&u.account_status!=='deleted')}
async function areFriends(a,b){if(String(a)===String(b))return true;
 if(pg){const r=await q("SELECT 1 FROM soul_friends WHERE a=$1 AND b=$2 AND status='accepted'",[a,b]);return r.length>0}
 return db.friends.some(f=>f.a===a&&f.b===b&&f.status==='accepted')}
async function presenceForViewer(u,viewerId){const pr=presenceOfUser(u);
 if(!viewerId||String(viewerId)===String(u.id))return{presence:pr,last_seen:presenceSource(u).at};
 const priv=u.presence_privacy||'everyone';
 if(priv==='nobody')return{presence:'offline',last_seen:0,hidden:true};
 if(priv==='friends'&&!(await areFriends(viewerId,u.id)))return{presence:'offline',last_seen:0,hidden:true};
 /* last seen: friends/self always; everyone-privacy users show to all */
 const showSeen=priv==='everyone'||await areFriends(viewerId,u.id);
 return{presence:pr,last_seen:showSeen?(presenceSource(u).at):0}}
async function broadcastPresence(id){try{const u=await getUser(id);if(!u)return;
 /* Heartbeat 5 sec-kum broadcast panna load + flicker. Change aana mattum anuppu. */
 const _sig=[presenceOfUser(u),presenceStateOf(u),u.avail||'',Number(u.dnd_until||0),u.manual_status||'',u.presence_privacy||''].join('|');
 if(_presSig[id]===_sig)return;_presSig[id]=_sig;
 for(const uid in clients){if(String(uid)===String(id))continue;
  const v=await presenceForViewer(u,uid);
  push(uid,{type:'presence',id:String(id),online:v.presence==='available'||v.presence==='away',avail:u.avail||'',presence:v.presence,presence_state:v.presence==='offline'?'background':presenceStateOf(u),last_seen:v.last_seen,dnd_until:Number(u.dnd_until||0),manual_status:v.presence==='offline'&&u.presence_privacy==='nobody'?'auto':(u.manual_status||'auto')})}}catch(e){}}
async function init(){if(!pg)return;
 await q(`CREATE TABLE IF NOT EXISTS soul_users(id TEXT PRIMARY KEY,name TEXT,phone TEXT UNIQUE,pass TEXT,gender TEXT,lang TEXT,bio TEXT,coins INT DEFAULT 0,earn NUMERIC DEFAULT 0,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_messages(id TEXT PRIMARY KEY,from_id TEXT,to_id TEXT,text TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_txns(id TEXT PRIMARY KEY,user_id TEXT,kind TEXT,coins INT,rupees NUMERIC,note TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_reports(id TEXT PRIMARY KEY,from_id TEXT,about TEXT,reason TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_blocks(a TEXT,b TEXT,PRIMARY KEY(a,b));
 CREATE TABLE IF NOT EXISTS soul_friends(a TEXT,b TEXT,status TEXT,at BIGINT,PRIMARY KEY(a,b));
 CREATE TABLE IF NOT EXISTS soul_calllogs(id TEXT PRIMARY KEY,a TEXT,b TEXT,kind TEXT,status TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_notifs(id TEXT PRIMARY KEY,user_id TEXT,text TEXT,at BIGINT);
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS email TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS photo TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS avail TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS interests TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS cravings TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS reset_code TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS reset_at BIGINT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS dob TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS avatar TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS verify_status TEXT DEFAULT 'pending';
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS voice_score INT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS voice_pitch INT;
 ALTER TABLE soul_calllogs ADD COLUMN IF NOT EXISTS hearts_deducted INT DEFAULT 0;
 ALTER TABLE soul_calllogs ADD COLUMN IF NOT EXISTS earn_amount NUMERIC DEFAULT 0;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS fcm_token TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS dnd_until BIGINT DEFAULT 0;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS presence_state TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS last_seen BIGINT DEFAULT 0;
 ALTER TABLE soul_messages ADD COLUMN IF NOT EXISTS delivered_at BIGINT DEFAULT 0;
 ALTER TABLE soul_messages ADD COLUMN IF NOT EXISTS seen_at BIGINT DEFAULT 0;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS invite_code TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS invited_by TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS free_video_mins INT DEFAULT 0;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS age INT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS account_status TEXT DEFAULT 'active';
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS manual_status TEXT DEFAULT 'auto';
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS presence_privacy TEXT DEFAULT 'everyone';
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS away_after_min INT DEFAULT 1;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS google_sub TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS city TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS state TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS gift_count INT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS gift_value INT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS gift_sent_count INT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS gift_sent_value INT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS profile_photos TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS profile_photo_status TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS profile_photo_checks TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS earn_lifetime NUMERIC DEFAULT 0;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS msg_cycle INT DEFAULT 0;
 UPDATE soul_users SET earn_lifetime=GREATEST(COALESCE(earn_lifetime,0),COALESCE(earn,0)) WHERE COALESCE(earn_lifetime,0)<COALESCE(earn,0);
 UPDATE soul_users u SET gift_count=COALESCE((SELECT COUNT(*) FROM soul_txns t WHERE t.user_id=u.id AND t.kind='gift_earning'),0),gift_value=COALESCE((SELECT ROUND(SUM(t.rupees)*6) FROM soul_txns t WHERE t.user_id=u.id AND t.kind='gift_earning'),0) WHERE u.gift_count IS NULL;
 UPDATE soul_users u SET gift_sent_count=COALESCE((SELECT COUNT(*) FROM soul_txns t WHERE t.user_id=u.id AND t.kind='gift'),0),gift_sent_value=COALESCE((SELECT ROUND(SUM(t.rupees)*2) FROM soul_txns t WHERE t.user_id=u.id AND t.kind='gift'),0) WHERE u.gift_sent_count IS NULL;
 CREATE TABLE IF NOT EXISTS soul_config(key TEXT PRIMARY KEY,value TEXT,updated_at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_activity(id TEXT PRIMARY KEY,user_id TEXT,type TEXT,detail TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_verifications(id TEXT PRIMARY KEY,user_id TEXT,selfie TEXT,frame TEXT,status TEXT,reason TEXT,seconds INT,lang TEXT,at BIGINT,reviewed_at BIGINT DEFAULT 0);
 CREATE TABLE IF NOT EXISTS soul_withdrawals(id TEXT PRIMARY KEY,user_id TEXT,amount NUMERIC,method TEXT,upi_id TEXT,status TEXT,at BIGINT,reviewed_at BIGINT DEFAULT 0)`)}
init().catch(e=>console.log('db init',e.message));
async function logActivity(userId,type,detail){try{const a={id:Date.now()+''+Math.random().toString(36).slice(2,8),user_id:String(userId),type,detail:String(detail||''),at:Date.now()};if(pg)await q('INSERT INTO soul_activity VALUES($1,$2,$3,$4,$5)',[a.id,a.user_id,a.type,a.detail,a.at]);else db.activity.push(a)}catch(e){}}
async function hardDeleteUser(id){if(pg){await q('DELETE FROM soul_reports WHERE about=$1 OR from_id=$1',[id]);await q('DELETE FROM soul_friends WHERE a=$1 OR b=$1',[id]);await q('DELETE FROM soul_blocks WHERE a=$1 OR b=$1',[id]);await q('DELETE FROM soul_notifs WHERE user_id=$1',[id]);try{await q('DELETE FROM soul_verifications WHERE user_id=$1',[id])}catch(e){}try{await q('DELETE FROM soul_withdrawals WHERE user_id=$1',[id])}catch(e){}await q('DELETE FROM soul_users WHERE id=$1',[id])}else{db.users=db.users.filter(u=>u.id!==id);db.verifications=db.verifications.filter(v=>v.user_id!==id);db.withdrawals=(db.withdrawals||[]).filter(w=>w.user_id!==id);db.reports=db.reports.filter(r=>r.about!==id&&r.from_id!==id);db.friends=db.friends.filter(f=>f.a!==id&&f.b!==id)}}
async function getUser(id){if(pg)return (await q('SELECT * FROM soul_users WHERE id=$1',[id]))[0];
 return db.users.find(u=>u.id===id)}
async function saveUser(u){if(pg)await q(
 'UPDATE soul_users SET name=$1,lang=$2,bio=$3,email=$4,photo=$5,interests=$6,coins=$7,earn=$8,pass=$9,reset_code=$10,reset_at=$11,avail=$12,dob=$13,avatar=$14,verify_status=$15,voice_score=$16,voice_pitch=$17,cravings=$18,fcm_token=COALESCE(NULLIF($19,\'\'),fcm_token),dnd_until=$20,presence_state=CASE WHEN $22>=COALESCE(last_seen,0) THEN $21 ELSE presence_state END,last_seen=GREATEST(COALESCE(last_seen,0),$22),invite_code=$23,invited_by=$24,free_video_mins=$25,age=$26,account_status=$27,manual_status=$28,presence_privacy=$29,away_after_min=$30,google_sub=$32,city=$33,profile_photos=$34,profile_photo_status=$35,profile_photo_checks=$36,earn_lifetime=GREATEST(COALESCE(earn_lifetime,0),$37),state=$38 WHERE id=$31',
 [u.name,u.lang,u.bio||'',u.email||'',u.photo||'',u.interests||'',u.coins,u.earn,u.pass,u.reset_code||'',u.reset_at||0,u.avail||'',u.dob||'',u.avatar||'',u.verify_status||'pending',u.voice_score||null,u.voice_pitch||null,u.cravings||'',u.fcm_token||'',Number(u.dnd_until||0),u.presence_state||'',Number(u.last_seen||0),u.invite_code||makeInviteCode(u),u.invited_by||'',Number(u.free_video_mins||0),u.age==null?null:Number(u.age),u.account_status||'active',u.manual_status||'auto',u.presence_privacy||'everyone',Number(u.away_after_min||1),u.id,u.google_sub||'',cleanCity(u.city),typeof u.profile_photos==='string'?u.profile_photos:JSON.stringify(cleanProfilePhotos(u.profile_photos)),u.profile_photo_status||'',typeof u.profile_photo_checks==='string'?u.profile_photo_checks:JSON.stringify(u.profile_photo_checks||[]),Math.max(Number(u.earn_lifetime||0),Number(u.earn||0)),cleanCity(u.state)] )}
function normPhone(v){let d=String(v||'').replace(/\D/g,'');if(d.length===14&&d.startsWith('0091'))d=d.slice(4);else if(d.length===13&&d.startsWith('091'))d=d.slice(3);else if(d.length===12&&d.startsWith('91'))d=d.slice(2);else if(d.length===11&&d[0]==='0')d=d.slice(1);return d.length===10?d:''}
function makeInviteCode(u){return 'SOUL'+String(u.id).slice(-6).toUpperCase()}
/* Verification: auto (video frame + selfie + >=5 sec) -> approved badge.
   Incomplete/fail -> pending, photos admin dashboard-la mattum (admin key).
   Public URL kedayaadhu; media DB-la compressed data URL, size limit oda. */
function cleanVerifyImage(v){v=String(v||'');if(v.length>420000)return '';return /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v)?v:''}
function verificationDecision(input,legacyVerified,gender){const v=(input&&typeof input==='object')?input:{};
 const selfie=cleanVerifyImage(v.selfie),frame=cleanVerifyImage(v.frame);
 const seconds=Math.max(0,Math.min(60,parseInt(v.seconds,10)||0));
 const lang=String(v.lang||'').slice(0,40);
 /* Gender block: Female account-la male voice pitch / Male account-la female
    voice pitch clear-a vandha auto-approve illa, Admin review dhaan.
    Face reject / doubt-um Admin review. */
 const pitch=Math.max(0,Math.min(400,parseInt(v.voice_pitch,10)||0));
 const samples=Math.max(0,Math.min(200,parseInt(v.voice_samples,10)||0));
 const pitchP25=Math.max(0,Math.min(400,parseInt(v.voice_p25,10)||0));
 const pitchP75=Math.max(0,Math.min(400,parseInt(v.voice_p75,10)||0));
 const oppositeRatio=Math.max(0,Math.min(1,Number(v.voice_opposite_ratio)||0));
 const female=String(gender||'').toLowerCase()!=='male';
 /* v12.04 female signup strict gate: median mattum paakka koodadhu.
    Male voice doubt range-la vandhaalum female account create aaga koodadhu.
    Clear female pitch distribution + approved face irundha mattum approved. */
 const voiceMatch=female
  ?(pitch>=170&&pitchP25>=150&&oppositeRatio<=0.25)
  :(pitch>0&&pitch<=155&&pitchP75>0&&pitchP75<=175&&oppositeRatio<=0.25);
 let block='';
 if(v.gender_check==='mismatch'||(pitch>0&&((female&&pitch<160)||(!female&&pitch>170))))block='voice gender mismatch - admin review';
 else if(v.face_check==='rejected')block='face check rejected - admin review';
 else if(v.gender_check==='doubt'||!voiceMatch)block='voice gender doubt - admin review';
 else if(v.face_check==='pending')block='face check doubt - admin review';
 /* Voice clear illana (unknown / pitch illa / samples kammi) auto-approve
    kedayaadhu. Female pudhu signup-la keela register route account-e create
    pannaama block pannum. */
 else if(v.gender_check!=='match'||!pitch||samples<10)block='voice gender not confirmed - admin review';
 else if(v.face_check!=='approved')block='face check not confirmed - admin review';
 if(block&&(selfie||frame))return{status:'pending',selfie,frame,seconds,lang,reason:block};
 if(selfie&&frame&&seconds>=5&&v.auto!==false&&v.gender_check==='match'&&samples>=10&&v.face_check==='approved'&&voiceMatch)return{status:'approved',selfie,frame,seconds,lang,reason:'auto: voice video + selfie complete'};
 if(selfie||frame)return{status:'pending',selfie,frame,seconds,lang,reason:String(v.reason||'auto verification incomplete').slice(0,120)};
 return{status:'pending',selfie:'',frame:'',seconds,lang,reason:String(v.reason||'verification photos not received').slice(0,120)}}
function femaleSignupVerificationBlocked(gender,verification,legacyVerified){
 /* v12.25 (Hari): record -> Admin approve -> badge. Voice clear illa /
    doubt / mismatch-na account create aagum, verify_status='pending',
    verification record Admin dashboard-la varum. Admin approve pannina
    mattum Verified badge; clear match mattum auto-approved. */
 return false}
async function saveVerification(u,ver){if(!ver||(!ver.selfie&&!ver.frame&&ver.status==='approved'))return null;
 const r={id:Date.now()+'v'+Math.random().toString(36).slice(2,8),user_id:String(u.id),selfie:ver.selfie||'',frame:ver.frame||'',status:ver.status,reason:ver.reason||'',seconds:ver.seconds||0,lang:ver.lang||u.lang||'',at:Date.now(),reviewed_at:0};
 try{if(pg){await q('CREATE TABLE IF NOT EXISTS soul_verifications(id TEXT PRIMARY KEY,user_id TEXT,selfie TEXT,frame TEXT,status TEXT,reason TEXT,seconds INT,lang TEXT,at BIGINT,reviewed_at BIGINT DEFAULT 0)');
  await q('INSERT INTO soul_verifications VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[r.id,r.user_id,r.selfie,r.frame,r.status,r.reason,r.seconds,r.lang,r.at,0])}
 else db.verifications.push(r)}catch(e){console.log('verification save failed')}
 return r}
async function allVerifications(){try{if(pg){await q('CREATE TABLE IF NOT EXISTS soul_verifications(id TEXT PRIMARY KEY,user_id TEXT,selfie TEXT,frame TEXT,status TEXT,reason TEXT,seconds INT,lang TEXT,at BIGINT,reviewed_at BIGINT DEFAULT 0)');
 return await q('SELECT * FROM soul_verifications ORDER BY at DESC LIMIT 200')}}catch(e){}
 return [...db.verifications].sort((a,b)=>b.at-a.at)}
function ageOfUser(u){let a=parseInt(u.age,10);if(a>=18&&a<=100)return a;if(u.dob){const d=new Date(u.dob),n=new Date();a=n.getFullYear()-d.getFullYear();if(n.getMonth()<d.getMonth()||(n.getMonth()===d.getMonth()&&n.getDate()<d.getDate()))a--;if(a>=18&&a<=100)return a}return 0}
function cleanCity(v){return String(v||'').trim().replace(/\s+/g,' ').slice(0,40)}
const INTEREST_OPTIONS=['Music','Movies','Travel','Food','Photography','Cricket','Dance','Books','Gaming','Nature','Cooking','Fitness','Fashion','Art','Comedy','Pets','Technology','Shopping','Yoga','Beach'];
function cleanInterests(v){const arr=Array.isArray(v)?v:String(v||'').split(',');return arr.map(x=>String(x).trim()).filter((x,i,a)=>INTEREST_OPTIONS.includes(x)&&a.indexOf(x)===i).slice(0,5).join(', ')}
function cleanProfilePhotos(v){let arr=v;if(typeof v==='string'){try{arr=JSON.parse(v)}catch(e){arr=[]}}
 if(!Array.isArray(arr))return[];
 return arr.slice(0,1).map(x=>String(x||'')).filter(x=>x.length<=220000&&/^data:image\/(jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(x))}
function pub(u,showLastSeen,view,isSelf){const pr=view?view.presence:presenceOfUser(u);const _hid=!!(view&&view.hidden);const base={age:ageOfUser(u),id:u.id,name:u.name,gender:u.gender,lang:u.lang,state:u.state||'',city:u.city||'',bio:u.bio||'',avail:_hid?'':(u.avail||''),online:pr==='available'||pr==='away',presence:pr,in_call:_hid?false:inCallUser(u.id),presence_state:_hid?'':presenceStateOf(u),last_seen:view?view.last_seen:(showLastSeen?(presenceSource(u).at):0),dnd_until:_hid?0:Number(u.dnd_until||0),photo:(isSelf||u.profile_photo_status==='approved'||!(u.photo||'').startsWith('data:image/'))?(u.photo||''):'',photos:(isSelf||u.profile_photo_status==='approved')?cleanProfilePhotos(u.profile_photos):[],photo_status:u.profile_photo_status||'',interests:u.interests||'',cravings:u.cravings||'',at:Number(u.at||0),avatar:u.avatar||'',verify_status:u.verify_status||'pending',verified:u.verify_status==='approved'&&u.profile_photo_status!=='pending',gift_count:Number(u.gift_count||0),gift_value:Number(u.gift_value||0),gift_sent_count:Number(u.gift_sent_count||0),gift_sent_value:Number(u.gift_sent_value||0),creator_level:(String(u.gender||'').trim().toLowerCase()==='male'?null:((Math.max(Number(u.earn||0),Number(u.earn_lifetime||0)))>=5000?'Platinum':(Math.max(Number(u.earn||0),Number(u.earn_lifetime||0)))>=2000?'Diamond':(Math.max(Number(u.earn||0),Number(u.earn_lifetime||0)))>=500?'Gold':(Math.max(Number(u.earn||0),Number(u.earn_lifetime||0)))>=100?'Silver':'Starter'))};
 if(!isSelf)return base;
 return Object.assign(base,{manual_status:u.manual_status||'auto',presence_privacy:u.presence_privacy||'everyone',away_after_min:Number(u.away_after_min||1),account_status:u.account_status||'active',invite_code:u.invite_code||makeInviteCode(u),free_video_mins:Number(u.free_video_mins||0),email:u.email||'',coins:u.coins,earn:Number(u.earn||0),earn_lifetime:Math.max(Number(u.earn||0),Number(u.earn_lifetime||0)),phone:u.phone,voice_score:u.voice_score==null?null:Number(u.voice_score),voice_pitch:u.voice_pitch==null?null:Number(u.voice_pitch)})}
async function allUsers(){return pg?await q('SELECT * FROM soul_users ORDER BY at DESC LIMIT 1000')
 :[...db.users].sort((a,b)=>b.at-a.at)}
async function authUsers(){return pg?await q('SELECT * FROM soul_users ORDER BY at DESC')
 :[...db.users].sort((a,b)=>b.at-a.at)}
/* Forgot/reset-ku ella user-oda photo/profile data-vum load panna koodadhu:
   SELECT * slow aagi app timeout / "could not connect" varum. Thevaiyana
   chinna columns mattum, andha oru account mattum. */
async function authLookup(fid){
 const id=String(fid||'').trim().toLowerCase(),ph=normPhone(id);
 if(pg)return q("SELECT id,name,phone,email,pass,account_status,reset_code,reset_at,google_sub FROM soul_users WHERE lower(trim(coalesce(email,'')))=$1 OR ($2<>'' AND right(regexp_replace(coalesce(phone,''),'[^0-9]','','g'),10)=$2) ORDER BY at DESC",[id,ph]);
 return db.users.filter(x=>String(x.email||'').trim().toLowerCase()===id||(ph&&normPhone(x.phone)===ph))}
async function setResetCode(u,code,at){
 if(pg)await q('UPDATE soul_users SET reset_code=$1,reset_at=$2 WHERE id=$3',[code||'',at||0,u.id]);
 u.reset_code=code||'';u.reset_at=at||0}
async function notify(userId,text,meta){const n={id:Date.now()+Math.random()+'',user_id:userId,text,at:Date.now()};
 if(pg)await q('INSERT INTO soul_notifs VALUES($1,$2,$3,$4)',[n.id,userId,text,n.at]);else db.notifs.push(n);
 push(userId,Object.assign({type:'notif',text},meta?{notif_kind:meta.kind||'',from:meta.from||'',from_name:meta.from_name||'',food:meta.food||''}:{}));
 /* App veliya irundha phone notification-um varanum (friend request/missed
    call/withdraw ellaame). App ulla service suppress pannum. */
 try{const u=await getUser(userId);
  if(u&&u.fcm_token){const _isReq=!!(meta&&meta.kind==='friend_request');
   /* Friend request data-only: service View action-oda notification build pannum.
      Matha notif notification payload-oda system tray-la varum. */
   await sendFcmCall(u,Object.assign({type:'notif',text,at:n.at,ttl:'3600s',
    notif_kind:meta&&meta.kind||'',from:meta&&meta.from||'',from_name:meta&&meta.from_name||'',peer:meta&&meta.from||'',food:meta&&meta.food||''},
    _isReq?{}:{notif_title:'Souls',notif_body:text}))}}catch(e){}}
function maskEmail(v){const e=String(v||'').trim().toLowerCase(),a=e.indexOf('@');if(a<1)return'';return e[0]+'***'+e.slice(a)}
let _emailCfg=null;
async function emailConfig(){
 if(_emailCfg)return _emailCfg;
 /* Belmo-la BREVO_SENDER_EMAIL / BREVO_SENDER_NAME set panniyachu; pazhaya
    BREVO_FROM mattum padicha sender empty aagi Brevo code anuppaadhu
    (health email_from_domain ""). Ella name-um padikkum, illana verified
    sender fallback. Key paste-la space/newline vandhaalum trim. */
 if(String(process.env.BREVO_API_KEY||'').trim())_emailCfg={provider:'brevo',api_key:String(process.env.BREVO_API_KEY).trim(),
  from:String(process.env.BREVO_SENDER_EMAIL||process.env.BREVO_FROM||process.env.SENDER_EMAIL||'altairphotographyofficial@gmail.com').trim(),
  from_name:String(process.env.BREVO_SENDER_NAME||process.env.SENDER_NAME||'Souls').trim()||'Souls'};
 else if(pg){try{await q('CREATE TABLE IF NOT EXISTS soul_config(key TEXT PRIMARY KEY,value TEXT,updated_at BIGINT)');
   const r=await q("SELECT value FROM soul_config WHERE key='email_config'");
   if(r[0]){const c=JSON.parse(r[0].value);if(c&&c.api_key&&c.from)_emailCfg=c}}catch(e){console.log('email config load failed')}}
 if(!_emailCfg&&String(process.env.RESEND_API_KEY||'').trim())_emailCfg={provider:'resend',api_key:String(process.env.RESEND_API_KEY).trim(),from:String(process.env.RESEND_FROM||'Souls <onboarding@resend.dev>').trim(),from_name:'Souls'};
 return _emailCfg}
function emailFromDomain(cfg){return cfg?String(cfg.from||'').split('@').pop().replace(/>$/,'').trim():''}
async function sendEmailOnce(cfg,to,subject,text,html){
 if(cfg.provider==='brevo'){
  const r=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',signal:AbortSignal.timeout(8000),
   headers:{'api-key':cfg.api_key,'Content-Type':'application/json',accept:'application/json'},
   body:JSON.stringify({sender:{name:cfg.from_name||'Souls',email:String(cfg.from).replace(/.*<|>.*/g,'').trim()},
    to:[{email:to}],subject,textContent:text,...(html?{htmlContent:html}:{})})});
  if(r.ok)return{ok:true};
  const detail=await r.text().catch(()=>'');
  console.log('brevo email failed',r.status,detail.slice(0,300));
  return{ok:false,error:/sender|not verified|unauthorized/i.test(detail)?'email_domain_not_verified':'email_send_failed',status:r.status}}
 const r=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(6000),
  headers:{Authorization:'Bearer '+cfg.api_key,'Content-Type':'application/json'},
  body:JSON.stringify({from:cfg.from,to:[to],subject,text,...(html?{html}:{})})});
 if(r.ok)return{ok:true};
 const detail=await r.text().catch(()=>'');
 console.log('resend email failed',r.status,detail.slice(0,300));
 return{ok:false,error:/domain|verify|testing emails|own email/i.test(detail)?'email_domain_not_verified':'email_send_failed',status:r.status}}
/* Resend onboarding@resend.dev sender account-owner email-ku mattum dhaan
   deliver aagum. Matha ella email-kum Resend call panna slow 403 dhaan varum,
   app adha "internet illa" maari kaattum. Adhunaala network call-e pannaama
   udane setup-pending-nu sollidu. Verified domain vandhadhum idhu maaridum. */
async function emailBlockReason(to){
 const cfg=await emailConfig();
 if(!cfg)return'email_not_configured';
 const owner=String(process.env.RESEND_OWNER_EMAIL||'altairphotographyofficial@gmail.com').trim().toLowerCase();
 if(cfg.provider==='resend'&&emailFromDomain(cfg)==='resend.dev'&&String(to||'').trim().toLowerCase()!==owner)
  return'email_domain_not_verified';
 if(cfg.provider==='brevo'&&!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(String(cfg.from||'').replace(/.*<|>.*/g,'').trim()))
  return'email_domain_not_verified';
 return''}
async function sendEmail(to,subject,text,html){
 const cfg=await emailConfig();
 if(!cfg)return{ok:false,error:'email_not_configured'};
 const _blocked=await emailBlockReason(to);
 if(_blocked)return{ok:false,error:_blocked};
 /* onboarding@resend.dev = Resend account owner-ku mattum dhaan deliver aagum */
 /* Timeout/network fail-na marupadiyum try panna app romba neram wait panni
    "could not connect" varum. Oru vaati fail-na udane clear error sollidu. */
 for(let i=0;i<2;i++){try{const r=await sendEmailOnce(cfg,to,subject,text,html);
   if(r.ok||r.error==='email_domain_not_verified'||(r.status&&r.status<500))return r;
  }catch(e){console.log('email send error',e.message);return{ok:false,error:'email_send_failed'}}}
 return{ok:false,error:'email_send_failed'}}

/* Reset email: plum header, Souls logo, periya clear code. Logo backend
   /souls-logo.png-la serve aagum; text version-um clear-a irukkum. */
const SOULS_LOGO_PNG_B64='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';
function escHtml(v){return String(v==null?'':v).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function resetEmailHtml(name,code,baseUrl){
 const safeName=escHtml(String(name||'Soul').trim()||'Soul'),safeCode=escHtml(code);
 const logo=String(baseUrl||'https://soul-backend-6c2b.onbelmo.uk').replace(/\/+$/,'')+'/souls-logo.png';
 return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
 +'<body style="margin:0;padding:24px 14px;background:#FBF6EE;font-family:Arial,Helvetica,sans-serif;color:#35131F">'
 +'<div style="max-width:540px;margin:0 auto;background:#FFFFFF;border:1px solid #EAD3DA;border-radius:24px;overflow:hidden;box-shadow:0 12px 34px rgba(87,28,51,.16)">'
 +'<div style="background:#571C33;padding:30px 24px 24px;text-align:center">'
 +'<img src="'+logo+'" width="78" alt="Souls logo" style="display:block;margin:0 auto 10px;width:78px;height:auto">'
 +'<div style="font-family:Georgia,serif;font-size:38px;line-height:1.1;color:#FFF9F2;font-weight:700">Souls</div>'
 +'<div style="margin-top:8px;font-size:11px;letter-spacing:3px;color:#EBCBD4;font-weight:700">TALK - CONNECT - BELONG</div></div>'
 +'<div style="padding:30px 28px 32px;text-align:center">'
 +'<h1 style="margin:0 0 14px;font-family:Georgia,serif;font-size:29px;color:#571C33">Reset your password</h1>'
 +'<p style="margin:0 0 8px;font-size:17px;line-height:1.6">Hello '+safeName+',</p>'
 +'<p style="margin:0 0 22px;font-size:17px;line-height:1.6">Use this code in Souls Forgot Password:</p>'
 +'<div style="display:inline-block;background:#571C33;border:2px solid #571C33;border-radius:18px;padding:20px 30px 20px 40px;font-size:46px;line-height:1;font-weight:800;letter-spacing:10px;color:#FFFFFF">'+safeCode+'</div>'
 +'<p style="margin:24px 0 0;font-size:16px;line-height:1.6">This code expires in <b style="color:#571C33">30 minutes</b>.</p>'
 +'<p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#6D4A55">If you did not ask to reset your password, ignore this email. Never share this code with anyone.</p>'
 +'<p style="margin:26px 0 0;font-size:16px;color:#571C33"><b>- Souls Team</b></p>'
 +'</div></div></body></html>'}
/* ---- FCM HTTP v1: env JSON illa admin endpoint vazhiya DB config (secret code-la illa) ---- */
let _fcmAccess={token:'',exp:0},_fcmSa=null;
function parseSa(v){try{const sa=typeof v==='string'?JSON.parse(v):v;
 return sa&&sa.project_id&&sa.client_email&&sa.private_key?sa:null}catch(e){return null}}
async function getFcmSa(){
 if(_fcmSa)return _fcmSa;
 _fcmSa=parseSa(process.env.FIREBASE_SERVICE_ACCOUNT||'');
 if(_fcmSa)return _fcmSa;
 if(pg){try{await q('CREATE TABLE IF NOT EXISTS soul_config(key TEXT PRIMARY KEY,value TEXT,updated_at BIGINT)');
  const r=await q("SELECT value FROM soul_config WHERE key='firebase_service_account'");
  if(r[0])_fcmSa=parseSa(r[0].value)}catch(e){console.log('fcm config load failed')}}
 return _fcmSa}
function b64url(x){return Buffer.from(x).toString('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_')}
async function fcmAccessToken(sa){
 if(_fcmAccess.token&&_fcmAccess.exp>Date.now()+60000)return _fcmAccess.token;
 const now=Math.floor(Date.now()/1000);
 const head=b64url(JSON.stringify({alg:'RS256',typ:'JWT'}));
 const claim=b64url(JSON.stringify({iss:sa.client_email,scope:'https://www.googleapis.com/auth/firebase.messaging',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600}));
 const sig=crypto.createSign('RSA-SHA256').update(head+'.'+claim).sign(sa.private_key);
 const jwt=head+'.'+claim+'.'+b64url(sig);
 const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',signal:AbortSignal.timeout(8000),
  headers:{'Content-Type':'application/x-www-form-urlencoded'},
  body:'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion='+jwt});
 const j=await r.json();if(!j.access_token)throw new Error('fcm oauth failed');
 _fcmAccess={token:j.access_token,exp:Date.now()+(j.expires_in||3600)*1000};
 return _fcmAccess.token}
async function sendFcmCall(peerUser,data,force){
 try{
  const sa=await getFcmSa();
  if(!sa||!peerUser||!peerUser.fcm_token)return false;
  if(!force&&isBusyUser(peerUser))return false; /* Do Not Disturb (cancel push force) */
  const at=await fcmAccessToken(sa);
  const r=await fetch('https://fcm.googleapis.com/v1/projects/'+sa.project_id+'/messages:send',{signal:AbortSignal.timeout(8000),
   method:'POST',headers:{Authorization:'Bearer '+at,'Content-Type':'application/json'},
   body:JSON.stringify({message:{token:peerUser.fcm_token,
     data:Object.fromEntries(Object.entries(data).filter(([k])=>k!=='notif_title'&&k!=='notif_body').map(([k,v])=>[k,String(v)])),
     /* Message/notif: notification payload irundha app veliya/closed-la
        Android system-e tray-la kaattum (service wake aagala-naalum varum).
        App ulla irundha system kaattaadhu, service foreground check suppress pannum.
        Call data-only dhaan (full-screen ring logic service-la). */
     ...(data.notif_title?{notification:{title:String(data.notif_title),body:String(data.notif_body||'')}}:{}),
     android:{priority:'HIGH',ttl:data.ttl||'30s',direct_boot_ok:true,
       ...(data.notif_title?{notification:{channel_id:'souls_messages_v4',sound:'default',default_vibrate_timings:true,visibility:'PUBLIC',tag:String(data.peer||data.type||'souls')}}:{})}}})});
  if(!r.ok){const t=await r.text();
    if(/UNREGISTERED|INVALID_ARGUMENT/.test(t)){peerUser.fcm_token='';if(pg)await q('UPDATE soul_users SET fcm_token=$1 WHERE id=$2',['',peerUser.id]);else await saveUser(peerUser)}
    console.log('fcm send failed',r.status);return false}
  return true}catch(e){console.log('fcm error',e.message);return false}}
function availAllows(u,kind){const a=String((u&&u.avail)||'').toLowerCase();
 if(isBusyUser(u))return false;
 /* Female select pannina kind mattum male-ku available, select pannalana grey/block.
    Same male select pannina kind mattum female-ku available, mathadhu grey/block. */
 return a===kind||a==='audio/video'}


/* ---- Final pricing: Rs.50 = 100 Hearts. Male Audio 10 Hearts/min (Rs.5), Video 50 Hearts/min (Rs.25).
   Female earning Audio Rs.2/min, Video Rs.8/min. Company gross Audio Rs.3, Video Rs.17/min.
   Male first deduct at 15th second, then every minute (1:15, 2:15...);
   cut before 15 sec = no deduct.
   Female: first 30 sec no earning; 30 sec-1 min counts as first earning
   minute, then every started minute earns. */
function istHour(ts){return new Date(Number(ts||Date.now())+19800000).getUTCHours()}
function earnRate(kind,ts){return kind==='video'?8.00:2.00}
function maleHeartsRate(kind,ts){return kind==='video'?50:10}
function payableMaleHearts(kind,start,mins,fromMin){let total=0;
 for(let i=Number(fromMin||0);i<Number(mins||0);i++)total+=maleHeartsRate(kind,Number(start||Date.now())+i*60000);
 return total}
function round2(n){return Math.round(Number(n||0)*100)/100}
function chargedMins(answeredAt,endedAt){
 const sec=(Number(endedAt||Date.now())-Number(answeredAt||0))/1000;
 return Math.floor(sec/60)}
function earningMins(answeredAt,endedAt){
 const sec=(Number(endedAt||Date.now())-Number(answeredAt||0))/1000;
 return Math.floor(sec/60)}
/* v12.29 Hari: full minute complete aana mattum deduct/earn.
   Audio male 10H/min female Rs2/min; Video male 50H/min female Rs8/min.
   2 min complete = female Rs4 audio, male 20H. 1:30 cut = 1 minute mattum.
   30 sec-kulla cut = female 0, male 0. */
function payableEarnAmount(kind,answeredAt,endedAt){
 const start=Number(answeredAt||0);
 if(!start)return 0;
 const mins=earningMins(start,endedAt);let total=0;
 for(let i=0;i<mins;i++)total+=earnRate(kind,start+i*60000);
 return round2(total)}
async function insertTxn(t){if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,t.user_id,t.kind,t.coins,t.rupees,t.note,t.at]);else db.txns.push(t)}
async function settleCallBilling(c,now){return withLock('call:'+(c&&c._id||''),()=>settleCallBillingInner(c,now))}
async function settleCallBillingInner(c,now){
 now=Number(now||Date.now());
 if(!c||!c.answered)return{due:0,earnDelta:0,earnTotal:0,mins:0};
 const mins=chargedMins(c.answeredAt||c.started,now);
 const total=payableMaleHearts(c.kind,c.answeredAt||c.started,mins);
 const due=Math.max(0,total-(c.charged||0));
 const ua=await getUser(c.a),ub=await getUser(c.b);
 const payer=ua&&ua.gender==='Male'?ua:(ub&&ub.gender==='Male'?ub:ua);
 const creator=payer===ua?ub:ua;
 if(due>0){
  let payDue=due,coveredDelta=0;
  if(payer&&payer.gender==='Male'&&c.kind==='video'&&Number(payer.free_video_mins||0)>0){
   const newMins=Math.max(0,mins-Number(c.chargedMins||0));
   const freeMins=Math.min(Number(payer.free_video_mins),newMins);
   const freeHearts=payableMaleHearts(c.kind,c.answeredAt||c.started,Number(c.chargedMins||0)+freeMins,Number(c.chargedMins||0));
   payDue=Math.max(0,due-freeHearts);coveredDelta+=due-payDue;
   payer.free_video_mins=Number(payer.free_video_mins)-freeMins}
  if(payer&&payer.gender==='Male'){
   const pay=Math.min(payDue,Math.max(0,Number(payer.coins||0)));
   coveredDelta+=pay;payer.coins=Math.max(Number(payer.coins)-pay,0);await saveUser(payer)}
  else coveredDelta=due;
  c.covered=(c.covered||0)+coveredDelta;
  await insertTxn({id:Date.now()+'c'+Math.random().toString(36).slice(2,7),user_id:payer?payer.id:c.a,kind:'call',coins:-due,rupees:round2(due*0.5),note:c.kind+' '+mins+'min',at:now});
 }
 c.charged=total;c.chargedMins=mins;
 /* Female earnings: gross payable x covered fraction (free video-um covered;
    male Hearts pathala-na andha fraction mattum). Delta mattum credit —
    charge timer + call end rendu-la-yum double credit varaadhu. */
 let earnDelta=0,earnTotal=Number(c.earnPaid||0);
 if(creator&&creator.gender!=='Male'){
  const gross=payableEarnAmount(c.kind,c.answeredAt||c.started,now);
  const frac=total>0?Math.min(1,Number(c.covered||0)/total):0;
  earnTotal=round2(gross*frac);
  earnDelta=Math.max(0,round2(earnTotal-Number(c.earnPaid||0)));
  if(earnDelta>0){
   creator.earn=round2(Number(creator.earn||0)+earnDelta);creator.earn_lifetime=round2(Math.max(Number(creator.earn_lifetime||0),Number(creator.earn||0)-earnDelta)+earnDelta);await saveUser(creator);
   await insertTxn({id:Date.now()+'e'+Math.random().toString(36).slice(2,7),user_id:creator.id,kind:'earning',coins:0,rupees:earnDelta,note:c.kind+' '+earningMins(c.answeredAt||c.started,now)+'min',at:now});
   c.earnPaid=earnTotal;
  }
 }
 c.earnAmount=Number(c.earnPaid||0);
 return{due,earnDelta,earnTotal:Number(c.earnPaid||0),mins,creator,payer}}

/* ---- Google Sign-In: ID token Google kitta verify; web client ID env/DB config ---- */
let _googleClientId='';
async function googleWebClientId(){
 const env=String(process.env.GOOGLE_WEB_CLIENT_ID||process.env.GOOGLE_CLIENT_IDS||'').split(',')[0].trim();
 if(env)return env;
 if(_googleClientId)return _googleClientId;
 if(pg){try{await q('CREATE TABLE IF NOT EXISTS soul_config(key TEXT PRIMARY KEY,value TEXT,updated_at BIGINT)');
  const r=await q("SELECT value FROM soul_config WHERE key='google_web_client_id'");
  if(r[0])_googleClientId=String(r[0].value||'').trim()}catch(e){console.log('google config load failed')}}
 return _googleClientId}
async function verifyGoogleIdToken(idToken){
 const clientId=await googleWebClientId();
 if(!clientId)return{error:'Google login setup is not finished yet.',code:'google_not_configured',status:503};
 if(!idToken||String(idToken).length>5000)return{error:'Google login could not complete. Please try again.',status:400};
 let info;
 try{const r=await fetch('https://oauth2.googleapis.com/tokeninfo?id_token='+encodeURIComponent(String(idToken)),{signal:AbortSignal.timeout(8000)});
  info=await r.json().catch(()=>null);
  if(!r.ok||!info)return{error:'Google login could not be verified. Please try again.',status:401};
 }catch(e){return{error:'Could not verify Google login. Please check your internet and try again.',status:502}}
 const allowed=String(process.env.GOOGLE_CLIENT_IDS||clientId).split(',').map(x=>x.trim()).filter(Boolean);
 if(!allowed.includes(String(info.aud||'')))return{error:'Google login could not be verified. Please try again.',status:401};
 if(!['accounts.google.com','https://accounts.google.com'].includes(String(info.iss||'')))return{error:'Google login could not be verified. Please try again.',status:401};
 if(Number(info.exp||0)*1000<=Date.now())return{error:'Google login expired. Please try again.',status:401};
 if(String(info.email_verified)!=='true'||!info.email||!info.sub)return{error:'Google email is not verified.',status:401};
 return{sub:String(info.sub),email:String(info.email).trim().toLowerCase(),name:String(info.name||'Soul').trim().slice(0,60)||'Soul',picture:String(info.picture||'')}}
const LEGAL_PAGES={"terms": "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Terms & Conditions - Souls</title><style>*{box-sizing:border-box}html{scroll-behavior:smooth}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;background:linear-gradient(180deg,#571C33 0,#7A2A47 210px,#FFF6EE 211px,#FFF9F2 100%);color:#33202A;margin:0;padding:26px 16px 48px;line-height:1.75;font-size:16.5px;-webkit-font-smoothing:antialiased}\n.wrap{max-width:780px;margin:0 auto}.brand{color:#F3C9D4;letter-spacing:.24em;font-size:12px;font-weight:700;text-transform:uppercase;margin:18px 4px 6px}\nh1{font-family:Georgia,'Playfair Display','Times New Roman',serif;color:#FFF9F2;font-size:40px;line-height:1.12;margin:0 4px 6px;font-weight:700}\nh2{color:#571C33;font-size:19px;line-height:1.35;margin:30px 0 8px;padding-left:12px;border-left:4px solid #C99A68}\nh2:first-child{margin-top:6px}p,li{margin:7px 0}ul{padding-left:22px}li::marker{color:#B05C78}\n.card{background:#FFFFFF;border:1px solid #F0D9DE;border-radius:22px;padding:24px 26px 28px;box-shadow:0 18px 44px rgba(87,28,51,.14)}\n.small{color:#EBCBD4;font-size:14px;margin:0 4px}.note{background:#FBE9EF;border:1px solid #EFC7D2;border-radius:14px;padding:12px 16px;margin:16px 0}\na{color:#8E2449;font-weight:700;text-decoration-thickness:1px;text-underline-offset:3px}\nbutton{background:rgba(255,249,242,.14);border:1px solid rgba(255,249,242,.45);color:#FFF9F2;border-radius:999px;padding:9px 18px;font-weight:700;font-size:14.5px;cursor:pointer;font-family:inherit}\nbutton:active{background:rgba(255,249,242,.3)}\n.nav{position:sticky;top:10px;z-index:5;display:flex;gap:8px;flex-wrap:wrap;margin:20px 0 16px;background:rgba(255,249,242,.92);backdrop-filter:blur(8px);border:1px solid #EFD2DA;border-radius:999px;padding:6px;box-shadow:0 8px 24px rgba(87,28,51,.10)}\n.nav a{flex:1;text-align:center;border-radius:999px;padding:9px 10px;text-decoration:none;font-size:14px;color:#571C33;white-space:nowrap}\n.nav a.on{background:#571C33;color:#FFF9F2;box-shadow:0 4px 14px rgba(87,28,51,.35)}\n.foot{margin-top:24px;color:#8A6A70;font-size:14px;text-align:center}\n@media(max-width:560px){body{font-size:16px;padding:20px 12px 40px}h1{font-size:32px}.card{padding:20px 18px 24px;border-radius:18px}.nav a{font-size:12.5px;padding:8px 4px}}\n@media print{body{background:#fff}.nav,button{display:none}.brand,h1,.small{color:#571C33}.card{box-shadow:none;border:none}}</style></head>\n<body><div class=\"wrap\">\n<button onclick=\"history.back()\">&larr; Back</button>\n<p class=\"brand\">Souls &middot; Talk - Connect - Belong</p>\n<h1>Terms & Conditions</h1>\n<p class=\"small\">Last updated: 28 December 2026</p>\n<div class=\"nav\"><a class=\"on\" href=\"/terms\">Terms & Conditions</a><a class=\"\" href=\"/privacy\">Privacy Policy</a><a class=\"\" href=\"/refund\">Refund Policy</a></div>\n<div class=\"card\"><h2>1. About Souls</h2><p>Souls is an adults-only social app that helps users connect through audio calls, video calls, chat, friend requests, Discover, Soul Match, food-gift Cravings and related features. By creating an account or using Souls, you agree to these Terms &amp; Conditions and our Privacy Policy. If you do not agree, please do not use the app.</p><h2>2. Eligibility — 18+ only</h2><p>You must be at least <b>18 years old</b> to create an account or use Souls. You confirm that the date of birth and other details you provide are true and correct. Accounts found to belong to a person under 18, or created with false age or identity details, may be suspended or deleted without notice.</p><h2>3. Your account</h2><ul><li>Register with your own name, email address, date of birth, city, language and gender. Gender selected at sign-up is locked and cannot be changed later.</li><li>Keep your password private. You are responsible for all activity under your account. Inform us immediately if you believe your account has been used without your permission.</li><li>One person should maintain only one account. Creating multiple, fake or impersonation accounts is not allowed.</li><li>You may sign in with Google where available. Google sign-in users must still complete the Souls profile, age, gender, city and verification steps.</li></ul><h2>4. Verification</h2><p>To keep Souls safe, users may be asked to complete a voice-video verification (reading the text shown in the selected language) and a live selfie. Where automatic verification cannot be completed, the selfie and a frame from the verification video may be sent for admin review. A verified badge is given only after successful verification. Verification does not guarantee the identity, character or intentions of any user, so please use your own judgement while interacting.</p><h2>5. Respectful conduct</h2><p>Souls is a friendship and conversation app. You agree that you will not:</p><ul><li>harass, threaten, abuse, stalk or discriminate against any user;</li><li>share or request nudity, sexual content involving minors, or any illegal content;</li><li>take screenshots, screen-record, publish or share another user's call, chat, photo or personal details without their clear consent;</li><li>ask for or share bank details, OTPs, passwords, Aadhaar or other sensitive documents in chat or calls;</li><li>promote scams, gambling, loans, crypto schemes, external paid services or spam;</li><li>impersonate another person, use another person's photos, or misrepresent your age, gender or city;</li><li>attempt to hack, scrape, reverse-engineer, overload or misuse the app, its servers or other users' accounts.</li></ul><p>Sharing personal contact details is at your own risk. Souls is not responsible for meetings, payments or arrangements made outside the app.</p><h2>6. Chat, calls and availability</h2><ul><li>Audio calls connect only with audio availability and video calls only with video availability. Random calls connect only users who have entered the random queue for that call type.</li><li>Female users may switch audio/video availability on or off and may use Do Not Disturb. Unavailable users must not be disturbed through other means.</li><li>Calls are charged only after the other user answers, as explained in Section 8. Network quality, device settings and permissions can affect call connection and ringing.</li><li>Do not use calls or chat for emergency services. Souls is not an emergency, medical, counselling or dating-guarantee service.</li></ul><h2>7. City and Discover</h2><p>The city you select is used to show Nearby Souls and may be shown on your profile or Discover card. Please select your real city. Souls does not use live GPS tracking for Nearby; Nearby is based on the city saved in the profile.</p><h2>8. Hearts, charges and gifts</h2><ul><li><b>Hearts</b> are the in-app currency of Souls. At the current rate, <b>₹50 = 100 Hearts</b>. Current call rates shown in the app are: male audio call <b>10 Hearts per minute (₹5)</b> and male video call <b>50 Hearts per minute (₹25)</b>. Hearts are deducted only after each full minute of a connected call is completed; a call ending before the first full minute is not charged. Messages and stickers sent by a male user cost <b>1 Heart for every 5 messages</b>.</li><li>Rates, packs and offers may change in future. The rate shown in the app at the time of purchase or use will apply.</li><li>Food gifts (Cravings) cost the Hearts shown on each gift. Once a gift is successfully sent, it cannot be taken back.</li><li>Hearts have no cash value outside Souls, cannot be transferred between users, and cannot be exchanged for cash except where a refund is approved under our Refund Policy.</li></ul><h2>9. Hearts expiry — 6 months</h2><p>Paid Hearts must be used within <b>6 months from the date of purchase</b>. Paid Hearts that remain unused after 6 months will <b>expire and be forfeited</b> and will not be refunded, except where applicable law requires otherwise. Free, bonus, reward or promotional Hearts may have a shorter validity, which will be shown in the app or offer details. Please check your Hearts balance and use your Hearts before they expire.</p><h2>10. Female earnings and withdrawal</h2><ul><li>Female users earn from eligible connected calls. At the current rate, female earning is <b>₹2.00 per audio minute</b> and <b>₹8.00 per video minute</b>. Earning is credited only after each full minute of a connected call is completed; calls ending before the first full minute do not earn.</li><li>Gift earnings are credited as shown in the app. Earnings may be reversed or withheld where fraud, abuse, fake calls, self-calling, chargeback or a billing error is verified.</li><li>Withdrawal is subject to the minimum amount shown in the app (currently <b>₹50</b>), identity/KYC verification and valid bank details in the user's own name. Payout timelines depend on verification and banking/payment partners. Taxes, if applicable, may be deducted as required by law.</li></ul><h2>11. Rewards, streaks and invites</h2><p>Soul Streak, Soul Bond, Creator Level, Invite &amp; Earn and similar rewards are promotional benefits. Eligibility, amounts and availability may change or be withdrawn. Rewards obtained through fake accounts, self-invites or abuse may be cancelled.</p><h2>12. Report, block and enforcement</h2><p>You may report or block any user from chat, call or profile options. We may review reports and take action including warning, restricting features, suspending or deleting an account. Reports are sent to the Admin for review. Reporting or blocking a user does not automatically delete or suspend that account; only the Admin may suspend or delete an account after review. We may also remove content or accounts that violate these Terms or the law, with or without notice.</p><h2>13. Account deletion and unused Hearts refund</h2><p>You may request account deletion from Profile settings. Deletion requests are reviewed by the admin; until approval, login may be blocked and the profile hidden. If your account is deleted, any <b>unused paid Hearts</b> remaining in the account will be refunded to the original payment method within <b>7 days (1 week) after deletion approval</b>, subject to the conditions in our Refund Policy. Free, bonus, reward, gift, streak or earned amounts are not refundable as cash.</p><h2>14. Refunds</h2><p>Refunds are governed by our <a href=\"/refund\">Refund Policy</a>, which forms part of these Terms. Charges for successfully connected calls, sent messages/stickers and sent gifts are normally non-refundable, except for a verified wrong charge.</p><h2>15. Availability and changes</h2><p>We work to keep Souls available and safe, but we do not guarantee uninterrupted service, successful matching, call connection, earnings or income. Features, rates and these Terms may be updated. Continued use of Souls after an update means you accept the updated Terms.</p><h2>16. Liability</h2><p>To the extent permitted by law, Souls and its operator are not liable for the conduct of users, loss arising from interactions or arrangements outside the app, network/device failures, or indirect losses. Nothing in these Terms limits liability that cannot be limited under applicable law.</p><h2>17. Governing law and contact</h2><p>These Terms are governed by the laws of India. For questions, complaints or legal notices, contact us at <a href=\"mailto:altairphotographyofficial@gmail.com\">altairphotographyofficial@gmail.com</a> or through Help &amp; Support in the app.</p></div>\n<p class=\"foot\">Souls &middot; 18+ only &middot; altairphotographyofficial@gmail.com</p>\n</div>\n<script>window.handleBack=function(){history.back();return true};</script>\n</body></html>\n", "privacy": "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Privacy Policy - Souls</title><style>*{box-sizing:border-box}html{scroll-behavior:smooth}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;background:linear-gradient(180deg,#571C33 0,#7A2A47 210px,#FFF6EE 211px,#FFF9F2 100%);color:#33202A;margin:0;padding:26px 16px 48px;line-height:1.75;font-size:16.5px;-webkit-font-smoothing:antialiased}\n.wrap{max-width:780px;margin:0 auto}.brand{color:#F3C9D4;letter-spacing:.24em;font-size:12px;font-weight:700;text-transform:uppercase;margin:18px 4px 6px}\nh1{font-family:Georgia,'Playfair Display','Times New Roman',serif;color:#FFF9F2;font-size:40px;line-height:1.12;margin:0 4px 6px;font-weight:700}\nh2{color:#571C33;font-size:19px;line-height:1.35;margin:30px 0 8px;padding-left:12px;border-left:4px solid #C99A68}\nh2:first-child{margin-top:6px}p,li{margin:7px 0}ul{padding-left:22px}li::marker{color:#B05C78}\n.card{background:#FFFFFF;border:1px solid #F0D9DE;border-radius:22px;padding:24px 26px 28px;box-shadow:0 18px 44px rgba(87,28,51,.14)}\n.small{color:#EBCBD4;font-size:14px;margin:0 4px}.note{background:#FBE9EF;border:1px solid #EFC7D2;border-radius:14px;padding:12px 16px;margin:16px 0}\na{color:#8E2449;font-weight:700;text-decoration-thickness:1px;text-underline-offset:3px}\nbutton{background:rgba(255,249,242,.14);border:1px solid rgba(255,249,242,.45);color:#FFF9F2;border-radius:999px;padding:9px 18px;font-weight:700;font-size:14.5px;cursor:pointer;font-family:inherit}\nbutton:active{background:rgba(255,249,242,.3)}\n.nav{position:sticky;top:10px;z-index:5;display:flex;gap:8px;flex-wrap:wrap;margin:20px 0 16px;background:rgba(255,249,242,.92);backdrop-filter:blur(8px);border:1px solid #EFD2DA;border-radius:999px;padding:6px;box-shadow:0 8px 24px rgba(87,28,51,.10)}\n.nav a{flex:1;text-align:center;border-radius:999px;padding:9px 10px;text-decoration:none;font-size:14px;color:#571C33;white-space:nowrap}\n.nav a.on{background:#571C33;color:#FFF9F2;box-shadow:0 4px 14px rgba(87,28,51,.35)}\n.foot{margin-top:24px;color:#8A6A70;font-size:14px;text-align:center}\n@media(max-width:560px){body{font-size:16px;padding:20px 12px 40px}h1{font-size:32px}.card{padding:20px 18px 24px;border-radius:18px}.nav a{font-size:12.5px;padding:8px 4px}}\n@media print{body{background:#fff}.nav,button{display:none}.brand,h1,.small{color:#571C33}.card{box-shadow:none;border:none}}</style></head>\n<body><div class=\"wrap\">\n<button onclick=\"history.back()\">&larr; Back</button>\n<p class=\"brand\">Souls &middot; Talk - Connect - Belong</p>\n<h1>Privacy Policy</h1>\n<p class=\"small\">Last updated: 28 December 2026</p>\n<div class=\"nav\"><a class=\"\" href=\"/terms\">Terms & Conditions</a><a class=\"on\" href=\"/privacy\">Privacy Policy</a><a class=\"\" href=\"/refund\">Refund Policy</a></div>\n<div class=\"card\"><h2>1. Overview</h2><p>This Privacy Policy explains what information Souls collects, why we collect it, how we use and protect it, and the choices you have. Souls is an 18+ audio/video social app. By using Souls, you agree to this Policy.</p><h2>2. Information we collect</h2><ul><li><b>Account details:</b> name, email address, password (stored in hashed form), date of birth/age, gender, city, language and invite code.</li><li><b>Profile details:</b> avatar, bio, interests, Cravings, availability, online/away/offline presence and last-seen status.</li><li><b>Verification details:</b> live selfie and a frame from the voice-video verification, verification status and admin review result, where verification is required.</li><li><b>Activity details:</b> friend requests, chat messages, call history (who called, type, time, duration and charges), Hearts balance and transactions, gifts sent/received, earnings, streak/reward activity, reports and blocked accounts.</li><li><b>Device and technical details:</b> device/app information needed to run the app, notification (FCM) token, and basic server logs for security and troubleshooting.</li><li><b>Google sign-in details:</b> where you choose Google login, your Google account name, email and account identifier provided by Google.</li><li><b>Withdrawal details:</b> where withdrawal is requested, KYC and bank details you provide for payout verification.</li></ul><h2>3. How we use your information</h2><ul><li>to create and secure your account and verify that you are 18 or older;</li><li>to show your profile in Discover, Nearby (by saved city), Available Souls and Soul Match;</li><li>to connect chat, audio calls, video calls and random calls between users;</li><li>to calculate Hearts charges, female earnings, gifts, rewards and withdrawals;</li><li>to send call, message, friend-request and other app notifications;</li><li>to detect abuse, review reports, block harmful users and keep the community safe;</li><li>to provide support, fix errors, improve the app and comply with law.</li></ul><h2>4. What other users can see</h2><p>Other users may see your first name, avatar, age, gender, city, language, bio, interests, Cravings, verified badge, presence status and last-seen information according to your privacy settings. Your email address, date of birth, password, bank details and verification photos are <b>not</b> shown to other users. Please do not share personal contact or financial details in chat or calls.</p><h2>5. Verification photos and Verified badge</h2><p><b>By completing verification, you agree that our authorised Admin team may check your verification selfie and voice-video frame to confirm that the account belongs to a real adult person of the gender selected for the account. The Verified badge is given only after this check is approved, either by our Admin team or by an automated check that our Admin team may later audit and reverse.</b> If the check is not approved, the badge will not be shown, and we may ask you to verify again or restrict the account for safety. Verification selfie and video-frame images are used only for identity, age and gender safety review and fraud prevention. They are never shown on your public profile, never shared with other users, never sold, and are accessible only to authorised Admin review. Screenshots and screen recording are not allowed in Souls, and attempting to record, publish or misuse another user's call, chat or photo may lead to account blocking and, where the law applies, legal action.</p><p> They are not shown on your public profile and are accessible only to authorised admin review. Where verification is completed automatically, the images may still be retained for a limited period for safety audit and dispute handling.</p><h2>6. Calls and chat</h2><p>Chat messages are stored on our server so conversations, unread counts, ticks and safety review can work. Audio and video calls are connected between users; Souls does not record your calls. Other users may still misuse screenshots or external recording despite our rules, so please be careful about what you share.</p><h2>7. Location</h2><p>Souls uses the <b>city you select</b> in Create Account or Edit Profile to show Nearby Souls. Souls does not collect continuous live GPS location for this feature. You can change your city in Edit Profile.</p><h2>8. Sharing of information</h2><p>We do <b>not sell</b> your personal data. We share information only as needed with service providers that help us run Souls, such as hosting/database providers, Firebase/Google services for notifications and sign-in, email providers for account emails, and payment/payout partners where payments or withdrawals are processed. We may disclose information where required by law, court order, or to protect users, Souls or the public from harm or fraud.</p><h2>9. Data security</h2><p>We use reasonable technical and organisational measures such as hashed passwords, signed login tokens, access-controlled admin tools and encrypted connections (HTTPS) to protect your information. No system is completely secure, so please keep your password private and use a secure device.</p><h2>10. Data retention and account deletion</h2><p>We keep account and activity information while your account is active and as needed for safety, billing, dispute and legal purposes. You may request account deletion from Profile settings. After admin approval, your profile is removed and personal data is deleted or anonymised, except records we must retain for legal, tax, fraud-prevention or dispute reasons, and limited backup copies that are removed in the normal backup cycle. Unused paid Hearts on deletion are handled under our Refund Policy.</p><h2>11. Your choices and rights</h2><ul><li>edit your name, city, bio, interests and avatar in Edit Profile;</li><li>control audio/video availability, Do Not Disturb, notifications and presence privacy in Settings;</li><li>block or report users at any time;</li><li>request access to, correction of, or deletion of your personal data by contacting us;</li><li>withdraw consent for optional processing, where applicable, without affecting processing already done.</li></ul><h2>12. Children</h2><p>Souls is strictly for users aged 18 and above. We do not knowingly collect data from children. If we learn that an account belongs to a person under 18, we will suspend or delete it.</p><h2>13. Changes to this Policy</h2><p>We may update this Privacy Policy when features, rates or legal requirements change. The updated Policy will be posted in the app with a new “Last updated” date. Continued use of Souls after an update means you accept the updated Policy.</p><h2>14. Contact and grievance</h2><p>For privacy questions, data requests or complaints, contact us at <a href=\"mailto:altairphotographyofficial@gmail.com\">altairphotographyofficial@gmail.com</a> or through Help &amp; Support in the app. We will review and respond within a reasonable time.</p></div>\n<p class=\"foot\">Souls &middot; 18+ only &middot; altairphotographyofficial@gmail.com</p>\n</div>\n<script>window.handleBack=function(){history.back();return true};</script>\n</body></html>\n", "refund": "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Refund Policy - Souls</title><style>*{box-sizing:border-box}html{scroll-behavior:smooth}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;background:linear-gradient(180deg,#571C33 0,#7A2A47 210px,#FFF6EE 211px,#FFF9F2 100%);color:#33202A;margin:0;padding:26px 16px 48px;line-height:1.75;font-size:16.5px;-webkit-font-smoothing:antialiased}\n.wrap{max-width:780px;margin:0 auto}.brand{color:#F3C9D4;letter-spacing:.24em;font-size:12px;font-weight:700;text-transform:uppercase;margin:18px 4px 6px}\nh1{font-family:Georgia,'Playfair Display','Times New Roman',serif;color:#FFF9F2;font-size:40px;line-height:1.12;margin:0 4px 6px;font-weight:700}\nh2{color:#571C33;font-size:19px;line-height:1.35;margin:30px 0 8px;padding-left:12px;border-left:4px solid #C99A68}\nh2:first-child{margin-top:6px}p,li{margin:7px 0}ul{padding-left:22px}li::marker{color:#B05C78}\n.card{background:#FFFFFF;border:1px solid #F0D9DE;border-radius:22px;padding:24px 26px 28px;box-shadow:0 18px 44px rgba(87,28,51,.14)}\n.small{color:#EBCBD4;font-size:14px;margin:0 4px}.note{background:#FBE9EF;border:1px solid #EFC7D2;border-radius:14px;padding:12px 16px;margin:16px 0}\na{color:#8E2449;font-weight:700;text-decoration-thickness:1px;text-underline-offset:3px}\nbutton{background:rgba(255,249,242,.14);border:1px solid rgba(255,249,242,.45);color:#FFF9F2;border-radius:999px;padding:9px 18px;font-weight:700;font-size:14.5px;cursor:pointer;font-family:inherit}\nbutton:active{background:rgba(255,249,242,.3)}\n.nav{position:sticky;top:10px;z-index:5;display:flex;gap:8px;flex-wrap:wrap;margin:20px 0 16px;background:rgba(255,249,242,.92);backdrop-filter:blur(8px);border:1px solid #EFD2DA;border-radius:999px;padding:6px;box-shadow:0 8px 24px rgba(87,28,51,.10)}\n.nav a{flex:1;text-align:center;border-radius:999px;padding:9px 10px;text-decoration:none;font-size:14px;color:#571C33;white-space:nowrap}\n.nav a.on{background:#571C33;color:#FFF9F2;box-shadow:0 4px 14px rgba(87,28,51,.35)}\n.foot{margin-top:24px;color:#8A6A70;font-size:14px;text-align:center}\n@media(max-width:560px){body{font-size:16px;padding:20px 12px 40px}h1{font-size:32px}.card{padding:20px 18px 24px;border-radius:18px}.nav a{font-size:12.5px;padding:8px 4px}}\n@media print{body{background:#fff}.nav,button{display:none}.brand,h1,.small{color:#571C33}.card{box-shadow:none;border:none}}</style></head>\n<body><div class=\"wrap\">\n<button onclick=\"history.back()\">&larr; Back</button>\n<p class=\"brand\">Souls &middot; Talk - Connect - Belong</p>\n<h1>Refund Policy</h1>\n<p class=\"small\">Last updated: 28 December 2026</p>\n<div class=\"nav\"><a class=\"\" href=\"/terms\">Terms & Conditions</a><a class=\"\" href=\"/privacy\">Privacy Policy</a><a class=\"on\" href=\"/refund\">Refund Policy</a></div>\n<div class=\"card\"><h2>1. Overview</h2><p>This Refund Policy explains when Hearts purchases, call charges and female earnings can or cannot be refunded. It forms part of our Terms &amp; Conditions.</p><h2>2. Call, message and gift charges</h2><ul><li>Hearts are charged only after a call connects. Missed, rejected or unanswered calls are not charged.</li><li>A male user's first call deduction is made after 15 seconds of a connected call and then for each following minute. Calls ending within 15 seconds are not charged.</li><li>Charges for successfully connected calls, sent messages/stickers and successfully sent gifts are <b>non-refundable</b>, except for a verified wrong charge under Section 5.</li></ul><h2>3. Unused Hearts — general refund</h2><p>Unused paid Hearts from a purchase may be refunded to the original payment method if you contact Help &amp; Support within <b>7 days of purchase</b> and the Hearts remain unused. After 7 days, unused paid Hearts normally remain available for use in the app until they expire under Section 4, except for the account-deletion refund in Section 6.</p><h2>4. Hearts expiry — 6 months</h2><p>Paid Hearts must be used within <b>6 months from the date of purchase</b>. Paid Hearts unused after 6 months <b>expire and are forfeited</b> and will not be refunded, except where applicable law requires otherwise. Free, bonus, reward or promotional Hearts may expire sooner as shown in the app or offer details and are not refundable.</p><h2>5. Wrong charge</h2><p>If you believe you were charged for a call that did not connect, or charged twice for the same call, contact Help &amp; Support within 7 days with the date, time and call details. Verified wrong charges will be returned as Hearts or refunded to the original payment method.</p><h2>6. Account deletion — unused paid Hearts refund</h2><p>If you delete your Souls account, any <b>unused paid Hearts</b> remaining in your account will be refunded to the original payment method within <b>7 days (1 week) after your deletion request is approved</b>, subject to all of the following conditions:</p><ul><li>the Hearts were purchased by you through Souls and are still unused and unexpired at the time of deletion approval;</li><li>the refund is made only to the original payment method/account used for purchase;</li><li>free, bonus, promotional, streak, invite, gift or reward Hearts, and female earnings, are not refundable under this section;</li><li>Hearts already used for calls, messages, stickers or gifts, and Hearts that have already expired, are not refundable;</li><li>the account is not suspended or under review for fraud, abuse, fake accounts, chargeback or violation of our Terms; where such a review is pending, the refund may be held until the review is completed;</li><li>identity and purchase verification may be required before the refund is processed.</li></ul><p>Bank and payment-provider processing may take additional time after we initiate the refund.</p><h2>7. Female earnings</h2><p>Earnings credited for completed eligible calls and gifts are not reversed except for fraud, abuse, fake/self calls, chargeback or a verified billing error. Withdrawal is subject to the minimum amount shown in the app (currently ₹50), KYC verification and valid bank details.</p><h2>8. How to request a refund</h2><p>Contact Help &amp; Support in the app or email <a href=\"mailto:altairphotographyofficial@gmail.com\">altairphotographyofficial@gmail.com</a> with your registered email address, purchase date, amount and reason. Please do not share your password, OTP or full card details with anyone.</p></div>\n<p class=\"foot\">Souls &middot; 18+ only &middot; altairphotographyofficial@gmail.com</p>\n</div>\n<script>window.handleBack=function(){history.back();return true};</script>\n</body></html>\n"};
const server=http.createServer((req,res)=>{
 const _chunks=[];let _blen=0;req.on('data',c=>{_blen+=c.length;if(_blen>1048576){req.destroy();return}_chunks.push(c)});req.on('end',async()=>{const body=Buffer.concat(_chunks).toString('utf8');
  if(req.method==='OPTIONS')return send(res,200,{});
  let d={};try{d=JSON.parse(body||'{}')}catch(e){}if(!d||typeof d!=='object'||Array.isArray(d))d={};
  const url=req.url.split('?')[0],me=auth(req);
  try{
  const _authRoutes=['/me','/presence','/profile','/users','/friends','/friends/request','/friends/cancel','/friends/accept','/friends/decline','/notifs','/calllogs','/messages','/messages/unread','/messages/seen','/wallet/txns','/gifts/received','/wallet/recharge','/wallet/withdraw','/gift','/block','/blocks','/unblock','/report','/call/find','/call/cancel','/call/end','/call/charge','/call/pending','/call/signal','/fcm-token','/logout','/delete-account','/verification/submit','/verification/photos'];
  if(!me&&_authRoutes.includes(url))return send(res,401,{error:'Session expired. Please log in again.',session_expired:true});
  if(me&&_authRoutes.includes(url)&&url!=='/logout'){const _meU=await getUser(me);
    if(!_meU)return send(res,401,{error:'Session expired. Please log in again.',session_expired:true});
    if(_meU.account_status==='suspended')return send(res,403,{error:'Your account is suspended by Admin. Please contact Help & Support.',suspended:true,session_expired:true});
    if(_meU.account_status==='deleted')return send(res,403,{error:'This account has been deleted.',deleted:true,session_expired:true});
    if(_meU.account_status==='delete_requested')return send(res,403,{error:'Delete request pending Admin approval.',delete_requested:true,session_expired:true});}
  if(url.startsWith('/admin/')&&url!=='/admin'&&!rateLimit('admin:'+clientIp(req),120,60000))return send(res,429,{error:'Too many requests. Please wait a minute.'});
  if(url==='/souls-logo.png'){res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public, max-age=86400'});return res.end(Buffer.from(SOULS_LOGO_PNG_B64,'base64'))}
  if(url==='/terms'||url==='/privacy'||url==='/refund'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(LEGAL_PAGES[url.slice(1)])}
  if(url==='/health'){let n=pg?(await q('SELECT count(*) c FROM soul_users'))[0].c:db.users.length;
    return send(res,200,{ok:true,app:'Soul',db:pg?'postgresql':'json',users:Number(n),fcm:!!(await getFcmSa()),google:!!(await googleWebClientId()),email:!!(await emailConfig()),email_provider:(await emailConfig()||{}).provider||'',email_from_domain:emailFromDomain(await emailConfig())})}
  if(url==='/google-config'){
    const cid=await googleWebClientId();
    return send(res,200,{configured:!!cid,web_client_id:cid})}
  if(url==='/google-login'){
    if(req.method!=='POST')return send(res,405,{error:'POST only'});
    const g=await verifyGoogleIdToken(d.id_token);
    if(g.error)return send(res,g.status||401,{error:g.error,code:g.code||'google_verify_failed'});
    const users=await authUsers();
    let u=users.find(x=>x.google_sub&&String(x.google_sub)===g.sub)
      ||users.find(x=>String(x.email||'').trim().toLowerCase()===g.email);
    if(u){
      if(u.account_status==='suspended')return send(res,403,{error:'Your account is suspended by Admin. Please contact Help & Support.',suspended:true});
      if(u.account_status==='deleted')return send(res,403,{error:'This account has been deleted.',deleted:true});
    if(u.account_status==='delete_requested')return send(res,403,{error:'Delete request pending Admin approval.',delete_requested:true});
      if(!u.google_sub){u.google_sub=g.sub;await saveUser(u)}
      await logActivity(u.id,'login','Google login');
      return send(res,200,{token:token(u),user:pub(u,true,null,true),google:true})}
    const prof=d.profile||null;
    if(!prof)return send(res,200,{needs_profile:true,google:{name:g.name,email:g.email}});
    prof.name=String(prof.name||g.name||'').trim().slice(0,60);
    prof.phone=normPhone(prof.phone)||null;
    if(prof.name.length<3)return send(res,400,{error:'Enter your name'});
    
    if(!['Male','Female'].includes(prof.gender))return send(res,400,{error:'Select gender'});
    prof.age=parseInt(prof.age,10);
    if(!prof.age||prof.age<18)return send(res,400,{error:'You must be 18 or older'});
    if(prof.dob){const _bd=new Date(prof.dob);if(!isNaN(_bd.getTime())){const _now=new Date();let _da=_now.getFullYear()-_bd.getFullYear();if(_now.getMonth()<_bd.getMonth()||(_now.getMonth()===_bd.getMonth()&&_now.getDate()<_bd.getDate()))_da--;if(_da<18)return send(res,400,{error:'You must be 18 or older'});prof.age=_da}}
    if(prof.age>100)return send(res,400,{error:'Enter a valid age'});
    if(femaleSignupVerificationBlocked(prof.gender,prof.verification,prof.verified))return send(res,403,{error:'Female account verification failed. Please record the voice video and selfie with your own face and voice.',code:'female_verification_failed'});
    const _avOk=v=>/^avatars\/(n[bg]\d{3}\.webp|[bg]\d\d\.jpg)$/.test(String(v||''));
    u={id:newId(),name:prof.name,phone:prof.phone,email:g.email,google_sub:g.sub,
     pass:hashNew(crypto.randomBytes(24).toString('hex')),gender:prof.gender,lang:String(prof.lang||'Tamil').slice(0,40),city:cleanCity(prof.city),bio:'',photo:_avOk(prof.photo)?prof.photo:(_avOk(prof.avatar)?prof.avatar:''),interests:'',age:prof.age,
     dob:prof.dob||((new Date().getFullYear()-prof.age)+'-01-01'),avail:'',coins:50,earn:0,earn_lifetime:0,at:Date.now(),reset_code:'',reset_at:0,
     avatar:_avOk(prof.avatar)?prof.avatar:'',verify_status:verificationDecision(prof.verification,prof.verified,prof.gender).status,voice_score:null,voice_pitch:null,invite_code:'',invited_by:'',free_video_mins:0};
    u.invite_code=makeInviteCode(u);
    if(pg)await q('INSERT INTO soul_users(id,name,phone,pass,gender,lang,bio,coins,earn,at,email,photo,interests,dob,avail,avatar,verify_status,voice_score,voice_pitch,invite_code,invited_by,free_video_mins,age,google_sub,city) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)',
      [u.id,u.name,u.phone,u.pass,u.gender,u.lang,u.bio,u.coins,u.earn,u.at,u.email,u.photo,u.interests,u.dob,u.avail,u.avatar,u.verify_status,u.voice_score,u.voice_pitch,u.invite_code,u.invited_by,u.free_video_mins,u.age,u.google_sub,u.city]);
    else db.users.push(u);
    await saveVerification(u,verificationDecision(prof.verification,prof.verified,prof.gender));
    await logActivity(u.id,'register','Google sign up');
    return send(res,200,{token:token(u),user:pub(u,true,null,true),google:true})}
  if(url==='/auth/check'){
    const users=await authUsers();
    const _cid=String(d.phone||d.email||d.id||'').trim().toLowerCase(),_cp=normPhone(_cid);
    const _byPhone=_cp?users.find(x=>normPhone(x.phone)===_cp):null;
    const _byEmail=_cid.includes('@')?users.find(x=>String(x.email||'').trim().toLowerCase()===_cid):null;
    const u=_byPhone||_byEmail;
    if(!u)return send(res,200,{exists:false,message:'No Souls account found for this '+( _cp?'mobile number':'email')+'.'});
    return send(res,200,{exists:true,field:_byPhone?'phone':'email',account_gender:u.gender||'',has_google:!!u.google_sub,email_masked:maskEmail(u.email),
      message:'Account found. Enter your password to log in.'})}
  if(url==='/register'){
    if(!rateLimit('register:'+clientIp(req),60,3600000))return send(res,429,{error:'Too many sign-up attempts. Please try again later.'});
    const users=await authUsers();
    d.name=String(d.name||'').trim().slice(0,60);d.phone=normPhone(d.phone)||null;d.email=String(d.email||'').trim().toLowerCase();if(d.name.length<3)return send(res,400,{error:'Enter your name'});if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email))return send(res,400,{error:'Enter a valid email address'});if(!d.password||String(d.password).length<6)return send(res,400,{error:'Password minimum 6 characters'});if(!['Male','Female'].includes(d.gender))return send(res,400,{error:'Select gender'});d.age=parseInt(d.age,10);if(!d.age&&d.dob){const _d=new Date(d.dob),_n=new Date();d.age=_n.getFullYear()-_d.getFullYear();if(_n.getMonth()<_d.getMonth()||(_n.getMonth()===_d.getMonth()&&_n.getDate()<_d.getDate()))d.age--}if(d.dob){const _bd=new Date(d.dob);if(isNaN(_bd.getTime()))return send(res,400,{error:'Enter a valid date of birth'});const _now=new Date();let _da=_now.getFullYear()-_bd.getFullYear();if(_now.getMonth()<_bd.getMonth()||(_now.getMonth()===_bd.getMonth()&&_now.getDate()<_bd.getDate()))_da--;if(_da<18)return send(res,400,{error:'You must be 18 or older'});d.age=_da}if(!d.age||d.age<18)return send(res,400,{error:'You must be 18 or older'});if(d.age>100)return send(res,400,{error:'Enter a valid age'});
    const _avOk2=v=>/^avatars\/(n[bg]\d{3}\.webp|[bg]\d\d\.jpg)$/.test(String(v||''));d.avatar=_avOk2(d.avatar)?d.avatar:'';d.photo=_avOk2(d.photo)?d.photo:d.avatar;d.lang=String(d.lang||'Tamil').slice(0,40);d.interests=cleanInterests(d.interests);
    const _phoneOwner=d.phone?users.find(x=>normPhone(x.phone)===d.phone):null;
    if(_phoneOwner)return send(res,409,{error:'This mobile number is already registered. Please log in.',existing:true,existing_field:'phone'});
    const _emailOwner=users.find(x=>d.email&&String(x.email||'').trim().toLowerCase()===d.email);
    if(_emailOwner)return send(res,409,{error:'This email is already registered. Use a different email or log in.',existing:true,existing_field:'email'});
    if(femaleSignupVerificationBlocked(d.gender,d.verification,d.verified))return send(res,403,{error:'Female account verification failed. Please record the voice video and selfie with your own face and voice.',code:'female_verification_failed'});
    const u={id:newId(),name:d.name,phone:d.phone,email:(d.email||'').toLowerCase(),
     pass:hashNew(d.password||''),gender:d.gender||'',lang:d.lang||'Tamil',city:cleanCity(d.city),bio:'',photo:d.photo||'',
     interests:d.interests||'',age:d.age,dob:d.dob||((new Date().getFullYear()-d.age)+'-01-01'),avail:'',coins:50,earn:0,earn_lifetime:0,at:Date.now(),reset_code:'',reset_at:0,avatar:d.avatar||'',verify_status:verificationDecision(d.verification,d.verified,d.gender).status,voice_score:null,voice_pitch:null,invite_code:'',invited_by:'',free_video_mins:0};u.invite_code=makeInviteCode(u);
    if(pg)await q('INSERT INTO soul_users(id,name,phone,pass,gender,lang,bio,coins,earn,at,email,photo,interests,dob,avail,avatar,verify_status,voice_score,voice_pitch,invite_code,invited_by,free_video_mins,age,city) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)',
      [u.id,u.name,u.phone,u.pass,u.gender,u.lang,u.bio,u.coins,u.earn,u.at,u.email,u.photo,u.interests,u.dob,u.avail,u.avatar,u.verify_status,u.voice_score,u.voice_pitch,u.invite_code,u.invited_by,u.free_video_mins,u.age,u.city]);
    else db.users.push(u);
    await saveVerification(u,verificationDecision(d.verification,d.verified,d.gender));
    const invCode=String(d.invite_code||'').trim().toUpperCase();
    if(invCode){const inviter=users.find(x=>(x.invite_code||makeInviteCode(x))===invCode);
      if(inviter&&inviter.id!==u.id&&(!inviter.account_status||inviter.account_status==='active')){u.invited_by=inviter.id;await saveUser(u);
        if(inviter.gender==='Male'){inviter.free_video_mins=Number(inviter.free_video_mins||0)+5;
          const t={id:newId('inv'),user_id:inviter.id,kind:'invite_reward',coins:0,rupees:0,note:'5 min free video call',at:Date.now()};
          if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,t.user_id,t.kind,t.coins,t.rupees,t.note,t.at]);else db.txns.push(t);
          await notify(inviter.id,'🎁 Invite reward: 5 minutes free video call added')}
        else{inviter.earn=Number(inviter.earn||0)+20;inviter.earn_lifetime=Math.max(Number(inviter.earn_lifetime||0),Number(inviter.earn||0)-20)+20;
          const t={id:newId('inv'),user_id:inviter.id,kind:'invite_earning',coins:0,rupees:20,note:'Invite reward',at:Date.now()};
          if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,t.user_id,t.kind,t.coins,t.rupees,t.note,t.at]);else db.txns.push(t);
          await notify(inviter.id,'🎁 Invite reward: ₹20 added to your earnings')}
        await saveUser(inviter)}}
    await logActivity(u.id,'register','New account');
    return send(res,200,{token:token(u),user:pub(u,true,null,true)})}
  if(url==='/login'){if(!rateLimit('login:'+clientIp(req)+':'+String(d.phone||d.email||d.id||'').toLowerCase(),12,600000))return send(res,429,{error:'Too many login attempts. Please wait 10 minutes.'});const users=await authUsers();
    const lid=String(d.phone||d.email||d.id||'').trim().toLowerCase();if(!lid||!d.password)return send(res,400,{error:'Enter email and password'});const _lp=normPhone(lid);
    const _matches=users.filter(x=>(_lp&&normPhone(x.phone)===_lp)||String(x.email||'').trim().toLowerCase()===lid);
    if(!_matches.length)return send(res,404,{error:'Account not found. Please sign up.',notfound:true});
    const u=_matches.find(x=>verifyPass(d.password||'',x.pass));
    if(!u)return send(res,401,{error:'Wrong password. This account already exists — enter your old password, or use Forgot Password'+(_matches.some(x=>x.google_sub)?' / Continue with Google':'')+'.',existing:true,has_google:_matches.some(x=>x.google_sub),email_masked:maskEmail((_matches.find(x=>x.email)||{}).email)});
    if(!String(u.pass).startsWith('s2$')){u.pass=hashNew(d.password||'');await saveUser(u)}
    if(u.account_status==='suspended')return send(res,403,{error:'Your account is suspended by Admin. Please contact Help & Support.',suspended:true});
    if(u.account_status==='deleted')return send(res,403,{error:'This account has been deleted.',deleted:true});
    if(u.account_status==='delete_requested')return send(res,403,{error:'Delete request pending Admin approval.',delete_requested:true});
    await logActivity(u.id,'login','Password login');
    return send(res,200,{token:token(u),user:pub(u,true,null,true)})}
  if(url==='/forgot'){
    if(!rateLimit('forgot:'+clientIp(req)+':'+String(d.email||d.phone||d.id||'').toLowerCase(),10,3600000))return send(res,429,{error:'Too many code requests. Please try again later.'});
    const _matches=await authLookup(d.email||d.phone||d.id||'');
    const u=_matches.find(x=>x.email&&x.account_status!=='deleted'&&x.account_status!=='delete_requested');
    if(!u||!u.email)return send(res,404,{error:'No account found for this email address.'});
    if(u.account_status==='suspended')return send(res,403,{error:'Your account is suspended by Admin. Please contact Help & Support.',suspended:true});
    const _block=await emailBlockReason(u.email);
    if(_block)return send(res,503,{ok:false,emailed:false,email_masked:maskEmail(u.email),expires_minutes:30,
      error:'Code email setup is pending, so the code cannot reach your email yet. Use Continue with Google to log in.',
      code:_block,
      message:'Code email setup is pending, so the code cannot reach your email yet. Use Continue with Google to log in.'});
    const code=String(crypto.randomInt(100000,1000000));
    await setResetCode(u,code,Date.now());
    const _host=String(req.headers.host||'').trim();
    const _base=String(process.env.PUBLIC_BASE_URL||(/^[a-z0-9.-]+(?::\d+)?$/i.test(_host)&&!/^(localhost|127\.)/i.test(_host)?'https://'+_host:'https://soul-backend-6c2b.onbelmo.uk')).replace(/\/+$/,'');
    const sent=await sendEmail(u.email,'Souls password reset code',
      'Souls\nTALK - CONNECT - BELONG\n\nReset your password\n\nHello '+u.name+',\n\nYour Souls password reset code is: '+code+'\n\nEnter this code in Souls Forgot Password. It expires in 30 minutes.\n\nIf you did not ask to reset your password, ignore this email. Never share this code with anyone.\n\n- Souls Team',
      (()=>{try{return resetEmailHtml(u.name,code,_base)}catch(e){console.log('reset email html failed',e.message);return undefined}})());
    const emailed=!!(sent&&sent.ok);if(!emailed)await setResetCode(u,'',0);delete _resetTries[u.id];
    return send(res,emailed?200:503,{ok:emailed,emailed,email_masked:maskEmail(u.email),expires_minutes:30,
      error:emailed?undefined:'Code could not be sent to your email. Please try again later or use Continue with Google.',
      code:emailed?undefined:(sent&&sent.error)||'email_send_failed',
      message:emailed?'Code sent to '+maskEmail(u.email)+'. Check Inbox and Spam.':'Code could not be sent to your email. Please try again later or use Continue with Google.'})}
  if(url==='/reset'){
    const _matches=await authLookup(d.email||d.phone||d.id||'');
    const _code=String(d.code||'').trim();
    const _target=_matches[0];
    if(_target){_resetTries[_target.id]=(_resetTries[_target.id]||0)+1;
      if(_resetTries[_target.id]>5){await setResetCode(_target,'',0);delete _resetTries[_target.id];
        return send(res,429,{error:'Too many wrong codes. Tap Send Code and try again.'})}}
    const u=_matches.find(x=>x.reset_code&&String(x.reset_code)===_code&&Date.now()-Number(x.reset_at)<=30*60000);
    if(!u)return send(res,400,{error:'Code is wrong or expired. Tap Send Code and try again.'});
    delete _resetTries[u.id];
    if(!d.password||String(d.password).length<6)return send(res,400,{error:'Password must be at least 6 characters.'});
    const _np=hashNew(d.password);
    if(pg)await q("UPDATE soul_users SET pass=$1,reset_code='',reset_at=0 WHERE id=$2",[_np,u.id]);
    u.pass=_np;u.reset_code='';u.reset_at=0;
    return send(res,200,{ok:true,message:'Password changed. Please log in.'})}
  if(url==='/logout'&&me){await logActivity(me,'logout','Logout');presenceMem[me]={state:'offline',at:Date.now()};
    waiting.audio=waiting.audio.filter(id=>id!==me);waiting.video=waiting.video.filter(id=>id!==me);delete waitingAt[me];delete pendingCalls[me];
    const u=await getUser(me);if(u){u.presence_state='offline';u.last_seen=Date.now();u.avail='off';await saveUser(u);
     try{if(pg)await q('UPDATE soul_users SET fcm_token=NULL WHERE id=$1',[me]);else u.fcm_token=''}catch(e){}}
    broadcastPresence(me);return send(res,200,{ok:true})}
  if(url==='/delete-account'&&me){const u=await getUser(me);if(!u)return send(res,404,{error:'User not found'});u.account_status='delete_requested';u.avail='off';u.presence_state='offline';presenceMem[me]={state:'offline',at:Date.now()};waiting.audio=waiting.audio.filter(id=>id!==me);waiting.video=waiting.video.filter(id=>id!==me);delete waitingAt[me];delete pendingCalls[me];await saveUser(u);broadcastPresence(me);await logActivity(me,'delete_request','Delete request sent by user');return send(res,200,{ok:true,delete_requested:true})}
  if(url==='/wallet/withdraw'&&me){
    if(_locks['wd:'+me])return send(res,409,{error:'One withdraw request is already pending with Admin. Please wait for approval.'});
    _locks['wd:'+me]=true;
    try{return await handleWithdraw(req,res,d,me)}finally{delete _locks['wd:'+me]}}
  async function handleWithdraw(req,res,d,me){
    const u=await getUser(me);if(!u)return send(res,404,{error:'User not found'});
    if(u.gender!=='Female')return send(res,403,{error:'Withdraw is available for female earnings only'});
    const method=String(d.method||'upi').toLowerCase();
    if(method!=='upi')return send(res,400,{error:'Only UPI withdraw is supported here'});
    const upi=String(d.upi_id||'').trim();
    if(!/^[A-Za-z0-9._-]{2,}@[A-Za-z][A-Za-z0-9.-]{1,}$/.test(upi))return send(res,400,{error:'Enter a valid UPI ID (example: name@okhdfcbank)'});
    if(Math.abs(Number(d.amount||0)*100-Math.round(Number(d.amount||0)*100))>0.001)return send(res,400,{error:'Enter a valid amount'});
    const amount=Math.round(Number(d.amount||0)*100)/100;
    if(!(amount>0))return send(res,400,{error:'Enter the withdrawal amount'});
    if(amount<50)return send(res,400,{error:'Minimum withdraw ₹50'});
    if(amount>Number(u.earn||0))return send(res,400,{error:'Amount is more than available earnings'});
    let pending=[];
    try{if(pg){await q('CREATE TABLE IF NOT EXISTS soul_withdrawals(id TEXT PRIMARY KEY,user_id TEXT,amount NUMERIC,method TEXT,upi_id TEXT,status TEXT,at BIGINT,reviewed_at BIGINT DEFAULT 0)');
      pending=await q("SELECT id FROM soul_withdrawals WHERE user_id=$1 AND status='pending'",[me])}
     else pending=(db.withdrawals||[]).filter(w=>w.user_id===me&&w.status==='pending')}catch(e){}
    if(pending.length)return send(res,409,{error:'One withdraw request is already pending with Admin. Please wait for approval.'});
    const w={id:Date.now()+'w'+Math.random().toString(36).slice(2,8),user_id:String(me),amount,method:'upi',upi_id:upi,status:'pending',at:Date.now(),reviewed_at:0};
    /* Amount reserve: earnings-la irundhu deduct. Admin reject-na refund, paid-na deduct apdiye. */
    u.earn=Math.round((Number(u.earn||0)-amount)*100)/100;await saveUser(u);
    try{if(pg)await q('INSERT INTO soul_withdrawals VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[w.id,w.user_id,w.amount,w.method,w.upi_id,w.status,w.at,0]);
     else db.withdrawals.push(w)}catch(e){u.earn=Math.round((Number(u.earn||0)+amount)*100)/100;await saveUser(u);return send(res,500,{error:'Withdraw request could not be saved. Please try again.'})}
    await logActivity(me,'withdraw','UPI withdraw request Rs.'+amount+' — Admin review pending');
    await notify(me,'Your ₹'+amount.toFixed(2)+' UPI withdraw request was sent to Team. Payment will be sent after approval.');
    return send(res,200,{ok:true,withdrawal:{id:w.id,amount,status:'pending'},earn:Number(u.earn||0)})}
  if(url==='/me'&&me){const u=await getUser(me);if(!u)return send(res,404,{error:'User not found'});
    return send(res,200,{user:pub(u,true,null,true)})}
  if(url==='/presence'&&me){const st=['background','inapp','live','chat','souls','offline'].includes(d.state)?d.state:'inapp';const at=Date.now();
    presenceMem[me]={state:st,at};const u=await getUser(me);if(u){u.presence_state=st;u.last_seen=at;
     if(['auto','online','away','busy'].includes(d.manual_status))u.manual_status=d.manual_status;
     if(['everyone','friends','nobody'].includes(d.presence_privacy))u.presence_privacy=d.presence_privacy;
     if([1,2,5,10].includes(Number(d.away_after_min)))u.away_after_min=Number(d.away_after_min);
     if(pg)await q('UPDATE soul_users SET presence_state=$1,last_seen=$2,manual_status=$3,presence_privacy=$4,away_after_min=$5 WHERE id=$6',[st,at,u.manual_status||'auto',u.presence_privacy||'everyone',Number(u.away_after_min||1),me]);
     else await saveUser(u)}
    broadcastPresence(me);return send(res,200,{ok:true,presence:u?presenceOfUser(u):'offline'})}
  if(url==='/profile'&&me){const u=await getUser(me);
    if(d.name!==undefined){const _n=String(d.name||'').trim().slice(0,60);if(_n.length<3)return send(res,400,{error:'Enter your name'});u.name=_n}if(d.lang!==undefined)u.lang=String(d.lang||'Tamil').slice(0,40);
    if(d.state!==undefined)u.state=cleanCity(d.state);if(d.city!==undefined)u.city=cleanCity(d.city);u.bio=d.bio!==undefined?d.bio:u.bio;u.interests=d.interests!==undefined?cleanInterests(d.interests):u.interests;if(d.cravings!==undefined){const _foods=['pizza','burger','fries','hotdog','sandwich','taco','burrito','sushi','ramen','pasta','salad','soup','steak','chicken','shrimp','dumpling','curry','biryani','dosa','pancakes','waffle','donut','cupcake','cake','cookie','chocolate','candy','lollipop','icecream','sundae','pudding','pie','croissant','pretzel','popcorn','cheese','egg','bacon','avocado','strawberry','mango','banana','apple','grapes','watermelon','pineapple','coffee','bubbletea','juice','milkshake','chocolates','teddy','flowers','perfume','ring','watch','rose','tulip','sunflower','blossom','hibiscus','lotus','peach','cherries','blueberries','kiwi','lemon','orange','pear','coconut','carrot','corn','honey','tea','baguette','lobster','crab','bento','riceball','dango','shavedice','loveletter','ribbon','redheart','sparklingheart','heartgift','heartarrow','moon','star','glowingstar','butterfly','dove','bunny','kitten','puppy','unicorn','crown','handbag','heels','dress','sunglasses','headphones','silverheart','goldheart','diamondheart','platinumheart'];
     const _cr=(Array.isArray(d.cravings)?d.cravings:String(d.cravings||'').split(',')).map(x=>String(x).trim().toLowerCase()).filter((x,i,a)=>x&&a.indexOf(x)===i);
     if(_cr.length>20||_cr.some(x=>!_foods.includes(x)))return send(res,400,{error:'Maximum 20 valid Cravings only'});
     u.cravings=_cr.join(',')}
    if(d.bio!==undefined)u.bio=String(d.bio||'').slice(0,300);if(d.interests!==undefined)u.interests=cleanInterests(d.interests);const _avOk=v=>/^avatars\/(n[bg]\d{3}\.webp|[bg]\d\d\.jpg)$/.test(String(v||''));
    if(d.photos!==undefined){if(!Array.isArray(d.photos)||d.photos.length>1)return send(res,400,{error:'Maximum 1 profile photo only'});
     const _ph=cleanProfilePhotos(d.photos);if(_ph.length!==d.photos.length)return send(res,400,{error:'Photo is too large. Please choose a smaller photo.'});
     const _oldPh=cleanProfilePhotos(u.profile_photos);
     u.profile_photos=JSON.stringify(_ph);
     if(JSON.stringify(_oldPh)!==JSON.stringify(_ph)){
      const _checks=Array.isArray(d.photo_checks)?d.photo_checks.slice(0,1):[];
      u.profile_photo_checks=JSON.stringify(_checks.map(c=>({status:'pending',faces:Number(c&&c.faces)||0,score:Number(c&&c.score)||0,skin:Number(c&&c.skin)||0,match:!!(c&&c.match),match_score:Number(c&&c.match_score)||0,reason:String((c&&c.reason)||'').slice(0,120)})));
      /* v11.92 (Hari): pudhu profile photo eppovum Pending dhaan.
         Verification match auto-approve illa (delay). Admin dashboard
         Profile Photos-la approve pannina dhaan public-la varum.
         Photo maaraama irundha pazhaya approved status apdiye irukkum. */
      u.profile_photo_status=!_ph.length?'':'pending';
     }else if(_ph.length&&Array.isArray(d.photo_checks)){
      /* v11.93: photo adhe dhaan, background face-check result mattum
         update aagum (cat/dog/AI/logo check Admin-ku theriyum).
         Approved status Save Profile-la reset aagaadhu. */
      u.profile_photo_checks=JSON.stringify(d.photo_checks.slice(0,1).map(c=>({status:u.profile_photo_status||'pending',faces:Number(c&&c.faces)||0,score:Number(c&&c.score)||0,skin:Number(c&&c.skin)||0,match:!!(c&&c.match),match_score:Number(c&&c.match_score)||0,reason:String((c&&c.reason)||'').slice(0,120)})));
     }}
    if(d.photo!==undefined&&(_avOk(d.photo)||cleanProfilePhotos([d.photo]).length)){
      if(String(d.photo).startsWith('data:image/')&&cleanProfilePhotos(u.profile_photos)[0]!==d.photo&&u.photo!==d.photo)u.profile_photo_status='pending';
      u.photo=d.photo}
    if(d.avatar!==undefined&&_avOk(d.avatar))u.avatar=d.avatar;if(d.avail!==undefined){if(!['','off','chat','audio','video','audio/video'].includes(String(d.avail).toLowerCase()))return send(res,400,{error:'Invalid availability'});u.avail=String(d.avail).toLowerCase()}if(d.dnd_until!==undefined)u.dnd_until=Math.min(Number(d.dnd_until||0),Date.now()+24*3600000);
    if(['auto','online','away','busy'].includes(d.manual_status))u.manual_status=d.manual_status;
    if(['everyone','friends','nobody'].includes(d.presence_privacy))u.presence_privacy=d.presence_privacy;
    if([1,2,5,10].includes(Number(d.away_after_min)))u.away_after_min=Number(d.away_after_min);
    await saveUser(u);broadcastPresence(me);
    return send(res,200,{ok:true,user:pub(u,true,null,true)})}
  if(url==='/fcm-token'&&me){const t=String(d.token||'').trim();
    const u=await getUser(me);if(!u)return send(res,404,{error:'User not found'});
    if(!t){if(pg)await q('UPDATE soul_users SET fcm_token=$1 WHERE id=$2',['',me]);else u.fcm_token='';return send(res,200,{ok:true,cleared:true})}
    if(t.length<20||t.length>4096)return send(res,400,{error:'invalid fcm token'});
    if(pg){await q('UPDATE soul_users SET fcm_token=$1 WHERE fcm_token=$2 AND id<>$3',['',t,me]);await q('UPDATE soul_users SET fcm_token=$1 WHERE id=$2',[t,me])}
    else{db.users.forEach(x=>{if(x.id!==me&&x.fcm_token===t)x.fcm_token=''});u.fcm_token=t}
    return send(res,200,{ok:true})}
  if(url==='/users'&&me){const meU=await getUser(me);let users=await allUsers();
    users=users.filter(u=>u.id!==me&&u.account_status!=='suspended'&&u.account_status!=='deleted'&&u.account_status!=='delete_requested');
    // opposite gender first, adhula online first (top-50-la online maraiya koodadhu), then newest
    const _rk={};for(const x of users){const _p=presenceOfUser(x);_rk[x.id]=_p==='available'?0:_p==='away'?1:_p==='busy'?2:3}
    users.sort((a,b)=>((b.gender!==meU.gender)-(a.gender!==meU.gender))||(_rk[a.id]-_rk[b.id])||(b.at-a.at));
    const top=users.slice(0,50),out=[];for(const x of top)out.push(pub(x,false,await presenceForViewer(x,me)));
    return send(res,200,{users:out})}
  if(url==='/friends/request'&&me){if(!d.to||String(d.to)===String(me))return send(res,400,{error:'Invalid friend'});const _tu=await getUser(d.to);if(!_tu||_tu.account_status==='suspended'||_tu.account_status==='deleted'||_tu.account_status==='delete_requested')return send(res,404,{error:'Soul account not found'});const _blocked=pg?(await q('SELECT 1 FROM soul_blocks WHERE (a=$1 AND b=$2) OR (a=$2 AND b=$1)',[me,d.to])).length:db.blocks.some(b=>(b.a===me&&b.b===d.to)||(b.a===d.to&&b.b===me));if(_blocked)return send(res,403,{error:'Blocked'});
    if(pg)await q('INSERT INTO soul_friends VALUES($1,$2,$3,$4) ON CONFLICT(a,b) DO NOTHING',[me,d.to,'pending',Date.now()]);
    else if(!db.friends.find(f=>f.a===me&&f.b===d.to))db.friends.push({a:me,b:d.to,status:'pending',at:Date.now()});
    const meU=await getUser(me);const _first=String((meU&&meU.name)||'Soul').trim().split(/\s+/)[0]||'Soul';
    await notify(d.to,_first+' sent you a friend request',{kind:'friend_request',from:me,from_name:_first});
    push(d.to,{type:'friend_request',from:me,from_name:_first});
    return send(res,200,{ok:true})}
  if(url==='/friends/cancel'&&me){
    if(pg)await q("DELETE FROM soul_friends WHERE a=$1 AND b=$2 AND status='pending'",[me,d.to]);
    else db.friends=db.friends.filter(f=>!(f.a===me&&f.b===d.to&&f.status==='pending'));
    return send(res,200,{ok:true})}
  if(url==='/friends/accept'&&me){const _pend=pg?(await q("SELECT 1 FROM soul_friends WHERE a=$1 AND b=$2 AND status='pending'",[d.from,me])).length:db.friends.some(f=>f.a===d.from&&f.b===me&&f.status==='pending');if(!_pend){const _acc=pg?(await q("SELECT 1 FROM soul_friends WHERE a=$1 AND b=$2 AND status='accepted'",[me,d.from])).length:db.friends.some(f=>f.a===me&&f.b===d.from&&f.status==='accepted');return send(res,200,_acc?{ok:true,accepted:true}:{ok:true,stale:true})} /* v11.80: pazhaya request-na error message illa, silent ok; pudhu friendship create aagaadhu */
    if(pg){await q("UPDATE soul_friends SET status='accepted' WHERE a=$1 AND b=$2",[d.from,me]);
      await q('INSERT INTO soul_friends VALUES($1,$2,$3,$4) ON CONFLICT(a,b) DO UPDATE SET status=$3',[me,d.from,'accepted',Date.now()])}
    else{db.friends.forEach(f=>{if(f.a===d.from&&f.b===me)f.status='accepted'});
      if(!db.friends.find(f=>f.a===me&&f.b===d.from))db.friends.push({a:me,b:d.from,status:'accepted',at:Date.now()})}
        /* v12.29 Hari: 'is now your friend' notification venaam */
    return send(res,200,{ok:true})}
  if(url==='/friends/decline'&&me){
    if(pg)await q("DELETE FROM soul_friends WHERE a=$1 AND b=$2 AND status='pending'",[d.from,me]);
    else db.friends=db.friends.filter(f=>!(f.a===d.from&&f.b===me&&f.status==='pending'));
    return send(res,200,{ok:true})}
  if(url==='/friends'&&me){
    let fr=pg?await q('SELECT * FROM soul_friends WHERE a=$1 OR b=$1',[me])
      :db.friends.filter(f=>f.a===me||f.b===me);
    const users=await allUsers();const byId={};for(const u of users)byId[u.id]=pub(u,true,await presenceForViewer(u,me));
    const friends=[],requests=[],sent=[];
    fr.forEach(f=>{const other=f.a===me?f.b:f.a;if(!byId[other])return;
      if(f.status==='accepted'&&f.a===me)friends.push(byId[other]);
      else if(f.status==='pending'&&f.b===me)requests.push(byId[other]);
      else if(f.status==='pending'&&f.a===me)sent.push(byId[other])});
    return send(res,200,{friends,requests,sent})}
  if(url==='/messages/unread'&&me){const reads=d.reads&&typeof d.reads==='object'?d.reads:{};const counts={};
    for(const peer of Object.keys(reads).slice(0,100)){const since=Number(reads[peer]||0);
      if(pg){const r=await q("SELECT count(*) c FROM soul_messages WHERE from_id=$1 AND to_id=$2 AND at>$3 AND text<>'__TYPING__' AND text NOT LIKE '__REACT__%'",[peer,me,since]);counts[peer]=Number(r[0].c||0)}
      else counts[peer]=db.messages.filter(m=>String(m.from_id)===String(peer)&&String(m.to_id)===String(me)&&Number(m.at||0)>since&&m.text!=='__TYPING__'&&!String(m.text||'').startsWith('__REACT__')).length}
    return send(res,200,{counts})}
  if(url==='/blocks'&&me){let ids=pg?(await q('SELECT b FROM soul_blocks WHERE a=$1',[me])).map(r=>r.b):db.blocks.filter(b=>b.a===me).map(b=>b.b);
    const out=[];for(const id of ids){const u=await getUser(id);if(u)out.push(pub(u,false,await presenceForViewer(u,me)))}return send(res,200,{blocks:out})}
  if(url==='/unblock'&&me){if(pg)await q('DELETE FROM soul_blocks WHERE a=$1 AND b=$2',[me,d.to]);else db.blocks=db.blocks.filter(b=>!(b.a===me&&b.b===d.to));return send(res,200,{ok:true})}
  if(url==='/notifs'&&me){
    const _cut=Date.now()-8*3600000;
    if(pg){await q('DELETE FROM soul_notifs WHERE at<$1',[_cut]);await q("DELETE FROM soul_notifs WHERE text LIKE '% Soul joined:%'")}
    else db.notifs=db.notifs.filter(n=>Number(n.at||0)>_cut&&!/ Soul joined:/.test(String(n.text||'')));
    let list=pg?await q('SELECT * FROM soul_notifs WHERE user_id=$1 AND at>$2 ORDER BY at DESC LIMIT 30',[me,_cut])
      :db.notifs.filter(n=>n.user_id===me&&Number(n.at||0)>_cut).reverse().slice(0,30);
    return send(res,200,{notifs:list})}
  if(url==='/calllogs'&&me){
    let list=pg?await q('SELECT * FROM soul_calllogs WHERE a=$1 OR b=$1 ORDER BY at DESC LIMIT 30',[me])
      :db.calllogs.filter(c=>c.a===me||c.b===me).reverse().slice(0,30);
    const users=await allUsers();const byId={};users.forEach(u=>byId[u.id]=u);
    return send(res,200,{logs:list.map(c=>({...c,other_id:c.a===me?c.b:c.a,other_name:(byId[c.a===me?c.b:c.a]||{}).name||'Soul',other_photo:(byId[c.a===me?c.b:c.a]||{}).photo||'',
      missed:c.b===me&&c.status==='missed'}))})}
  if(url==='/wallet/recharge'&&me){
    const packs={25:50,50:100,100:200,200:410,500:1050,1000:2200}; /* Rs.50 = 100 Hearts, bonus packs same % */
    const coins=packs[d.rupees];if(!coins)return send(res,400,{error:'Invalid pack'});
    const u=await getUser(me);u.coins=Number(u.coins)+coins;await saveUser(u);
    const t={id:newId(),user_id:me,kind:'recharge',coins,rupees:d.rupees,note:'demo',at:Date.now()};
    if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,me,t.kind,coins,d.rupees,'demo',t.at]);
    else db.txns.push(t);
    await logActivity(me,'purchase','Heart pack Rs.'+d.rupees+' ('+coins+' Hearts)');
    return send(res,200,{ok:true,coins:u.coins,demo:true})}
  if(url==='/gifts/received'&&me){
    let rows=[];
    if(pg)rows=await q("SELECT m.from_id,m.text,m.at,u.name AS from_name FROM soul_messages m LEFT JOIN soul_users u ON u.id=m.from_id WHERE m.to_id=$1 AND m.text LIKE '__GIFT__%' ORDER BY m.at DESC LIMIT 200",[me]);
    else rows=db.messages.filter(m=>String(m.to_id)===String(me)&&String(m.text||'').startsWith('__GIFT__')).slice(-200).reverse().map(m=>{const sender=db.users.find(u=>String(u.id)===String(m.from_id));return{from_id:m.from_id,text:m.text,at:m.at,from_name:sender?sender.name:'Soul'}});
    const gifts=rows.map(m=>{const parts=String(m.text||'').slice(8).split('|');return{food:String(parts[0]||'').trim().toLowerCase(),price:Number(parts[1]||0),from:m.from_name||'Soul',fromId:m.from_id,at:Number(m.at||0)}}).filter(g=>g.food);
    return send(res,200,{gifts})}
  if(url==='/wallet/txns'&&me){
    let list=pg?await q('SELECT * FROM soul_txns WHERE user_id=$1 ORDER BY at DESC LIMIT 50',[me])
      :db.txns.filter(t=>t.user_id===me).reverse();
    const u=await getUser(me);
    /* Male Transaction-la message deduction kaatanum (Hari): 5 messages = -1 Heart record show aagum. Female filter keela adha remove pannum. */
    /* Female earnings transactions: earned amount mattum, Hearts loss illa */
    if(u&&u.gender!=='Male')list=list.filter(t=>Number(t.rupees||0)>0&&Number(t.coins||0)>=0&&/earn|bonus|reward/i.test(String(t.kind||'')));
    return send(res,200,{txns:list})}
  if(url==='/call/find'&&me){
    const kind=d.kind==='video'?'video':'audio',cost=maleHeartsRate(kind);
    const u=await getUser(me);sweepStaleCalls();
    if(Object.values(calls).some(c=>c.a===me||c.b===me))return send(res,403,{error:'Unavailable',unavailable:true});
    // female souls earn, no coin check for female
    if(u.gender==='Male'&&u.coins<cost&&!(kind==='video'&&Number(u.free_video_mins||0)>0))return send(res,402,{error:'Not enough Hearts. Please recharge ♥'});
    let peer=null;
    if(d.to){peer=d.to;
      if(peer===me)return send(res,400,{error:'Ungalukke call panna mudiyaadhu'});
      const peerU=await getUser(peer);
      if(!peerU)return send(res,404,{error:'Soul account not found'});
      if(peerU.account_status==='suspended'||peerU.account_status==='deleted'||peerU.account_status==='delete_requested')return send(res,403,{error:'Unavailable',unavailable:true});
      if((u.gender==='Male')===(peerU.gender==='Male'))return send(res,403,{error:'Unavailable',unavailable:true});
      if(await isBlockedPair(me,peer))return send(res,403,{error:'Unavailable',unavailable:true});if(Object.values(calls).some(c=>c.a===peer||c.b===peer))return send(res,403,{error:'Unavailable',unavailable:true});
      if(!availAllows(peerU,kind))return send(res,403,{error:'She is unavailable for '+kind+' call right now',unavailable:true});
      if(isBusyUser(peerU))return send(res,403,{error:'Unavailable',unavailable:true});
      if(presenceOfUser(peerU)==='offline'&&!canRingOutside(peerU))return send(res,403,{error:'Unavailable',unavailable:true});
      /* Peer WS ippo illanaalum call reject pannaadha: pendingCalls-la vechu
         avanga app open / WS reconnect / 4-sec poll-la ring pogum (60 sec). */
    } // direct friend call
    else{/* Random same-kind ONLY:
       - Female Go Random Call = searching queue mattum. Male app-ulla summa
         irundha avanukku call/ring POGAADHU. Male Random Audio/Video click
         panni adhe kind queue-la vandha mattum dhaan connect aagum.
       - Male Random Audio = audio queue female; Random Video = video queue
         female. Audio<->Video cross match kedayaadhu. Queue-la illadha
         online/Live yaarukum ring pogaadhu. */
      const all=await allUsers();const byId={};all.forEach(x=>byId[x.id]=x);
      const opp=x=>x&&x.account_status!=='suspended'&&x.account_status!=='deleted'&&x.account_status!=='delete_requested'&&((u.gender==='Male')!==(x.gender==='Male'));
      const _blockedIds=new Set(pg?(await q('SELECT a,b FROM soul_blocks WHERE a=$1 OR b=$1',[me])).map(r=>String(r.a===me?r.b:r.a)):db.blocks.filter(x=>x.a===me||x.b===me).map(x=>String(x.a===me?x.b:x.a)));
      const exclude=new Set((Array.isArray(d.exclude)?d.exclude:[]).slice(-5).map(String));
      /* kind maathina pazhaya kind queue-la irundhu remove */
      const otherKind=kind==='audio'?'video':'audio';
      waiting[otherKind]=waiting[otherKind].filter(id=>id!==me);
      ['audio','video'].forEach(k=>{waiting[k]=waiting[k].filter(id=>Date.now()-(waitingAt[id]||0)<50000&&byId[id]&&!Object.values(calls).some(c=>c.a===id||c.b===id))});
      const idx=waiting[kind].findIndex(id=>id!==me&&!_blockedIds.has(String(id))&&!exclude.has(String(id))&&opp(byId[id])&&availAllows(byId[id],kind)&&['available','away'].includes(presenceOfUser(byId[id]))&&!Object.values(calls).some(c=>c.a===id||c.b===id));
      if(idx>=0)peer=waiting[kind].splice(idx,1)[0];
      /* Queue-la illana yaarukum ring pogaadhu: online/Live ellarukum call
         poga koodadhu. Opposite side adhe kind-la Go Random / Random click
         panni queue-la vandha mattum dhaan match aagum. Illana searching. */}
    if(peer){delete waitingAt[peer];delete waitingAt[me];const callId=newId('c');
      calls[callId]={_id:callId,a:me,b:peer,kind,random:!d.to,started:Date.now(),charged:0,answered:false,lastAlive:Date.now()};
      pendingCalls[peer]={type:'call_matched',callId,peer:me,kind,random:!d.to,initiator:false,from_name:u.name,at:Date.now()};
      const delivered=push(peer,pendingCalls[peer]);
      let fcm=false;const peerU=await getUser(peer);
      if(d.to){/* FCM ring direct call-ku mattum. Random queue match rendu
         perum searching screen-la irupaanga — WS/poll-la direct connect. */
        /* WS socket open-naalum app veliya irukkalaam (WebView background-la
           JS freeze aagum, call screen varadhu). Adhunaala direct call-ku
           eppovum FCM; app ulla irundha native service suppress pannum. */
        fcm=await sendFcmCall(peerU,{type:'incoming_call',callId,peer:me,kind,from_name:u.name,at:pendingCalls[peer].at})}
      broadcastPresence(me);broadcastPresence(peer);
      return send(res,200,{matched:true,callId,peer,kind,initiator:true,ringing:true,delivered,fcm})}
    if(!waiting[kind].includes(me))waiting[kind].push(me);waitingAt[me]=Date.now();
    return send(res,200,{matched:false,waiting:true})}
  if(url==='/call/pending'&&me){const p=pendingCalls[me];return send(res,200,{pending:p&&Date.now()-p.at<60000?p:null})}
  if(url==='/call/cancel'&&me){waiting.audio=waiting.audio.filter(id=>id!==me);
    waiting.video=waiting.video.filter(id=>id!==me);delete waitingAt[me];
    for(const id in calls){const c=calls[id];if(!c.answered&&(c.a===me||c.b===me)){delete calls[id];delete pendingCalls[c.a];delete pendingCalls[c.b];
      await recordMissedCall(c,me);
      const _other=c.a===me?c.b:c.a;push(_other,{type:'call_ended',callId:id});broadcastPresence(c.a);broadcastPresence(c.b);
      try{const _ou=await getUser(_other);await sendFcmCall(_ou,{type:'call_cancelled',callId:id,at:Date.now()},true)}catch(e){}}}
    return send(res,200,{ok:true})}
  if(url==='/call/signal'&&me){const _c=Object.values(calls).find(c=>(c.a===me&&c.b===d.to)||(c.b===me&&c.a===d.to));if(!_c)return send(res,404,{error:'call not found'});_c.lastAlive=Date.now();if(d.kind==='accept'){delete pendingCalls[me];if(_c&&!_c.answered){_c.answered=true;_c.answeredAt=Date.now()}}push(d.to,{type:'call_signal',from:me,kind:d.kind,signal:d.signal});
    return send(res,200,{ok:true})}
  if(url==='/call/charge'&&me){
    const c=calls[d.callId];if(!c)return send(res,404,{error:'call not found'});if(c.a!==me&&c.b!==me)return send(res,403,{error:'not your call'});
    c.lastAlive=Date.now();if(!c.answered){const u0=await getUser(me);return send(res,200,{ok:true,charged:0,coins:u0.coins,earn:Number(u0.earn||0),mins:0,earn_amount:0,answered:false})}
    const settled=await settleCallBilling(c);
    const u=await getUser(me);return send(res,200,{ok:true,charged:settled.due,coins:u.coins,earn:Number(u.earn||0),mins:settled.mins,earn_amount:settled.earnTotal})}
  if(url==='/call/end'&&me){let c=calls[d.callId];
    if(c&&c.a!==me&&c.b!==me)return send(res,403,{error:'not your call'});
    if(!c&&!d.callId){for(const id in calls){const x=calls[id];if(x.a===me||x.b===me){delete calls[id];delete pendingCalls[x.a];delete pendingCalls[x.b];
      if(x.answered){try{await settleCallBilling(x)}catch(e){}
        try{const log={id:newId(),a:x.a,b:x.b,kind:x.kind,status:'completed',at:Date.now(),hearts_deducted:x.charged||0,earn_amount:Number(x.earnPaid||0)};
         if(pg)await q('INSERT INTO soul_calllogs(id,a,b,kind,status,at,hearts_deducted,earn_amount) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[log.id,log.a,log.b,log.kind,log.status,log.at,log.hearts_deducted,log.earn_amount]);else db.calllogs.push(log)}catch(e){}}
      else await recordMissedCall(x,me);
      push(x.a===me?x.b:x.a,{type:'call_ended',callId:id});broadcastPresence(x.a);broadcastPresence(x.b)}}return send(res,200,{ok:true})}
    if(c&&c.answered){try{await settleCallBilling(c)}catch(e){}}
    if(c){if(!c.answered)await recordMissedCall(c,me);
      else{const log={id:newId(),a:c.a,b:c.b,kind:c.kind,status:'completed',at:Date.now(),
        hearts_deducted:c.charged||0,earn_amount:Number(c.earnPaid||0)};
      if(pg)await q('INSERT INTO soul_calllogs(id,a,b,kind,status,at,hearts_deducted,earn_amount) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[log.id,log.a,log.b,log.kind,log.status,log.at,log.hearts_deducted,log.earn_amount]);
      else db.calllogs.push(log)}
      const other=c.a===me?c.b:c.a;
      push(other,{type:'call_ended',callId:d.callId});delete pendingCalls[c.a];delete pendingCalls[c.b];delete calls[d.callId];broadcastPresence(c.a);broadcastPresence(c.b);
      /* Caller cut / decline: maru phone ring udane stop aaga cancel FCM (WS illanaalum) */
      try{const otherU=await getUser(other);
        await sendFcmCall(otherU,{type:'call_cancelled',callId:d.callId,at:Date.now()},true)}catch(e){}}
    return send(res,200,{ok:true})}
  if(url==='/messages/seen'&&me){const at=Date.now(),withId=String(d.with||'');
    if(pg)await q('UPDATE soul_messages SET delivered_at=CASE WHEN COALESCE(delivered_at,0)=0 THEN $1 ELSE delivered_at END,seen_at=$1 WHERE from_id=$2 AND to_id=$3 AND COALESCE(seen_at,0)=0',[at,withId,me]);
    else db.messages.forEach(m=>{if(m.from_id===withId&&m.to_id===me&&!m.seen_at){m.delivered_at=m.delivered_at||at;m.seen_at=at}});
    push(withId,{type:'message_seen',by:me,at});return send(res,200,{ok:true,seen_at:at})}
  if(url==='/messages'&&me&&req.method==='GET'){
    let withId='';try{withId=decodeURIComponent(((req.url.split('with=')[1]||'').split('&')[0]||''))}catch(e){withId=String((req.url.split('with=')[1]||'').split('&')[0]||'')}
    const seen=/[?&]seen=1/.test(req.url),at=Date.now();
    if(pg){await q('UPDATE soul_messages SET delivered_at=CASE WHEN COALESCE(delivered_at,0)=0 THEN $1 ELSE delivered_at END'+(seen?',seen_at=CASE WHEN COALESCE(seen_at,0)=0 THEN $1 ELSE seen_at END':'')+' WHERE from_id=$2 AND to_id=$3',[at,withId,me]);
      if(seen)push(withId,{type:'message_seen',by:me,at});}
    else{let changed=false;db.messages.forEach(m=>{if(m.from_id===withId&&m.to_id===me){if(!m.delivered_at){m.delivered_at=at;changed=true}if(seen&&!m.seen_at){m.seen_at=at;changed=true}}});
      if(seen)push(withId,{type:'message_seen',by:me,at});}
    /* Chat speed: kadaisi 100 messages mattum (loading delay illa) */
    let list=pg?await q('SELECT * FROM (SELECT * FROM soul_messages WHERE (from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1) ORDER BY at DESC LIMIT 100) t ORDER BY at',[me,withId])
      :db.messages.filter(m=>(m.from_id===me&&m.to_id===withId)||(m.from_id===withId&&m.to_id===me)).slice(-100);
    return send(res,200,{messages:list})}
  if(url==='/messages'&&me){
    /* Chat speed: blocked + sender + peer ore time-la parallel fetch */
    const [_blockedRows,sender0,peer0]=await Promise.all([
      pg?q('SELECT 1 FROM soul_blocks WHERE (a=$1 AND b=$2) OR (a=$2 AND b=$1)',[me,d.to]):Promise.resolve(db.blocks.filter(b=>(b.a===me&&b.b===d.to)||(b.a===d.to&&b.b===me))),
      getUser(me),getUser(d.to)]);
    const blocked=pg?_blockedRows.length:_blockedRows.length;
    if(blocked)return send(res,403,{error:'Blocked'});
    const plain=String(d.text||'');
    if(plain.startsWith('__IMG__')||/data:image\//i.test(plain))return send(res,403,{error:'Photo sharing is not allowed in Souls chat.'});
    const isVoice=plain.startsWith('__VOICE__');
    if(isVoice&&!/^__VOICE__\d{1,3}\|data:audio\/(webm|mp4|ogg|mpeg|aac)(;codecs=[a-z0-9,.\-]+)?;base64,[A-Za-z0-9+/=]+$/.test(plain))return send(res,400,{error:'Voice message format is not supported'});
    if(!plain.trim()||plain.length>(isVoice?800000:2000))return send(res,400,{error:'Message is empty or too long'});if(!/^__(TYPING|REACT|GIFT|STICKER)__/.test(plain)&&(/[^@\s]+@[^@\s]+\.[^@\s]+/.test(plain)||/(instagram\.com|facebook\.com|wa\.me|t\.me|telegram\.me|snapchat\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|threads\.net|linkedin\.com)/i.test(plain)||/(^|\s)@[A-Za-z0-9._]{3,30}\b/.test(plain)))return send(res,403,{error:'Contact details share panna mudiyaadhu. Safety-kaaga Souls chat-laye pesunga.'});
    if(!/^__(VOICE|REACT|TYPING)__/.test(plain)){
      const seq=plain.match(/(?:\+?\d[\s().-]?){10,15}/g)||[];
      const words=plain.toLowerCase().replace(/[^a-z\s]/g,' ').split(/\s+/);
      const numWords=new Set(['zero','oh','one','two','three','four','five','six','seven','eight','nine','poojiyam','onnu','rendu','moonru','moonu','naalu','anju','aaru','ezhu','ettu','onbadhu','ombadhu']);
      let run=0,wordPhone=false;
      for(const w of words){run=numWords.has(w)?run+1:0;if(run>=10)wordPhone=true}
      if(wordPhone||seq.some(x=>{const n=x.replace(/\D/g,'');return n.length>=10&&n.length<=15}))
        return send(res,403,{error:'Phone number share panna mudiyaadhu. Safety-kaaga Souls chat-laye pesunga.'});
    }
    if(!sender0||!peer0||String(d.to)===String(me))return send(res,404,{error:'Soul account not found'});
    if(peer0.account_status==='suspended'||peer0.account_status==='deleted'||peer0.account_status==='delete_requested')return send(res,403,{error:'Unavailable'});
    if(plain.startsWith('__GIFT__')){const _gf=plain.slice(8).split('|')[0].trim().toLowerCase();const _since=Date.now()-300000;
      let _giftTxns=0,_giftMsgs=0;
      if(pg){_giftTxns=Number((await q("SELECT count(*) c FROM soul_txns WHERE user_id=$1 AND kind='gift' AND note=$2 AND at>$3",[me,_gf,_since]))[0].c||0);
       _giftMsgs=Number((await q("SELECT count(*) c FROM soul_messages WHERE from_id=$1 AND to_id=$2 AND text LIKE '__GIFT__%' AND at>$3",[me,d.to,_since]))[0].c||0)}
      else{_giftTxns=db.txns.filter(t=>t.user_id===me&&t.kind==='gift'&&t.note===_gf&&Number(t.at)>_since).length;
       _giftMsgs=db.messages.filter(m=>m.from_id===me&&m.to_id===d.to&&String(m.text).startsWith('__GIFT__')&&Number(m.at)>_since).length}
      if(_giftTxns<=_giftMsgs)return send(res,403,{error:'Gift is not valid. Please send the gift again.'})}
    const chargeable=plain.trim()&&!/^__(TYPING|REACT|GIFT)__/.test(plain);
    let coinsAfter=null,chargedMsg=false;
    if(chargeable&&String(sender0.gender||'').toLowerCase()==='male'){
      /* Male: 5 messages = 1 Heart. Message 1-4 count aagum, 5th message-la 1 Heart deduct,
         cycle reset. Chat-la deduction text show panna maatom; top Hearts balance mattum update.
         Typing/reaction/gift-ku charge illa, female-ku charge illa. Sticker/voice-um message count. */
      if(pg){const rows=await q("UPDATE soul_users SET msg_cycle=CASE WHEN COALESCE(msg_cycle,0)+1>=5 THEN 0 ELSE COALESCE(msg_cycle,0)+1 END,coins=CASE WHEN COALESCE(msg_cycle,0)+1>=5 THEN coins-1 ELSE coins END WHERE id=$1 AND lower(gender)='male' AND (COALESCE(msg_cycle,0)+1<5 OR coins>=1) RETURNING coins,msg_cycle",[me]);
        if(!rows.length)return send(res,402,{error:'Not enough Hearts. Buy Hearts first'});
        coinsAfter=Number(rows[0].coins);chargedMsg=Number(rows[0].msg_cycle)===0}
      else{const cyc=Number(sender0.msg_cycle||0)+1;
        if(cyc>=5){if(Number(sender0.coins||0)<1)return send(res,402,{error:'Not enough Hearts. Buy Hearts first'});
          sender0.coins=Number(sender0.coins)-1;sender0.msg_cycle=0;chargedMsg=true}
        else sender0.msg_cycle=cyc;
        coinsAfter=Number(sender0.coins||0)}
      if(chargedMsg){const t={id:Date.now()+'msg'+Math.random().toString(36).slice(2,7),user_id:me,kind:'message',coins:-1,rupees:0.5,note:'5 messages',at:Date.now()};
        try{if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,t.user_id,t.kind,t.coins,t.rupees,t.note,t.at]);else db.txns.push(t)}catch(e){}}
    }
    const m={id:newId(),from_id:me,to_id:d.to,text:d.text,at:Date.now(),delivered_at:0,seen_at:0};
    try{
      if(pg)await q('INSERT INTO soul_messages(id,from_id,to_id,text,at,delivered_at,seen_at) VALUES($1,$2,$3,$4,$5,0,0)',[m.id,m.from_id,m.to_id,m.text,m.at]);
      else db.messages.push(m);
    }catch(e){
      if(coinsAfter!==null){ /* message save fail-na charge/count refund */
        if(pg)await q(chargedMsg?'UPDATE soul_users SET coins=coins+1,msg_cycle=4 WHERE id=$1':'UPDATE soul_users SET msg_cycle=GREATEST(COALESCE(msg_cycle,0)-1,0) WHERE id=$1',[me]).catch(()=>{});
        else{if(chargedMsg){sender0.coins=Number(sender0.coins||0)+1;sender0.msg_cycle=4}
          else sender0.msg_cycle=Math.max(Number(sender0.msg_cycle||0)-1,0)}
      }
      throw e;
    }
    const wsDelivered=push(d.to,{type:'message',message:m});
    if(wsDelivered){m.delivered_at=Date.now();
      if(pg)q('UPDATE soul_messages SET delivered_at=$1 WHERE id=$2',[m.delivered_at,m.id]).catch(()=>{});
      push(me,{type:'message_delivered',id:m.id,by:d.to,at:m.delivered_at})}
    if(!/^__(TYPING|REACT)__/.test(plain)){
      /* Chat speed: FCM background-la pogum, message response wait pannaadhu.
         App ulla native suppress, veliya system tray notification. */
      const prev=plain.indexOf('__GIFT__')===0?'Cravings gift':plain.indexOf('__STICKER__')===0?plain.slice(11):plain.indexOf('__VOICE__')===0?'🎙 Voice message':plain.slice(0,80);
      const fname=String((sender0&&sender0.name)||'Soul').trim().split(/\s+/)[0];
      sendFcmCall(peer0,{type:'new_message',peer:me,open_chat_id:me,from_name:fname,text:prev,at:m.at,ttl:'3600s',notif_title:fname,notif_body:prev})
       .then(ok=>{if(ok&&!m.delivered_at){m.delivered_at=Date.now();
         if(pg)q('UPDATE soul_messages SET delivered_at=$1 WHERE id=$2',[m.delivered_at,m.id]).catch(()=>{});
         push(me,{type:'message_delivered',id:m.id,by:d.to,at:m.delivered_at})}})
       .catch(()=>{})}
    return send(res,200,coinsAfter===null?{message:m}:{message:m,coins:coinsAfter})}
  if(url==='/gift'&&me){const PRICES={pizza:150,burger:120,fries:50,hotdog:60,sandwich:70,taco:80,burrito:90,sushi:300,ramen:180,pasta:160,salad:60,soup:50,steak:1000,chicken:200,shrimp:250,dumpling:100,curry:120,biryani:150,dosa:50,pancakes:70,waffle:80,donut:40,cupcake:50,cake:500,cookie:30,chocolate:40,candy:20,lollipop:20,icecream:50,sundae:80,pudding:60,pie:100,croissant:60,pretzel:40,popcorn:50,cheese:70,egg:40,bacon:90,avocado:80,strawberry:60,mango:70,banana:30,apple:40,grapes:50,watermelon:60,pineapple:70,coffee:40,bubbletea:80,juice:40,milkshake:70,chocolates:300,teddy:500,flowers:250,perfume:750,ring:1000,watch:1000,rose:150,tulip:120,sunflower:120,blossom:100,hibiscus:100,lotus:200,peach:60,cherries:80,blueberries:90,kiwi:70,lemon:30,orange:40,pear:50,coconut:60,carrot:40,corn:50,honey:100,tea:40,baguette:60,lobster:600,crab:500,bento:300,riceball:80,dango:70,shavedice:60,loveletter:150,ribbon:100,redheart:100,sparklingheart:200,heartgift:300,heartarrow:250,moon:200,star:150,glowingstar:250,butterfly:150,dove:200,bunny:300,kitten:300,puppy:300,unicorn:500,crown:1500,handbag:1000,heels:800,dress:1000,sunglasses:600,headphones:800,silverheart:500,goldheart:1000,diamondheart:2000,platinumheart:5000};const u=await getUser(me);if(!u||u.gender!=='Male')return send(res,403,{error:'Gifts are sent from the male side'});
    const foodId=String(d.food||'').split(',')[0].trim().toLowerCase();
    if(d.to==='__cravings_gift_box__'){const items=String(d.food||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
      if(!items.length||items.length>20||items.some(x=>!PRICES[x]))return send(res,400,{error:'Invalid Gift Box foods'});
      const total=items.reduce((a,x)=>a+PRICES[x],0);
      if(pg){const rows=await q('UPDATE soul_users SET coins=coins-$1 WHERE id=$2 AND coins>=$1 RETURNING coins',[total,me]);if(!rows.length)return send(res,402,{error:'Not enough Hearts. Please recharge'});u.coins=Number(rows[0].coins)}
      else{if(Number(u.coins||0)<total)return send(res,402,{error:'Not enough Hearts. Please recharge'});u.coins=Number(u.coins)-total}
      const t={id:Date.now()+'gb',user_id:me,kind:'gift_box',coins:-total,rupees:total*0.5,note:items.join(','),at:Date.now()};
      if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,t.user_id,t.kind,t.coins,t.rupees,t.note,t.at]);else db.txns.push(t);
      return send(res,200,{ok:true,coins:u.coins})}
    if(!PRICES[foodId])return send(res,400,{error:'Invalid gift'});
    const price=PRICES[foodId],stock=!!d.stock,to=await getUser(d.to);
    if(!to||String(d.to)===String(me)||to.gender==='Male')return send(res,404,{error:'Soul account not found'});
    if(to.account_status==='suspended'||to.account_status==='deleted'||to.account_status==='delete_requested')return send(res,403,{error:'Unavailable'});
    if(await isBlockedPair(me,d.to))return send(res,403,{error:'Blocked'});
    if(stock){/* Gift Box stock server ledger-la irundhu verify: vaangina count - stock-la anuppina count */
      let _bought=0,_sentStock=0;
      if(pg){const _rows=await q("SELECT kind,note,coins FROM soul_txns WHERE user_id=$1 AND kind IN ('gift_box','gift')",[me]);
       _rows.forEach(t=>{if(t.kind==='gift_box')_bought+=String(t.note||'').split(',').filter(x=>x.trim()===foodId).length;
        else if(Number(t.coins||0)===0&&t.note===foodId)_sentStock++})}
      else db.txns.filter(t=>t.user_id===me).forEach(t=>{if(t.kind==='gift_box')_bought+=String(t.note||'').split(',').filter(x=>x.trim()===foodId).length;
        else if(t.kind==='gift'&&Number(t.coins||0)===0&&t.note===foodId)_sentStock++});
      if(_bought-_sentStock<1)return send(res,403,{error:'This gift is not in your Cravings Gift Box'})}
    else{if(pg){const rows=await q('UPDATE soul_users SET coins=coins-$1 WHERE id=$2 AND coins>=$1 RETURNING coins',[price,me]);if(!rows.length)return send(res,402,{error:'Not enough Hearts. Please recharge'});u.coins=Number(rows[0].coins)}
      else{if(Number(u.coins||0)<price)return send(res,402,{error:'Not enough Hearts. Please recharge'});u.coins=Number(u.coins)-price}}
    const earnAmt=Number((price*0.15).toFixed(2)); /* gift split: female 30%, company 70%; 2 Hearts = Rs.1, so female Rs. = price/2*0.30 */
    if(pg){const _er=await q('UPDATE soul_users SET earn=COALESCE(earn,0)+$1,earn_lifetime=GREATEST(COALESCE(earn_lifetime,0),COALESCE(earn,0))+$1 WHERE id=$2 RETURNING earn,earn_lifetime',[earnAmt,to.id]);to.earn=Number(_er[0].earn);to.earn_lifetime=Number(_er[0].earn_lifetime)}
    else{to.earn=Number(to.earn||0)+earnAmt;to.earn_lifetime=Math.max(Number(to.earn_lifetime||0),Number(to.earn||0)-earnAmt)+earnAmt}
    to.gift_count=Number(to.gift_count||0)+1;to.gift_value=Number(to.gift_value||0)+price;to.cravings=''; /* Gift vandha My Cravings reset */
    u.gift_sent_count=Number(u.gift_sent_count||0)+1;u.gift_sent_value=Number(u.gift_sent_value||0)+price;
    if(pg){await q("UPDATE soul_users SET gift_count=COALESCE(gift_count,0)+1,gift_value=COALESCE(gift_value,0)+$1,cravings='' WHERE id=$2",[price,to.id]);await q('UPDATE soul_users SET gift_sent_count=COALESCE(gift_sent_count,0)+1,gift_sent_value=COALESCE(gift_sent_value,0)+$1 WHERE id=$2',[price,me])}
    const t={id:Date.now()+'g'+Math.random().toString(36).slice(2,6),user_id:me,kind:'gift',coins:stock?0:-price,rupees:price*0.5,note:foodId,at:Date.now()};
    const et={id:t.id+'e',user_id:to.id,kind:'gift_earning',coins:0,rupees:earnAmt,note:foodId,at:Date.now()};
    if(pg){await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,t.user_id,t.kind,t.coins,t.rupees,t.note,t.at]);await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[et.id,et.user_id,et.kind,et.coins,et.rupees,et.note,et.at])}
    else{db.txns.push(t,et)}
    const _gFirst=String(u.name||'Soul').trim().split(/\s+/)[0]||'Soul';
    const _FOOD_TXT={pizza:'Pizza 🍕',burger:'Burger 🍔',fries:'Fries 🍟',hotdog:'Hot Dog 🌭',sandwich:'Sandwich 🥪',taco:'Taco 🌮',burrito:'Burrito 🌯',sushi:'Sushi 🍣',ramen:'Ramen 🍜',pasta:'Pasta 🍝',salad:'Salad 🥗',soup:'Soup 🍲',steak:'Steak 🥩',chicken:'Chicken 🍗',shrimp:'Shrimp 🍤',dumpling:'Dumpling 🥟',curry:'Curry 🍛',biryani:'Biryani 🍚',dosa:'Dosa 🫓',pancakes:'Pancakes 🥞',waffle:'Waffle 🧇',donut:'Donut 🍩',cupcake:'Cupcake 🧁',cake:'Cake 🎂',cookie:'Cookie 🍪',chocolate:'Chocolate 🍫',candy:'Candy 🍬',lollipop:'Lollipop 🍭',icecream:'Ice Cream 🍦',sundae:'Sundae 🍨',pudding:'Pudding 🍮',pie:'Pie 🥧',croissant:'Croissant 🥐',pretzel:'Pretzel 🥨',popcorn:'Popcorn 🍿',cheese:'Cheese 🧀',egg:'Egg 🍳',bacon:'Bacon 🥓',avocado:'Avocado 🥑',strawberry:'Strawberry 🍓',mango:'Mango 🥭',banana:'Banana 🍌',apple:'Apple 🍎',grapes:'Grapes 🍇',watermelon:'Melon 🍉',pineapple:'Pineapple 🍍',coffee:'Coffee ☕',bubbletea:'Bubble Tea 🧋',juice:'Juice 🧃',milkshake:'Milkshake 🥤',chocolates:'Chocolates 🍫',teddy:'Teddy Bear 🧸',flowers:'Flowers 💐',perfume:'Perfume 🧴',ring:'Ring 💍',watch:'Watch ⌚',rose:'Rose 🌹',tulip:'Tulip 🌷',sunflower:'Sunflower 🌻',blossom:'Blossom 🌸',hibiscus:'Hibiscus 🌺',lotus:'Lotus 🪷',peach:'Peach 🍑',cherries:'Cherries 🍒',blueberries:'Blueberries 🫐',kiwi:'Kiwi 🥝',lemon:'Lemon 🍋',orange:'Orange 🍊',pear:'Pear 🍐',coconut:'Coconut 🥥',carrot:'Carrot 🥕',corn:'Corn 🌽',honey:'Honey 🍯',tea:'Tea 🍵',baguette:'Baguette 🥖',lobster:'Lobster 🦞',crab:'Crab 🦀',bento:'Bento Box 🍱',riceball:'Rice Ball 🍙',dango:'Dango 🍡',shavedice:'Shaved Ice 🍧',loveletter:'Love Letter 💌',ribbon:'Ribbon 🎀',redheart:'Red Heart ❤️',sparklingheart:'Sparkling Heart 💖',heartgift:'Heart Gift 💝',heartarrow:'Heart Arrow 💘',moon:'Moon 🌙',star:'Star ⭐',glowingstar:'Glowing Star 🌟',butterfly:'Butterfly 🦋',dove:'Dove 🕊️',bunny:'Bunny 🐰',kitten:'Kitten 🐱',puppy:'Puppy 🐶',unicorn:'Unicorn 🦄',crown:'Crown 👑',handbag:'Handbag 👜',heels:'Heels 👠',dress:'Dress 👗',sunglasses:'Sunglasses 🕶️',headphones:'Headphones 🎧',silverheart:'Silver Heart 🩶',goldheart:'Gold Heart 💛',diamondheart:'Diamond Heart 💎',platinumheart:'Platinum Heart 🤍'};
    push(d.to,{type:'gift',from:me,from_name:_gFirst,coins:price,food:foodId,cravings_reset:true});
    await notify(d.to,_gFirst+' sent you '+(_FOOD_TXT[foodId]||foodId),{kind:'gift',from:me,from_name:_gFirst,food:foodId});
    return send(res,200,{ok:true,coins:u.coins,earn:earnAmt})}
  if(url==='/block'&&me){if(!d.to||String(d.to)===String(me)||!(await getUser(d.to)))return send(res,400,{error:'Invalid user'});
    for(const id in calls){const c=calls[id];if(!c.answered&&((c.a===me&&c.b===d.to)||(c.b===me&&c.a===d.to))){delete calls[id];delete pendingCalls[c.a];delete pendingCalls[c.b];push(d.to,{type:'call_ended',callId:id})}}
    if(pg){await q('INSERT INTO soul_blocks VALUES($1,$2) ON CONFLICT DO NOTHING',[me,d.to]);await q('DELETE FROM soul_friends WHERE (a=$1 AND b=$2) OR (a=$2 AND b=$1)',[me,d.to])}
    else{if(!db.blocks.some(b=>b.a===me&&b.b===d.to))db.blocks.push({a:me,b:d.to});db.friends=db.friends.filter(f=>!((f.a===me&&f.b===d.to)||(f.a===d.to&&f.b===me)))}
    return send(res,200,{ok:true})}
  if(url==='/report'&&me){
    const about=String(d.about||'');if(!about||about===me)return send(res,400,{error:'Invalid report'});
    const target=await getUser(about);if(!target)return send(res,404,{error:'User not found'});
    let already=false,count=0;
    if(pg){already=(await q('SELECT 1 FROM soul_reports WHERE from_id=$1 AND about=$2',[me,about])).length>0;
      if(!already)await q('INSERT INTO soul_reports VALUES($1,$2,$3,$4,$5)',[Date.now()+'-'+me,me,about,String(d.reason||'').slice(0,500),Date.now()]);
      count=Number((await q('SELECT count(DISTINCT from_id) c FROM soul_reports WHERE about=$1',[about]))[0].c)}
    else{already=db.reports.some(r=>r.from_id===me&&r.about===about);
      if(!already)db.reports.push({id:Date.now()+'',from_id:me,about,reason:String(d.reason||'').slice(0,500),at:Date.now()});
      count=new Set(db.reports.filter(r=>r.about===about).map(r=>r.from_id)).size}
    /* Report/Block automatic-a account delete/suspend pannaadhu.
       Report Admin dashboard-ku pogum; Admin review panni delete/suspend/restore
       panna mattum dhaan action nadakkum. */
    await logActivity(about,'report','Report received ('+count+' unique) — Admin review pending');
    return send(res,200,{ok:true,already,report_count:count,suspended:false,admin_review:true})}
  if(url==='/me'&&me){const u=await getUser(me);if(!u)return send(res,404,{error:'not found'});return send(res,200,{user:pub(u,true,null,true)})}
  /* v11.59: own verification photos mattum, profile selfie match check-ku.
     Login panna user-oda sondha selfie+frame dhaan varum, vera yarudhum illa. */
  if(url==='/verification/photos'&&me){
    if(!rateLimit('verphotos:'+me,30,60000))return send(res,429,{error:'Too many requests. Please wait a minute.'});
    const _vs=(await allVerifications()).filter(v=>String(v.user_id)===String(me)&&(v.selfie||v.frame));
    const _v=_vs[0]||null;
    return send(res,200,{ok:true,selfie:_v?(_v.selfie||''):'',frame:_v?(_v.frame||''):'',status:_v?(_v.status||''):''})}
  if(url==='/verification/submit'&&me){const u=await getUser(me);if(!u)return send(res,404,{error:'User not found'});
    const ver=verificationDecision(d.verification||d,false,u.gender);
    if(u.verify_status==='approved'&&ver.status!=='approved'){return send(res,200,{ok:true,verify_status:'approved',verified:true,user:pub(u,true,null,true)})}
    u.verify_status=ver.status;await saveUser(u);await saveVerification(u,ver);
    await logActivity(u.id,'verification',ver.status==='approved'?'Auto verified':'Verification sent to Admin');
    return send(res,200,{ok:true,verify_status:u.verify_status,verified:u.verify_status==='approved',user:pub(u,true,null,true)})}
  if(url==='/admin/google-config'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    if(req.method!=='POST')return send(res,405,{error:'POST only'});
    if(!pg)return send(res,503,{error:'Database unavailable'});
    const cid=String(d.web_client_id||d.client_id||d.value||'').trim();
    if(!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(cid))return send(res,400,{error:'invalid Google web client ID'});
    await q('CREATE TABLE IF NOT EXISTS soul_config(key TEXT PRIMARY KEY,value TEXT,updated_at BIGINT)');
    await q("INSERT INTO soul_config(key,value,updated_at) VALUES('google_web_client_id',$1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=EXCLUDED.updated_at",[cid,Date.now()]);
    _googleClientId=cid;
    return send(res,200,{ok:true,google:true})}
  if(url==='/admin/email-config'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    if(req.method!=='POST')return send(res,405,{error:'POST only'});
    if(!pg)return send(res,503,{error:'Database unavailable'});
    const cfg={provider:String(d.provider||'brevo').toLowerCase(),api_key:String(d.api_key||'').trim(),
      from:String(d.from||'').trim(),from_name:String(d.from_name||'Souls').slice(0,60)};
    if(!['brevo','resend'].includes(cfg.provider)||cfg.api_key.length<10||!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(cfg.from.replace(/.*<|>.*/g,'').trim()))
      return send(res,400,{error:'Invalid email config: provider, API key and verified sender email are required'});
    await q('CREATE TABLE IF NOT EXISTS soul_config(key TEXT PRIMARY KEY,value TEXT,updated_at BIGINT)');
    await q("INSERT INTO soul_config(key,value,updated_at) VALUES('email_config',$1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=EXCLUDED.updated_at",[JSON.stringify(cfg),Date.now()]);
    _emailCfg=cfg;
    return send(res,200,{ok:true,email:true,email_provider:cfg.provider,email_from_domain:emailFromDomain(cfg)})}
  if(url==='/admin/fcm-config'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    if(req.method!=='POST')return send(res,405,{error:'POST only'});
    if(!pg)return send(res,503,{error:'Database unavailable'});
    const sa=parseSa(d.serviceAccount||d.firebase_service_account||d.value||'');
    if(!sa)return send(res,400,{error:'invalid service account JSON'});
    await q('CREATE TABLE IF NOT EXISTS soul_config(key TEXT PRIMARY KEY,value TEXT,updated_at BIGINT)');
    await q("INSERT INTO soul_config(key,value,updated_at) VALUES('firebase_service_account',$1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=EXCLUDED.updated_at",[JSON.stringify(sa),Date.now()]);
    _fcmSa=sa;_fcmAccess={token:'',exp:0};
    return send(res,200,{ok:true,fcm:true,project_id:sa.project_id})}
  if(url==='/admin/verify'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    const u=await getUser(d.id);if(!u)return send(res,404,{error:'User not found'});
    if(!['approve','reject'].includes(d.action))return send(res,400,{error:'invalid action'});
    u.verify_status=d.action==='approve'?'approved':'rejected';await saveUser(u);
    try{if(pg)await q('UPDATE soul_verifications SET status=$1,reviewed_at=$2 WHERE user_id=$3 AND status=$4',[u.verify_status,Date.now(),u.id,'pending']);
     else db.verifications.forEach(v=>{if(v.user_id===u.id&&v.status==='pending'){v.status=u.verify_status;v.reviewed_at=Date.now()}})}catch(e){}
    await logActivity(u.id,'verification','Admin '+u.verify_status);
    await notify(u.id,u.verify_status==='approved'?'✓ You are now Verified on Souls!':'Souls verification was not approved. Please try verification again from Profile.');
    return send(res,200,{ok:true,verify_status:u.verify_status})}
  if(url==='/admin/photo-review'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    const u=await getUser(d.id);if(!u)return send(res,404,{error:'User not found'});
    if(d.action==='approve'){u.profile_photo_status='approved';const _ap=cleanProfilePhotos(u.profile_photos);if(_ap.length)u.photo=_ap[0];
     /* v11.93 (Hari): Admin verification photo-oda compare panni manually
        approve pannina dhaan Verified badge. Approve = badge grant. */
     u.verify_status='approved';
     try{if(pg)await q('UPDATE soul_verifications SET status=$1,reviewed_at=$2 WHERE user_id=$3 AND status=$4',['approved',Date.now(),u.id,'pending']);
      else db.verifications.forEach(v=>{if(v.user_id===u.id&&v.status==='pending'){v.status='approved';v.reviewed_at=Date.now()}})}catch(e){}}
    else if(d.action==='reject'){u.profile_photo_status='rejected';u.profile_photos='[]';if(String(u.photo||'').startsWith('data:image/'))u.photo=u.avatar||''}
    else return send(res,400,{error:'invalid action'});
    await saveUser(u);await logActivity(u.id,'photo_review','Admin profile photo '+u.profile_photo_status);
    await notify(u.id,u.profile_photo_status==='approved'?'✓ Your profile photo was approved. You are now Verified on Souls!':'Your profile photo was not approved. Please upload a clear real face photo.');
    return send(res,200,{ok:true,photo_status:u.profile_photo_status,verify_status:u.verify_status})}
  if(url==='/admin/withdraw'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    let w=null;
    try{if(pg){await q('CREATE TABLE IF NOT EXISTS soul_withdrawals(id TEXT PRIMARY KEY,user_id TEXT,amount NUMERIC,method TEXT,upi_id TEXT,status TEXT,at BIGINT,reviewed_at BIGINT DEFAULT 0)');
      w=(await q('SELECT * FROM soul_withdrawals WHERE id=$1',[d.id]))[0]}
     else w=(db.withdrawals||[]).find(x=>x.id===d.id)}catch(e){}
    if(!w)return send(res,404,{error:'Withdraw request not found'});
    if(w.status!=='pending')return send(res,409,{error:'Already '+w.status});
    const u=await getUser(w.user_id);const amount=Number(w.amount||0);
    if(!['paid','reject'].includes(d.action))return send(res,400,{error:'invalid action'});
    w.status=d.action==='paid'?'paid':'rejected';w.reviewed_at=Date.now();
    if(pg){const _up=await q("UPDATE soul_withdrawals SET status=$1,reviewed_at=$2 WHERE id=$3 AND status='pending' RETURNING id",[w.status,w.reviewed_at,w.id]);
      if(!_up.length)return send(res,409,{error:'Already processed'})}
    if(w.status==='rejected'&&u){if(pg){await q('UPDATE soul_users SET earn=COALESCE(earn,0)+$1 WHERE id=$2',[amount,u.id])}
      else u.earn=Math.round((Number(u.earn||0)+amount)*100)/100}
    if(u)await notify(u.id,w.status==='paid'?'Your ₹'+amount.toFixed(2)+' withdraw payment was sent to your UPI ID.':'Your ₹'+amount.toFixed(2)+' withdraw request was rejected by Team. Amount returned to your earnings.');
    await logActivity(w.user_id,'withdraw','Admin '+w.status+' UPI withdraw Rs.'+amount);
    return send(res,200,{ok:true,status:w.status})}
  if(url==='/admin/account'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    const u=await getUser(d.id);if(!u)return send(res,404,{error:'User not found'});
    if(d.action==='delete'||d.action==='approve-delete'){await hardDeleteUser(u.id);return send(res,200,{ok:true,deleted:true})}
    else if(d.action==='reject-delete'){u.account_status='active';await saveUser(u);await notify(u.id,'Your delete request was rejected by Admin. Your account is active.');return send(res,200,{ok:true,account_status:'active'})}
    else if(d.action==='restore'){u.account_status='active';
      if(pg)await q('DELETE FROM soul_reports WHERE about=$1',[u.id]);else db.reports=db.reports.filter(r=>r.about!==u.id);
      await notify(u.id,'Your Souls account has been restored. Welcome back!')}
    else if(d.action==='suspend'){u.account_status='suspended';u.avail='off'}
    else return send(res,400,{error:'invalid action'});
    await saveUser(u);return send(res,200,{ok:true,account_status:u.account_status})}
  if(url==='/admin/accounts'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    const ids=Array.isArray(d.ids)?d.ids.slice(0,500):[];let done=0;
    for(const id of ids){const u=await getUser(id);if(!u)continue;
      if(d.action==='delete'){await hardDeleteUser(u.id);done++;continue}
      else if(d.action==='restore'){u.account_status='active';if(pg)await q('DELETE FROM soul_reports WHERE about=$1',[u.id]);else db.reports=db.reports.filter(r=>r.about!==u.id)}
      else return send(res,400,{error:'invalid action'});
      await saveUser(u);done++}
    return send(res,200,{ok:true,done})}
  if(url==='/admin/add-hearts'){
    if(!adminAuthorized(req))return send(res,403,{error:'wrong key'});
    const u=await getUser(d.id);if(!u)return send(res,404,{error:'User not found'});
    const coins=parseInt(d.coins,10);if(!coins||coins<1||coins>100000)return send(res,400,{error:'Enter Hearts between 1 and 100000'});u.coins=Number(u.coins||0)+coins;await saveUser(u);
    await logActivity(u.id,'purchase','Admin added '+coins+' Hearts');
    return send(res,200,{ok:true,coins:u.coins})}
  if(url==='/admin/data'){
    if(!adminAuthorized(req))
      return send(res,403,{error:'wrong key'});
    const users=await allUsers();
    let revenue=0;const txns=pg?await q("SELECT COALESCE(sum(rupees),0) s FROM soul_txns WHERE kind='recharge'")
      :[{s:db.txns.filter(t=>t.kind==='recharge').reduce((a,t)=>a+Number(t.rupees),0)}];
    revenue=txns[0].s;
    const _byId={};users.forEach(u=>_byId[u.id]=u);
    let activity=[];try{activity=pg?await q('SELECT * FROM soul_activity ORDER BY at DESC LIMIT 300'):[...db.activity].sort((a,b)=>b.at-a.at).slice(0,300)}catch(e){}
    activity=activity.map(a=>({type:a.type,detail:a.detail,at:Number(a.at),name:(_byId[a.user_id]||{}).name||a.user_id,gender:(_byId[a.user_id]||{}).gender||''}));
    let purchases=[];try{purchases=pg?await q("SELECT * FROM soul_txns WHERE kind='recharge' ORDER BY at DESC LIMIT 100"):db.txns.filter(t=>t.kind==='recharge').slice(-100).reverse()}catch(e){}
    purchases=purchases.map(t=>({name:(_byId[t.user_id]||{}).name||t.user_id,gender:(_byId[t.user_id]||{}).gender||'',rupees:Number(t.rupees||0),coins:Number(t.coins||0),at:Number(t.at),note:t.note||''}));
    const _ist=Date.now()+19800000,_dayStart=Math.floor(_ist/86400000)*86400000-19800000;
    const _today=t=>activity.filter(a=>a.type===t&&a.at>=_dayStart).length;
    return send(res,200,{activity,purchases,counts:{users:users.length,revenue,online:users.filter(u=>['available','away'].includes(presenceOfUser(u))).length,today_logins:_today('login'),today_logouts:_today('logout'),today_registers:_today('register'),today_purchases:purchases.filter(t=>t.at>=_dayStart).length,
      male:users.filter(u=>u.gender==='Male').length,
      female:users.filter(u=>u.gender==='Female').length},
      pending:users.filter(u=>u.verify_status==='pending').length,
      verifications:await (async()=>{const rows=await allVerifications();const byId={};users.forEach(u=>byId[u.id]=u);
        const seen={};const out=[];
        for(const r of rows){if(seen[r.user_id])continue;seen[r.user_id]=1;const u=byId[r.user_id]||{};
         out.push({id:r.id,user_id:r.user_id,name:u.name||r.user_id,phone:u.phone||'',email:u.email||'',gender:u.gender||'',lang:r.lang||u.lang||'',age:u.id?ageOfUser(u):0,selfie:r.selfie||'',frame:r.frame||'',status:u.verify_status||r.status,record_status:r.status,reason:r.reason||'',seconds:Number(r.seconds||0),at:Number(r.at||0),joined:Number(u.at||0)})}
        users.filter(u=>u.verify_status==='pending'&&!seen[u.id]).forEach(u=>out.push({id:'',user_id:u.id,name:u.name,phone:u.phone,email:u.email||'',gender:u.gender,lang:u.lang||'',age:ageOfUser(u),selfie:'',frame:'',status:'pending',record_status:'pending',reason:'verification photos not received',seconds:0,at:Number(u.at||0),joined:Number(u.at||0)}));
        return out.sort((a,b)=>((a.status==='pending'?0:1)-(b.status==='pending'?0:1))||b.at-a.at).slice(0,100)})(),
      withdrawals:await (async()=>{let rows=[];try{if(pg){await q('CREATE TABLE IF NOT EXISTS soul_withdrawals(id TEXT PRIMARY KEY,user_id TEXT,amount NUMERIC,method TEXT,upi_id TEXT,status TEXT,at BIGINT,reviewed_at BIGINT DEFAULT 0)');
        rows=await q('SELECT * FROM soul_withdrawals ORDER BY at DESC LIMIT 200')}else rows=[...(db.withdrawals||[])].sort((a,b)=>b.at-a.at)}catch(e){}
        const byId={};users.forEach(u=>byId[u.id]=u);
        return rows.map(w=>({id:w.id,user_id:w.user_id,name:(byId[w.user_id]||{}).name||w.user_id,phone:(byId[w.user_id]||{}).phone||'',amount:Number(w.amount||0),method:w.method||'upi',upi_id:w.upi_id||'',status:w.status||'pending',at:Number(w.at||0),reviewed_at:Number(w.reviewed_at||0)}))})(),
      photo_reviews:await (async()=>{const rows=await allVerifications();const verBy={};
        for(const r of rows){if(!verBy[r.user_id])verBy[r.user_id]=r}
        return users.filter(u=>cleanProfilePhotos(u.profile_photos).length).map(u=>({id:u.id,name:u.name,phone:u.phone,email:u.email||'',gender:u.gender,photos:cleanProfilePhotos(u.profile_photos),status:u.profile_photo_status||'pending',verify_status:u.verify_status||'pending',ver_selfie:(verBy[u.id]||{}).selfie||'',ver_frame:(verBy[u.id]||{}).frame||'',checks:(()=>{try{return JSON.parse(u.profile_photo_checks||'[]')}catch(e){return[]}})()})).sort((a,b)=>((a.status==='pending'?0:1)-(b.status==='pending'?0:1)))})(),
      delete_requests:users.filter(u=>u.account_status==='delete_requested').map(u=>({id:u.id,name:u.name,phone:u.phone,email:u.email,gender:u.gender,joined:Number(u.at||0),last_seen:presenceSource(u).at})),
      reports:await (async()=>{let rows=pg?await q('SELECT * FROM soul_reports ORDER BY at DESC LIMIT 200'): [...db.reports].sort((a,b)=>b.at-a.at);
        const byId={};users.forEach(u=>byId[u.id]=u.name);
        const groups={};rows.forEach(r=>{if(!groups[r.about])groups[r.about]={about:r.about,name:byId[r.about]||r.about,reporters:new Set(),reasons:[],latest:0};
          groups[r.about].reporters.add(r.from_id);groups[r.about].reasons.push({from:byId[r.from_id]||r.from_id,reason:r.reason,at:Number(r.at)});groups[r.about].latest=Math.max(groups[r.about].latest,Number(r.at))});
        return Object.values(groups).map(g=>({about:g.about,name:g.name,count:g.reporters.size,reasons:g.reasons,latest:g.latest})).sort((a,b)=>b.count-a.count||b.latest-a.latest)})(),
      users:users.map(u=>({id:u.id,account_status:u.account_status||'active',age:ageOfUser(u),name:u.name,phone:u.phone,email:u.email,gender:u.gender,lang:u.lang,dob:u.dob,avatar:u.avatar||'',verify_status:u.verify_status||'pending',voice_score:u.voice_score,voice_pitch:u.voice_pitch,coins:u.coins,earn:u.earn,joined:Number(u.at||0),last_seen:presenceSource(u).at,presence:presenceOfUser(u)}))})}
  if(url==='/admin'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
    return res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Souls Admin</title><style>
*{box-sizing:border-box}body{margin:0;font-family:Georgia,serif;background:linear-gradient(180deg,#fff8ee,#f6e3d3);color:#4a1025}
header{background:linear-gradient(135deg,#4a1025,#7b1e3b 60%,#9a2a4a);color:#ffe9b8;padding:22px 26px;display:flex;justify-content:space-between;align-items:center;box-shadow:0 8px 30px rgba(74,16,37,.35)}
header h1{margin:0;font-size:28px;letter-spacing:.5px}header small{color:#f3d9a4}
main{max-width:1150px;margin:auto;padding:22px}
.card{background:rgba(255,255,255,.92);border:1px solid #ecd9c8;border-radius:20px;padding:20px;margin:14px 0;box-shadow:0 10px 30px rgba(123,30,59,.10)}
input{padding:13px 16px;border:1px solid #d9b48f;border-radius:14px;font-size:16px;background:#fffdf8}
button{padding:11px 18px;border:0;border-radius:14px;background:#7b1e3b;color:#ffe9b8;font-weight:bold;cursor:pointer}
button.soft{background:#f7e8dc;color:#7b1e3b}button.red{background:#fbe3e3;color:#b91c1c}button.green{background:#d9f2df;color:#166534}button.gold{background:linear-gradient(135deg,#d9a441,#f3d9a4);color:#4a1025}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}
.stat{background:#fff;border:1px solid #ecd9c8;border-radius:20px;padding:20px;box-shadow:0 10px 26px rgba(123,30,59,.10)}
.stat.dark{background:linear-gradient(135deg,#4a1025,#7b1e3b);color:#ffe9b8}
.stat b{font-size:38px;display:block;margin-top:8px}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:18px 0}.tabs button{background:transparent;color:#7b1e3b}.tabs button.on{background:#7b1e3b;color:#ffe9b8}
.row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:16px 4px;border-bottom:1px solid #f0dfcf}
.small{color:#8a6a55;font-size:14px}.bar{background:#7b1e3b;color:#ffe9b8;padding:14px;border-radius:16px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
</style>
<header><div><h1>❤ Souls <small>Administration</small></h1></div><button class=soft onclick="location.reload()">Sign out</button></header>
<main>
<div class=card><input id=k type=password placeholder="Admin key" style="width:min(420px,70%)"> <button onclick=load()>Open Dashboard</button> <button class=soft onclick=load()>Refresh</button><div id=out style="margin-top:16px"></div></div>
</main><script>
var D=null;
function fmt(t){return t?new Date(Number(t)).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'}):'-'}
function esc(v){return String(v==null?'':v).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function key(){return document.getElementById('k').value.trim()}
function load(){out.innerHTML='Loading...';fetch('/admin/data',{headers:{'x-admin-key':key()}}).then(r=>r.json()).then(d=>{if(d.error){out.innerHTML='<b>Wrong key</b>';return}D=d;render()}).catch(e=>{out.innerHTML='Error: '+esc(e.message||e)})}
function stat(label,val,dark){return '<div class="stat'+(dark?' dark':'')+'">'+label+'<b>'+val+'</b></div>'}
function render(){var d=D;
out.innerHTML='<p>● PostgreSQL connected · '+new Date().toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata'})+'</p>'
+'<div class=stats>'+stat('Pending reports',(d.reports||[]).length,1)+stat('Verification pending',(d.verifications||[]).filter(function(v){return v.status==='pending'}).length)+stat('Delete requests',(d.delete_requests||[]).length)+stat('Withdraw pending',(d.withdrawals||[]).filter(function(w){return w.status==='pending'}).length)+stat('Accounts',d.counts.users)+stat('Revenue Rs.',d.counts.revenue)+stat('Online now',d.counts.online||0)+stat('Today logins',d.counts.today_logins||0)+stat('Today logouts',d.counts.today_logouts||0)+stat('New today',d.counts.today_registers||0)+stat('Purchases today',d.counts.today_purchases||0)+'</div>'
+'<div class=tabs><button class=on onclick="tab(this,this.dataset.tab)" data-tab="accounts">Accounts</button><button onclick="tab(this,this.dataset.tab)" data-tab="activity">Activity</button><button onclick="tab(this,this.dataset.tab)" data-tab="revenue">Revenue</button><button onclick="tab(this,this.dataset.tab)" data-tab="reports">Reports ('+(d.reports||[]).length+')</button><button onclick="tab(this,this.dataset.tab)" data-tab="deletes">Delete Requests ('+(d.delete_requests||[]).length+')</button><button onclick="tab(this,this.dataset.tab)" data-tab="verify">Verification ('+(d.verifications||[]).filter(function(v){return v.status==='pending'}).length+' pending)</button><button onclick="tab(this,this.dataset.tab)" data-tab="photos">Profile Photos ('+(d.photo_reviews||[]).filter(function(x){return x.status==='pending'}).length+' pending)</button><button onclick="tab(this,this.dataset.tab)" data-tab="withdraw">Withdrawals ('+(d.withdrawals||[]).filter(function(w){return w.status==='pending'}).length+' pending)</button></div>'
+'<section id=tab-accounts><h2>Accounts</h2><input id=q placeholder="Search by name, phone or ID" style="width:100%" oninput="renderUsers()">'
+'<div class=bar style="margin:12px 0"><label><input type=checkbox onchange="toggleAll(this.checked)"> Select All</label><span id=selCount>0 selected</span><button class=red onclick="bulk(this.dataset.action)" data-action="delete">Delete Selected</button><button class=green onclick="bulk(this.dataset.action)" data-action="restore">Restore Selected</button></div><div id=users></div></section>'
+'<section id=tab-activity style="display:none"><h2>Recent Activity</h2>'+((d.activity||[]).length?d.activity.slice(0,80).map(function(a){var icon=a.type==='login'?'🟢 Login':a.type==='logout'?'🔴 Logout':a.type==='register'?'🆕 New User':a.type==='purchase'?'💎 Purchase':a.type==='delete_request'?'🗑️ Delete Request':a.type;return '<div class=row><div><b>'+icon+'</b> — '+esc(a.name)+' ('+esc(a.gender)+')<div class=small>'+esc(a.detail)+' · '+fmt(a.at)+'</div></div></div>'}).join(''):'<p>No activity yet.</p>')+'</section>'
+'<section id=tab-revenue style="display:none"><h2>Premium / Hearts Purchases</h2>'+((d.purchases||[]).length?d.purchases.map(function(t){return '<div class=row><div><b>'+esc(t.name)+'</b><div class=small>'+fmt(t.at)+'</div></div><b>Rs.'+t.rupees+' · '+t.coins+' Hearts</b></div>'}).join(''):'<p>No purchases yet.</p>')+'</section>'
+'<section id=tab-deletes style="display:none"><h2>Delete Requests</h2>'+((d.delete_requests||[]).length?d.delete_requests.map(function(u){return '<div class=row><div><b>'+esc(u.name)+'</b> — '+esc(u.gender)+'<div class=small>'+esc(u.phone)+' · '+esc(u.email||'')+' · Joined '+fmt(u.joined)+' · Last seen '+fmt(u.last_seen)+'</div></div><div><button class=red onclick="account(this.dataset.id,this.dataset.action)" data-id="'+u.id+'" data-action="approve-delete">Approve Delete</button> <button class=green onclick="account(this.dataset.id,this.dataset.action)" data-id="'+u.id+'" data-action="reject-delete">Reject</button></div></div>'}).join(''):'<p>No delete requests.</p>')+'</section>'
+'<section id=tab-verify style="display:none"><h2>Verification Review</h2><p class=small>Auto verify aagala-na photos inga varum. Photo paathu Approve / Reject pannunga. Approve-na Verified badge varum.</p>'+((d.verifications||[]).length?d.verifications.map(function(v){return '<div class=row><div><b>'+esc(v.name)+'</b> — '+esc(v.gender)+' · Age '+v.age+' · '+esc(v.lang)+'<div class=small>'+esc(v.phone)+' · '+esc(v.email||'')+' · '+esc(v.status)+' · '+esc(v.reason)+' · Video '+v.seconds+' sec · '+fmt(v.at)+'</div><div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap">'+(v.selfie?'<figure style="margin:0"><img src="'+v.selfie+'" style="width:150px;height:150px;object-fit:cover;border-radius:16px"><figcaption class=small>Selfie</figcaption></figure>':'<span class=small>No selfie</span>')+(v.frame?'<figure style="margin:0"><img src="'+v.frame+'" style="width:150px;height:150px;object-fit:cover;border-radius:16px"><figcaption class=small>Voice video frame</figcaption></figure>':'<span class=small>No video frame</span>')+'</div></div><div>'+(v.status==='pending'?'<button class=green onclick="verifyUser(this.dataset.id,this.dataset.action)" data-id="'+v.user_id+'" data-action="approve">Approve ✓</button> <button class=red onclick="verifyUser(this.dataset.id,this.dataset.action)" data-id="'+v.user_id+'" data-action="reject">Reject</button>':'<b>'+esc(v.status)+'</b>')+'</div></div>'}).join(''):'<p>No verification submissions yet.</p>')+'</section>'
+'<section id=tab-photos style="display:none"><h2>Profile Photo Review</h2><p class=small>Profile photo-vum verification selfie-vum ore person-a-nu compare pannunga. Same real person-na Approve — Verified badge varum. AI / cat / dog / cartoon / vera person-na Reject. Pending photo public profile-la theriyaadhu, badge-um varadhu.</p>'+((d.photo_reviews||[]).length?d.photo_reviews.map(function(x){var img=function(src,label){return src?'<figure style="margin:0;text-align:center"><img src="'+src+'" style="width:120px;height:120px;object-fit:cover;border-radius:16px"><figcaption class=small>'+label+'</figcaption></figure>':'<figure style="margin:0;text-align:center"><div style="width:120px;height:120px;border-radius:16px;background:#f3e2d3;display:flex;align-items:center;justify-content:center" class=small>No photo</div><figcaption class=small>'+label+'</figcaption></figure>'};return '<div class=row><div><b>'+esc(x.name)+'</b> — '+esc(x.gender)+' · Photo: <b>'+esc(x.status)+'</b> · Verification: <b>'+esc(x.verify_status||'pending')+'</b><div class=small>'+esc(x.phone)+' '+esc(x.email||'')+' · Face check: '+esc(JSON.stringify(x.checks||[]))+'</div><div style="display:flex;gap:10px;margin-top:8px;flex-wrap:wrap">'+img((x.photos||[])[0],'Profile photo')+img(x.ver_selfie,'Verification selfie')+img(x.ver_frame,'Verification video frame')+'</div></div><div><button class=green onclick="photoReview(this.dataset.id,this.dataset.action)" data-id="'+x.id+'" data-action="approve">Approve ✓ Verified Badge</button> <button class=red onclick="photoReview(this.dataset.id,this.dataset.action)" data-id="'+x.id+'" data-action="reject">Reject Fake/AI/Animal</button></div></div>'}).join(''):'<p>No profile photos yet.</p>')+'</section>'
+'<section id=tab-withdraw style="display:none"><h2>UPI Withdraw Requests</h2><p class=small>UPI ID-ku payment anuppittu Mark Paid pannunga. Reject panna amount user earnings-ku thirumba pogum.</p>'+((d.withdrawals||[]).length?d.withdrawals.map(function(w){return '<div class=row><div><b>'+esc(w.name)+'</b> — Rs.'+Number(w.amount).toFixed(2)+'<div class=small>'+esc(w.phone)+' · UPI: <b>'+esc(w.upi_id)+'</b> · '+esc(w.status)+' · '+fmt(w.at)+'</div></div><div>'+(w.status==='pending'?'<button class=green onclick="withdrawAction(this.dataset.id,this.dataset.action)" data-id="'+w.id+'" data-action="paid">Mark Paid</button> <button class=red onclick="withdrawAction(this.dataset.id,this.dataset.action)" data-id="'+w.id+'" data-action="reject">Reject</button>':'<b>'+esc(w.status)+'</b>')+'</div></div>'}).join(''):'<p>No withdraw requests.</p>')+'</section>'
+'<section id=tab-reports style="display:none"><h2>Report Review</h2><p class=small>Report vandha account automatic-a delete/suspend aagaadhu. Neenga review panni Delete / Suspend / Restore pannunga.</p>'+((d.reports||[]).length?d.reports.map(function(r){return '<div class=row><div><b>'+esc(r.name)+'</b> — '+r.count+' unique reports<div class=small>'+r.reasons.map(function(x){return '• '+esc(x.from)+': '+esc(x.reason)}).join('<br>')+'</div></div><div><button class=red onclick="account(this.dataset.id,this.dataset.action)" data-id="'+r.about+'" data-action="delete">Delete</button> <button class=soft onclick="account(this.dataset.id,this.dataset.action)" data-id="'+r.about+'" data-action="suspend">Suspend</button> <button class=green onclick="account(this.dataset.id,this.dataset.action)" data-id="'+r.about+'" data-action="restore">Restore</button></div></div>'}).join(''):'<p>No reports.</p>')+'</section>';
renderUsers()}
function renderUsers(){var q=(document.getElementById('q').value||'').toLowerCase();
var list=D.users.filter(function(u){return !q||(u.name+' '+u.phone+' '+u.id+' '+(u.email||'')).toLowerCase().includes(q)});
document.getElementById('users').innerHTML=list.map(function(u){
return '<div class=row><div><label><input type=checkbox class=user-check value="'+u.id+'" onchange="selUpdate()"> </label><b>'+esc(u.name)+' #'+esc(String(u.id).slice(-6))+' · '+esc(u.gender)+'</b>'
+'<div class=small>'+esc(u.presence||'offline')+' · '+u.coins+' Hearts · Rs.'+u.earn+' earned · '+esc(u.account_status||'active')+'</div>'
+'<div class=small>'+esc(u.phone)+' · '+esc(u.email||'')+' · Joined '+fmt(u.joined)+' · Last seen '+fmt(u.last_seen)+'</div></div>'
+'<div><button class=gold onclick="addHearts(this.dataset.id)" data-id="'+u.id+'">Add Hearts</button> <button class=soft onclick="account(this.dataset.id,this.dataset.action)" data-id="'+u.id+'" data-action="suspend">Suspend</button> <button class=red onclick="account(this.dataset.id,this.dataset.action)" data-id="'+u.id+'" data-action="delete">Delete account</button> <button class=green onclick="account(this.dataset.id,this.dataset.action)" data-id="'+u.id+'" data-action="restore">Restore</button></div></div>'}).join('')||'<p>No accounts found.</p>';selUpdate()}
function tab(btn,name){document.querySelectorAll('.tabs button').forEach(function(b){b.classList.remove('on')});btn.classList.add('on');['accounts','activity','revenue','reports','deletes','verify','photos','withdraw'].forEach(function(n){document.getElementById('tab-'+n).style.display=n===name?'':'none'})}
function selUpdate(){var e=document.getElementById('selCount');if(e)e.textContent=document.querySelectorAll('.user-check:checked').length+' selected'}
function toggleAll(v){document.querySelectorAll('.user-check').forEach(function(c){c.checked=v});selUpdate()}
function bulk(action){var ids=[].map.call(document.querySelectorAll('.user-check:checked'),function(c){return c.value});if(!ids.length){alert('Select users first');return}if(!confirm(action+' '+ids.length+' selected accounts?'))return;fetch('/admin/accounts',{method:'POST',headers:{'Content-Type':'application/json','x-admin-key':key()},body:JSON.stringify({ids:ids,action:action})}).then(r=>r.json()).then(function(d){alert('Done: '+(d.done||0)+' accounts');load()})}
function account(id,action){if(!confirm(action+' this account?'))return;fetch('/admin/account',{method:'POST',headers:{'Content-Type':'application/json','x-admin-key':key()},body:JSON.stringify({id:id,action:action})}).then(r=>r.json()).then(()=>load())}
function withdrawAction(id,action){if(!confirm(action+' this withdraw request?'))return;fetch('/admin/withdraw',{method:'POST',headers:{'Content-Type':'application/json','x-admin-key':key()},body:JSON.stringify({id:id,action:action})}).then(r=>r.json()).then(function(d){alert(d.ok?('Withdraw '+d.status):('Error: '+(d.error||'')));load()})}
function photoReview(id,action){if(!confirm(action+' profile photo?'))return;fetch('/admin/photo-review',{method:'POST',headers:{'Content-Type':'application/json','x-admin-key':key()},body:JSON.stringify({id:id,action:action})}).then(r=>r.json()).then(function(d){alert(d.ok?('Photo '+d.photo_status):('Error: '+(d.error||'')));load()})}
function verifyUser(id,action){if(!confirm(action+' verification?'))return;fetch('/admin/verify',{method:'POST',headers:{'Content-Type':'application/json','x-admin-key':key()},body:JSON.stringify({id:id,action:action})}).then(r=>r.json()).then(()=>load())}
function addHearts(id){var n=prompt('How many Hearts to add?','100');if(!n)return;fetch('/admin/add-hearts',{method:'POST',headers:{'Content-Type':'application/json','x-admin-key':key()},body:JSON.stringify({id:id,coins:Number(n)})}).then(r=>r.json()).then(function(d){alert(d.ok?'Hearts added. Balance: '+d.coins:'Error');load()})}
</script></body>`)}
  send(res,404,{error:'not found'});
  }catch(e){console.log('server error',url,e&&e.message);try{send(res,500,{error:'Server error. Please try again.'})}catch(_e){}}
 });
});
try{const {WebSocketServer}=require('ws');const wss=new WebSocketServer({server,maxPayload:65536});
 wss.on('connection',(ws,req)=>{try{const _t=decodeURIComponent(req.url.split('token=')[1]||''),_parts=_t.split('.');if(_parts.length!==2)throw new Error('bad token');const _sig=crypto.createHmac('sha256',AUTH_SECRET).update(_parts[0]).digest('base64url');if(_sig.length!==_parts[1].length||!crypto.timingSafeEqual(Buffer.from(_sig),Buffer.from(_parts[1])))throw new Error('bad token');const d=JSON.parse(Buffer.from(_parts[0],'base64url').toString());if(!(d.exp>Date.now()))throw new Error('expired');d.id=String(d.id);
   if(!clients[d.id])clients[d.id]=new Set();clients[d.id].add(ws);ws._uid=d.id;ws._alive=true;if(_wsCloseTimers[d.id]){clearTimeout(_wsCloseTimers[d.id]);delete _wsCloseTimers[d.id]}
   getUser(d.id).then(u=>{if(!u||['suspended','deleted','delete_requested'].includes(u.account_status)){try{ws.close(4403,'account unavailable')}catch(e){}}}).catch(()=>{});
   broadcastPresence(d.id);
   const pc=pendingCalls[d.id];if(pc&&Date.now()-pc.at<60000){try{ws.send(JSON.stringify(pc))}catch(e){}}}catch(e){try{ws.close(4401,'unauthorized')}catch(_e){}}
  ws.on('pong',()=>ws._alive=true);ws.on('message',()=>ws._alive=true);
  ws.on('close',()=>{if(ws._uid&&clients[ws._uid]){clients[ws._uid].delete(ws);
   if(!clients[ws._uid].size){delete clients[ws._uid];const _uid=ws._uid;
    /* WS flap (net maarum bodhu) app ulla irundhaalum udane background
       aaki Available Souls-la irundhu marakka koodadhu. 8 sec grace:
       heartbeat vandhute irundha online dhaan; varalana background. */
    if(_wsCloseTimers[_uid])clearTimeout(_wsCloseTimers[_uid]);
    _wsCloseTimers[_uid]=setTimeout(()=>{delete _wsCloseTimers[_uid];
     if(clients[_uid]&&clients[_uid].size)return;
     getUser(_uid).then(u=>{if(!u)return;const s=presenceSource(u);
      if(s.state==='background'||s.state==='offline'){broadcastPresence(_uid);return}
      if(Date.now()-s.at>8000){presenceMem[_uid]={state:'background',at:s.at||Date.now()};broadcastPresence(_uid)}
     }).catch(()=>{})},8000)}}});});
 setInterval(()=>{for(const id in clients)for(const ws of clients[id]){if(ws._alive===false){try{ws.terminate()}catch(e){}continue}ws._alive=false;try{ws.ping()}catch(e){}}},15000);
}catch(e){console.log('ws missing')}
server.listen(PORT,()=>console.log('Soul backend on',PORT,pg?'PostgreSQL':'JSON'));
