const http=require('http'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
let pg=null;
if(process.env.DATABASE_URL){const {Pool}=require('pg');
 pg=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}})}
async function q(sql,p){return (await pg.query(sql,p)).rows}
let db={users:[],messages:[],txns:[],friends:[],calllogs:[],notifs:[],blocks:[]};
const clients={},waiting={audio:[],video:[]},calls={};
function hash(p){return crypto.scryptSync(p,'soul-salt',32).toString('hex')}
function token(u){return Buffer.from(JSON.stringify({id:u.id,exp:Date.now()+3650*864e5})).toString('base64')}
function auth(req){try{const t=(req.headers.authorization||'').replace('Bearer ','');
 const d=JSON.parse(Buffer.from(t,'base64').toString());return d.exp>Date.now()?d.id:null}catch(e){return null}}
function send(res,c,o){res.writeHead(c,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'*'});res.end(JSON.stringify(o))}
function push(id,m){const ws=clients[id];if(ws&&ws.readyState===1)ws.send(JSON.stringify(m))}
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
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS reset_code TEXT;
 ALTER TABLE soul_users ADD COLUMN IF NOT EXISTS reset_at BIGINT`)}
init().catch(e=>console.log('db init',e.message));
async function getUser(id){if(pg)return (await q('SELECT * FROM soul_users WHERE id=$1',[id]))[0];
 return db.users.find(u=>u.id===id)}
async function saveUser(u){if(pg)await q(
 'UPDATE soul_users SET name=$1,gender=$2,lang=$3,bio=$4,email=$5,photo=$6,interests=$7,avail=$8,coins=$9,earn=$10,pass=$11,reset_code=$12,reset_at=$13 WHERE id=$14',
 [u.name,u.gender,u.lang,u.bio||'',u.email||'',u.photo||'',u.interests||'',u.avail||'',u.coins,u.earn,u.pass,u.reset_code||'',u.reset_at||0,u.id])}
function pub(u){return{id:u.id,name:u.name,gender:u.gender,lang:u.lang,bio:u.bio||'',avail:u.avail||'',email:u.email||'',
 photo:u.photo||'',interests:u.interests||'',coins:u.coins,earn:Number(u.earn||0),at:Number(u.at||0)}}
async function allUsers(){return pg?await q('SELECT * FROM soul_users ORDER BY at DESC LIMIT 200')
 :[...db.users].sort((a,b)=>b.at-a.at)}
async function notify(userId,text){const n={id:Date.now()+Math.random()+'',user_id:userId,text,at:Date.now()};
 if(pg)await q('INSERT INTO soul_notifs VALUES($1,$2,$3,$4)',[n.id,userId,text,n.at]);else db.notifs.push(n);
 push(userId,{type:'notif',text})}
async function sendEmail(to,subject,text){
 if(!process.env.RESEND_API_KEY)return false;
 try{const r=await fetch('https://api.resend.com/emails',{method:'POST',
  headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json'},
  body:JSON.stringify({from:process.env.RESEND_FROM||'Soul <onboarding@resend.dev>',to:[to],subject,text})});
  return r.ok}catch(e){return false}}
const server=http.createServer((req,res)=>{
 let body='';req.on('data',c=>body+=c);req.on('end',async()=>{
  if(req.method==='OPTIONS')return send(res,200,{});
  let d={};try{d=JSON.parse(body||'{}')}catch(e){}
  const url=req.url.split('?')[0],me=auth(req);
  try{
  if(url==='/terms'||url==='/privacy'){const t=url==='/terms';res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+(t?'Terms of Service':'Privacy Policy')+' - Souls</title></head><body style="font-family:Arial,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222"><h1>'+(t?'Terms of Service':'Privacy Policy')+'</h1><p><em>Last updated: 25 December 2026</em></p>'+(t?'<p>Welcome to Souls. By creating an account or using the Souls app and website, you agree to these Terms of Service.</p><h2>1. Eligibility and your account</h2><p>You must be at least 18 years old to use Souls. You are responsible for keeping your login details safe and for all activity on your account. Please provide accurate information and keep it up to date.</p><h2>2. Coins and payments</h2><p>Souls may offer virtual coins that can be used for features inside the app, such as calls. Coins have no cash value outside Souls, cannot be transferred to another person, and are not refundable except where required by law. Prices and coin packages may change at any time.</p><h2>3. Acceptable use</h2><p>You agree not to harass, threaten, abuse, impersonate, spam or defraud other users, and not to use Souls for any illegal purpose. You must not share content that is unlawful, hateful, sexually explicit involving minors, or that infringes the rights of others.</p><h2>4. Calls and user content</h2><p>You are responsible for what you say and share during calls and messages. Souls may review reports and take action to keep the community safe. We do not guarantee that any user will be available or that calls will be uninterrupted.</p><h2>5. Suspension and termination</h2><p>We may suspend or close accounts that break these terms, misuse coins or payments, or put other users at risk. You may stop using Souls and request account deletion at any time.</p><h2>6. Disclaimer and liability</h2><p>Souls is provided on an as-is and as-available basis. To the extent permitted by law, we are not liable for indirect or consequential losses arising from your use of the service.</p><h2>7. Changes to these terms</h2><p>We may update these terms from time to time. Continued use of Souls after an update means you accept the revised terms.</p>':'<p>This Privacy Policy explains what information Souls collects, how we use it, and the choices you have.</p><h2>1. Information we collect</h2><p>When you register and use Souls, we may collect your name, phone number, email address, profile photo, bio, language, interests and availability. We also store account activity such as coin balances and transactions, messages, call logs, notifications, friend connections, blocks and reports.</p><h2>2. How we use your information</h2><p>We use your information to create and secure your account, show your profile to other users, connect audio and video calls, process coin purchases and earnings, send notifications and password reset emails, prevent abuse and fraud, and improve the service.</p><h2>3. Sharing of information</h2><p>We do not sell your personal information. We share limited data with service providers that help us run Souls, such as hosting, database, email and payment providers, and only as needed for those services. We may disclose information if required by law or to protect users and the service.</p><h2>4. Security and retention</h2><p>Passwords are stored in hashed form. We use reasonable technical measures to protect your data, but no online service can be completely secure. We keep your information while your account is active and delete or anonymise it within a reasonable time after account deletion, unless we must keep it for legal or safety reasons.</p><h2>5. Your choices</h2><p>You can update your profile information in the app. You may request access to, correction of, or deletion of your personal information by contacting Souls support through the app.</p><h2>6. Children</h2><p>Souls is intended for adults aged 18 and over. We do not knowingly collect personal information from children.</p><h2>7. Changes to this policy</h2><p>We may update this Privacy Policy from time to time. We will post the revised version on this page with a new last updated date.</p>')+'</body></html>')}if(url==='/health'){let n=pg?(await q('SELECT count(*) c FROM soul_users'))[0].c:db.users.length;
    return send(res,200,{ok:true,app:'Soul',db:pg?'postgresql':'json',users:Number(n)})}
  if(url==='/register'){
    const users=await allUsers();
    if(users.find(x=>x.phone===d.phone||(d.email&&x.email===d.email)))
      return send(res,409,{error:'Already registered. Login pannunga.',existing:true});
    const u={id:Date.now()+'',name:d.name,phone:d.phone,email:(d.email||'').toLowerCase(),
     pass:hash(d.password||''),gender:d.gender||'',lang:d.lang||'Tamil',bio:'',photo:d.photo||'',
     interests:d.interests||'',coins:50,earn:0,at:Date.now(),reset_code:'',reset_at:0};
    if(pg)await q('INSERT INTO soul_users(id,name,phone,pass,gender,lang,bio,coins,earn,at,email,photo,interests) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
      [u.id,u.name,u.phone,u.pass,u.gender,u.lang,u.bio,u.coins,u.earn,u.at,u.email,u.photo,u.interests]);
    else db.users.push(u);
    // notify opposite gender users: new soul joined
    for(const x of users)if(x.gender&&u.gender&&x.gender!==u.gender)
      await notify(x.id,'💜 New '+u.gender+' Soul joined: '+u.name);
    return send(res,200,{token:token(u),user:pub(u)})}
  if(url==='/login'){const users=await allUsers();
    const u=users.find(x=>x.phone===d.phone||x.email===(d.phone||'').toLowerCase());
    if(!u)return send(res,404,{error:'Account illa. Sign Up pannunga.',notfound:true});
    if(u.pass!==hash(d.password||''))return send(res,401,{error:'Wrong password. Forgot Password try pannunga.'});
    return send(res,200,{token:token(u),user:pub(u)})}
  if(url==='/forgot'){
    const users=await allUsers();
    const u=users.find(x=>x.email===(d.email||'').toLowerCase()||x.phone===d.email);
    if(!u||!u.email)return send(res,404,{error:'Indha email-la account illa'});
    const code=(''+Math.floor(100000+Math.random()*900000));
    u.reset_code=code;u.reset_at=Date.now();await saveUser(u);
    const emailed=await sendEmail(u.email,'Soul password reset code',
      'Vanakkam '+u.name+',\n\nUngal Soul password reset code: '+code+'\n\nApp-la Forgot Password-la indha code podunga.\n\n- Soul Team');
    return send(res,200,{ok:true,emailed,
      message:emailed?'Code email-ku anuppiyachu 📧':'Email setup innum aagala. Admin kitta sollunga.'})}
  if(url==='/reset'){
    const users=await allUsers();
    const u=users.find(x=>x.email===(d.email||'').toLowerCase());
    if(!u||!u.reset_code||u.reset_code!==d.code||Date.now()-Number(u.reset_at)>30*60000)
      return send(res,400,{error:'Code wrong illa expired'});
    if(!d.password||d.password.length<6)return send(res,400,{error:'Password minimum 6 characters'});
    u.pass=hash(d.password);u.reset_code='';await saveUser(u);
    return send(res,200,{ok:true,message:'Password changed ✅ Login pannunga'})}
  if(url==='/me'&&me){const u=await getUser(me);if(!u)return send(res,404,{error:'user illa'});
    return send(res,200,{user:pub(u)})}
  if(url==='/profile'&&me){const u=await getUser(me);
    u.name=d.name||u.name;u.gender=d.gender||u.gender;u.lang=d.lang||u.lang;
    u.bio=d.bio!==undefined?d.bio:u.bio;u.interests=d.interests!==undefined?d.interests:u.interests;
    if(d.photo!==undefined)u.photo=d.photo;if(d.avail!==undefined)u.avail=d.avail;await saveUser(u);
    return send(res,200,{ok:true,user:pub(u)})}
  if(url==='/users'&&me){const meU=await getUser(me);let users=await allUsers();
    users=users.filter(u=>u.id!==me);
    // opposite gender first (home feed), then others
    users.sort((a,b)=>((b.gender!==meU.gender)-(a.gender!==meU.gender))||(b.at-a.at));
    return send(res,200,{users:users.slice(0,50).map(pub)})}
  if(url==='/friends/request'&&me){
    if(pg)await q('INSERT INTO soul_friends VALUES($1,$2,$3,$4) ON CONFLICT(a,b) DO NOTHING',[me,d.to,'pending',Date.now()]);
    else if(!db.friends.find(f=>f.a===me&&f.b===d.to))db.friends.push({a:me,b:d.to,status:'pending',at:Date.now()});
    const meU=await getUser(me);await notify(d.to,'🤝 '+meU.name+' friend request anuppinaanga');
    push(d.to,{type:'friend_request',from:me});
    return send(res,200,{ok:true})}
  if(url==='/friends/cancel'&&me){
    if(pg)await q("DELETE FROM soul_friends WHERE a=$1 AND b=$2 AND status='pending'",[me,d.to]);
    else db.friends=db.friends.filter(f=>!(f.a===me&&f.b===d.to&&f.status==='pending'));
    return send(res,200,{ok:true})}
  if(url==='/friends/decline'&&me){const from=d.from||d.to;if(pg)await q("DELETE FROM soul_friends WHERE a=$1 AND b=$2 AND status='pending'",[from,me]);else db.friends=db.friends.filter(f=>!(f.a===from&&f.b===me&&f.status==='pending'));return send(res,200,{ok:true})}if(url==='/friends/accept'&&me){
    if(pg){await q("UPDATE soul_friends SET status='accepted' WHERE a=$1 AND b=$2",[d.from,me]);
      await q('INSERT INTO soul_friends VALUES($1,$2,$3,$4) ON CONFLICT(a,b) DO UPDATE SET status=$3',[me,d.from,'accepted',Date.now()])}
    else{db.friends.forEach(f=>{if(f.a===d.from&&f.b===me)f.status='accepted'});
      if(!db.friends.find(f=>f.a===me&&f.b===d.from))db.friends.push({a:me,b:d.from,status:'accepted',at:Date.now()})}
    const meU=await getUser(me);await notify(d.from,'✅ '+meU.name+' friend request accept panninaanga');
    return send(res,200,{ok:true})}
  if(url==='/friends'&&me){
    let fr=pg?await q('SELECT * FROM soul_friends WHERE a=$1 OR b=$1',[me])
      :db.friends.filter(f=>f.a===me||f.b===me);
    const users=await allUsers();const byId={};users.forEach(u=>byId[u.id]=pub(u));
    const friends=[],requests=[],sent=[];
    fr.forEach(f=>{const other=f.a===me?f.b:f.a;if(!byId[other])return;
      if(f.status==='accepted'&&f.a===me)friends.push(byId[other]);
      else if(f.status==='pending'&&f.b===me)requests.push(byId[other]);
      else if(f.status==='pending'&&f.a===me)sent.push(byId[other])});
    return send(res,200,{friends,requests,sent})}
  if(url==='/notifs'&&me){
    let list=pg?await q('SELECT * FROM soul_notifs WHERE user_id=$1 ORDER BY at DESC LIMIT 30',[me])
      :db.notifs.filter(n=>n.user_id===me).reverse().slice(0,30);
    return send(res,200,{notifs:list})}
  if(url==='/calllogs'&&me){
    let list=pg?await q('SELECT * FROM soul_calllogs WHERE a=$1 OR b=$1 ORDER BY at DESC LIMIT 30',[me])
      :db.calllogs.filter(c=>c.a===me||c.b===me).reverse().slice(0,30);
    const users=await allUsers();const byId={};users.forEach(u=>byId[u.id]=u);
    return send(res,200,{logs:list.map(c=>({...c,other_id:c.a===me?c.b:c.a,other_name:(byId[c.a===me?c.b:c.a]||{}).name||'Soul',other_photo:(byId[c.a===me?c.b:c.a]||{}).photo||'',
      missed:c.b===me&&c.status==='missed'}))})}
  if(url==='/wallet/recharge'&&me){
    const packs={25:50,50:100,100:200,200:410,500:1050};
    const coins=packs[d.rupees];if(!coins)return send(res,400,{error:'Invalid pack'});
    const u=await getUser(me);u.coins=Number(u.coins)+coins;await saveUser(u);
    const t={id:Date.now()+'',user_id:me,kind:'recharge',coins,rupees:d.rupees,note:'demo',at:Date.now()};
    if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,me,t.kind,coins,d.rupees,'demo',t.at]);
    else db.txns.push(t);
    return send(res,200,{ok:true,coins:u.coins,demo:true})}
  if(url==='/wallet/txns'&&me){
    let list=pg?await q('SELECT * FROM soul_txns WHERE user_id=$1 ORDER BY at DESC LIMIT 50',[me])
      :db.txns.filter(t=>t.user_id===me).reverse();
    return send(res,200,{txns:list})}
  if(url==='/call/find'&&me){
    const kind=d.kind==='video'?'video':'audio',cost=kind==='video'?50:10;
    const u=await getUser(me);
    // female souls earn, no coin check for female
    if(u.gender!=='Female'&&u.coins<cost)return send(res,402,{error:'Coins pathaadhu. Recharge pannunga 🪙'});
    let peer=null;
    if(d.to){peer=d.to} // direct friend call
    else{const qlist=waiting[kind].filter(id=>id!==me);
      if(qlist.length){peer=qlist.shift();waiting[kind]=waiting[kind].filter(id=>id!==peer)}}
    if(peer){const callId=Date.now()+'';
      calls[callId]={a:me,b:peer,kind,started:Date.now(),charged:0,answered:false};
      push(peer,{type:'call_matched',callId,peer:me,kind,initiator:false,from_name:u.name});
      return send(res,200,{matched:true,callId,peer,kind,initiator:true})}
    if(!waiting[kind].includes(me))waiting[kind].push(me);
    return send(res,200,{matched:false,waiting:true})}
  if(url==='/call/cancel'&&me){waiting.audio=waiting.audio.filter(id=>id!==me);
    waiting.video=waiting.video.filter(id=>id!==me);return send(res,200,{ok:true})}
  if(url==='/call/signal'&&me){push(d.to,{type:'call_signal',from:me,kind:d.kind,signal:d.signal});
    return send(res,200,{ok:true})}
  if(url==='/call/charge'&&me){
    const c=calls[d.callId];if(!c)return send(res,404,{error:'call not found'});
    c.answered=true;
    const mins=Math.max(1,Math.ceil((Date.now()-c.started)/60000));
    const perMin=c.kind==='video'?50:10,total=mins*perMin;
    const due=total-c.charged;if(due<=0)return send(res,200,{ok:true,charged:0});
    const payer=await getUser(c.a),creator=await getUser(c.b);
    if(payer&&payer.gender!=='Female'){payer.coins=Math.max(Number(payer.coins)-due,0);await saveUser(payer)}
    if(creator){creator.earn=Number(creator.earn||0)+due*0.05;await saveUser(creator)}
    const t={id:Date.now()+'',user_id:c.a,kind:'call',coins:-due,rupees:due*0.5,note:c.kind+' '+mins+'min',at:Date.now()};
    if(pg)await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,c.a,t.kind,t.coins,t.rupees,t.note,t.at]);
    else db.txns.push(t);
    c.charged=total;
    const u=await getUser(me);return send(res,200,{ok:true,charged:due,coins:u.coins,earn:Number(u.earn||0),mins})}
  if(url==='/call/end'&&me){const c=calls[d.callId];
    if(c){const log={id:Date.now()+'',a:c.a,b:c.b,kind:c.kind,
        status:c.answered?'completed':'missed',at:Date.now()};
      if(pg)await q('INSERT INTO soul_calllogs VALUES($1,$2,$3,$4,$5,$6)',[log.id,log.a,log.b,log.kind,log.status,log.at]);
      else db.calllogs.push(log);
      if(!c.answered)await notify(c.b,'📞 Missed '+c.kind+' call');
      push(c.a===me?c.b:c.a,{type:'call_ended'});delete calls[d.callId]}
    return send(res,200,{ok:true})}
  if(url==='/messages'&&me&&req.method==='GET'){
    const withId=decodeURIComponent((req.url.split('with=')[1]||''));
    let list=pg?await q('SELECT * FROM soul_messages WHERE (from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1) ORDER BY at',[me,withId])
      :db.messages.filter(m=>(m.from_id===me&&m.to_id===withId)||(m.from_id===withId&&m.to_id===me));
    return send(res,200,{messages:list})}
  if(url==='/messages'&&me){
    const blocked=pg?(await q('SELECT 1 FROM soul_blocks WHERE (a=$1 AND b=$2) OR (a=$2 AND b=$1)',[me,d.to])).length
      :db.blocks.find(b=>(b.a===me&&b.b===d.to)||(b.a===d.to&&b.b===me));
    if(blocked)return send(res,403,{error:'Blocked'});
    const m={id:Date.now()+'',from_id:me,to_id:d.to,text:d.text,at:Date.now()};
    if(pg)await q('INSERT INTO soul_messages VALUES($1,$2,$3,$4,$5)',[m.id,m.from_id,m.to_id,m.text,m.at]);
    else db.messages.push(m);
    push(d.to,{type:'message',message:m});return send(res,200,{message:m})}
  if(url==='/gift'&&me){const coins=d.coins||10;const u=await getUser(me);
    if(u.gender!=='Female'&&u.coins<coins)return send(res,402,{error:'Coins pathaadhu'});
    if(u.gender!=='Female'){u.coins=Number(u.coins)-coins;await saveUser(u)}
    const to=await getUser(d.to);if(to){to.earn=Number(to.earn||0)+coins*0.05;await saveUser(to)}
    push(d.to,{type:'gift',from:me,coins});return send(res,200,{ok:true})}
  if(url==='/block'&&me){
    if(pg)await q('INSERT INTO soul_blocks VALUES($1,$2) ON CONFLICT DO NOTHING',[me,d.to]);
    else db.blocks.push({a:me,b:d.to});
    return send(res,200,{ok:true})}
  if(url==='/report'&&me){
    if(pg)await q('INSERT INTO soul_reports VALUES($1,$2,$3,$4,$5)',[Date.now()+'',me,d.about||'',d.reason||'',Date.now()]);
    return send(res,200,{ok:true})}
  if(url==='/admin/data'){
    if((req.headers['x-admin-key']||'')!==(process.env.ADMIN_KEY||'soul-admin-2026'))
      return send(res,403,{error:'wrong key'});
    const users=await allUsers();
    let revenue=0;const txns=pg?await q("SELECT COALESCE(sum(rupees),0) s FROM soul_txns WHERE kind='recharge'")
      :[{s:db.txns.filter(t=>t.kind==='recharge').reduce((a,t)=>a+Number(t.rupees),0)}];
    revenue=txns[0].s;
    return send(res,200,{counts:{users:users.length,revenue,
      male:users.filter(u=>u.gender==='Male').length,
      female:users.filter(u=>u.gender==='Female').length},
      users:users.map(u=>({name:u.name,phone:u.phone,email:u.email,gender:u.gender,coins:u.coins,earn:u.earn}))})}
  if(url==='/admin'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
    return res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Soul Admin</title><body style="font-family:sans-serif;background:#160a2e;color:#fff;padding:20px">
<h1>Soul Admin Dashboard</h1><input id=k type=password placeholder="Admin key" style="padding:12px;border-radius:10px">
<button onclick=load() style="padding:12px 20px;border-radius:10px;background:#ec4899;color:#fff;border:0">Open</button>
<div id=out style="margin-top:20px"></div><script>
function load(){fetch('/admin/data',{headers:{'x-admin-key':k.value}}).then(r=>r.json()).then(d=>{
if(d.error){out.innerHTML='Wrong key';return}
out.innerHTML='<h2>Users '+d.counts.users+' (Male '+d.counts.male+' Female '+d.counts.female+') | Revenue Rs.'+d.counts.revenue+'</h2>'
+d.users.map(u=>'<p>'+u.name+' — '+u.gender+' — '+u.phone+' — coins '+u.coins+' — earn Rs.'+u.earn+'</p>').join('')})}
</script></body>`)}
  send(res,404,{error:'not found'});
  }catch(e){send(res,500,{error:e.message})}
 });
});
try{const {WebSocketServer}=require('ws');const wss=new WebSocketServer({server});
 wss.on('connection',(ws,req)=>{try{const d=JSON.parse(Buffer.from(
   decodeURIComponent(req.url.split('token=')[1]||''),'base64').toString());
   clients[d.id]=ws;ws._uid=d.id}catch(e){}
  ws.on('close',()=>{if(ws._uid)delete clients[ws._uid]})});
}catch(e){console.log('ws missing')}
server.listen(PORT,()=>console.log('Soul backend on',PORT,pg?'PostgreSQL':'JSON'));
