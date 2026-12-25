const http=require('http'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
let pg=null;
if(process.env.DATABASE_URL){const {Pool}=require('pg');
 pg=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}})}
async function q(sql,p){return (await pg.query(sql,p)).rows}
let db={users:[],messages:[],rooms:[],txns:[]};
const clients={},waiting={audio:[],video:[]},calls={};
function hash(p){return crypto.scryptSync(p,'soul-salt',32).toString('hex')}
function token(u){return Buffer.from(JSON.stringify({id:u.id,exp:Date.now()+30*864e5})).toString('base64')}
function auth(req){try{const t=(req.headers.authorization||'').replace('Bearer ','');
 const d=JSON.parse(Buffer.from(t,'base64').toString());return d.exp>Date.now()?d.id:null}catch(e){return null}}
function send(res,c,o){res.writeHead(c,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'*'});res.end(JSON.stringify(o))}
function push(id,m){const ws=clients[id];if(ws&&ws.readyState===1)ws.send(JSON.stringify(m))}
function broadcast(m){Object.values(clients).forEach(ws=>{if(ws.readyState===1)ws.send(JSON.stringify(m))})}
async function init(){if(!pg)return;
 await q(`CREATE TABLE IF NOT EXISTS soul_users(id TEXT PRIMARY KEY,name TEXT,phone TEXT UNIQUE,pass TEXT,gender TEXT,lang TEXT,bio TEXT,coins INT DEFAULT 0,earn NUMERIC DEFAULT 0,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_messages(id TEXT PRIMARY KEY,from_id TEXT,to_id TEXT,text TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_rooms(id TEXT PRIMARY KEY,name TEXT,host TEXT,host_name TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_txns(id TEXT PRIMARY KEY,user_id TEXT,kind TEXT,coins INT,rupees NUMERIC,note TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_reports(id TEXT PRIMARY KEY,from_id TEXT,about TEXT,reason TEXT,at BIGINT);
 CREATE TABLE IF NOT EXISTS soul_blocks(a TEXT,b TEXT,PRIMARY KEY(a,b))`)}
init().catch(e=>console.log('db init',e.message));
async function getUser(id){if(pg)return (await q('SELECT * FROM soul_users WHERE id=$1',[id]))[0];
 return db.users.find(u=>u.id===id)}
function pub(u){return{id:u.id,name:u.name,gender:u.gender,lang:u.lang,bio:u.bio,coins:u.coins,earn:Number(u.earn||0)}}
const server=http.createServer((req,res)=>{
 let body='';req.on('data',c=>body+=c);req.on('end',async()=>{
  if(req.method==='OPTIONS')return send(res,200,{});
  let d={};try{d=JSON.parse(body||'{}')}catch(e){}
  const url=req.url.split('?')[0],me=auth(req);
  try{
  if(url==='/health'){let n=pg?(await q('SELECT count(*) c FROM soul_users'))[0].c:db.users.length;
    return send(res,200,{ok:true,app:'Soul',db:pg?'postgresql':'json',users:Number(n)})}
  if(url==='/register'){
    const u={id:Date.now()+'',name:d.name,phone:d.phone,pass:hash(d.password||''),gender:d.gender||'',lang:d.lang||'Tamil',bio:'',coins:50,earn:0,at:Date.now()};
    if(pg){if((await q('SELECT id FROM soul_users WHERE phone=$1',[d.phone])).length)
      return send(res,400,{error:'Already registered. Login pannunga.'});
      await q('INSERT INTO soul_users VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [u.id,u.name,u.phone,u.pass,u.gender,u.lang,u.bio,u.coins,u.earn,u.at])}
    else{if(db.users.find(x=>x.phone===d.phone))return send(res,400,{error:'Already registered'});
      db.users.push(u)}
    return send(res,200,{token:token(u),user:pub(u)})}
  if(url==='/login'){let u=pg?(await q('SELECT * FROM soul_users WHERE phone=$1',[d.phone]))[0]
      :db.users.find(x=>x.phone===d.phone);
    if(!u||u.pass!==hash(d.password||''))return send(res,401,{error:'Wrong mobile or password'});
    return send(res,200,{token:token(u),user:pub(u)})}
  if(url==='/me'&&me){const u=await getUser(me);return send(res,200,{user:pub(u)})}
  if(url==='/profile'&&me){if(pg)await q('UPDATE soul_users SET name=$1,gender=$2,lang=$3,bio=$4 WHERE id=$5',
      [d.name,d.gender,d.lang,d.bio||'',me]);
    return send(res,200,{ok:true})}
  if(url==='/users'&&me){let list=pg?await q('SELECT id,name,gender,lang,bio FROM soul_users WHERE id<>$1 ORDER BY at DESC LIMIT 50',[me])
      :db.users.filter(u=>u.id!==me).map(pub);
    return send(res,200,{users:list})}
  if(url==='/wallet/recharge'&&me){
    const packs={25:50,50:100,100:200,200:410,500:1050};
    const coins=packs[d.rupees];if(!coins)return send(res,400,{error:'Invalid pack'});
    // demo recharge until payment gateway live
    if(pg){await q('UPDATE soul_users SET coins=coins+$1 WHERE id=$2',[coins,me]);
      await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',
      [Date.now()+'',me,'recharge',coins,d.rupees,'demo',Date.now()])}
    const u=await getUser(me);return send(res,200,{ok:true,coins:u.coins,demo:true})}
  if(url==='/wallet/txns'&&me){let list=pg?await q('SELECT * FROM soul_txns WHERE user_id=$1 ORDER BY at DESC LIMIT 50',[me]):[];
    return send(res,200,{txns:list})}
  if(url==='/call/find'&&me){
    const kind=d.kind==='video'?'video':'audio',cost=kind==='video'?50:10;
    const u=await getUser(me);
    if(u.coins<cost)return send(res,402,{error:'Coins pathaadhu. Recharge pannunga 🪙'});
    const qlist=waiting[kind].filter(id=>id!==me);
    if(qlist.length){const peer=qlist.shift();
      waiting[kind]=waiting[kind].filter(id=>id!==peer);
      const callId=Date.now()+'';
      calls[callId]={a:me,b:peer,kind,started:Date.now(),charged:0};
      push(peer,{type:'call_matched',callId,peer:me,kind,initiator:false});
      return send(res,200,{matched:true,callId,peer,kind,initiator:true})}
    if(!waiting[kind].includes(me))waiting[kind].push(me);
    return send(res,200,{matched:false,waiting:true})}
  if(url==='/call/cancel'&&me){waiting.audio=waiting.audio.filter(id=>id!==me);
    waiting.video=waiting.video.filter(id=>id!==me);return send(res,200,{ok:true})}
  if(url==='/call/signal'&&me){push(d.to,{type:'call_signal',from:me,kind:d.kind,signal:d.signal});
    return send(res,200,{ok:true})}
  if(url==='/call/charge'&&me){
    const c=calls[d.callId];if(!c)return send(res,404,{error:'call not found'});
    const mins=Math.max(1,Math.ceil((Date.now()-c.started)/60000));
    const perMin=c.kind==='video'?50:10,total=mins*perMin;
    const due=total-c.charged;if(due<=0)return send(res,200,{ok:true,charged:0});
    const payer=c.a,creator=c.b;
    if(pg){await q('UPDATE soul_users SET coins=GREATEST(coins-$1,0) WHERE id=$2',[due,payer]);
      await q('UPDATE soul_users SET earn=earn+$1 WHERE id=$2',[due*0.05,creator]);
      await q('INSERT INTO soul_txns VALUES($1,$2,$3,$4,$5,$6,$7)',
      [Date.now()+'',payer,'call',-due,due*0.5,c.kind+' '+mins+'min',Date.now()])}
    c.charged=total;
    const u=await getUser(me);return send(res,200,{ok:true,charged:due,coins:u.coins,mins})}
  if(url==='/call/end'&&me){const c=calls[d.callId];
    if(c){push(c.a===me?c.b:c.a,{type:'call_ended'});delete calls[d.callId]}
    return send(res,200,{ok:true})}
  if(url==='/messages'&&me&&req.method==='GET'){
    const withId=decodeURIComponent((req.url.split('with=')[1]||''));
    let list=pg?await q('SELECT * FROM soul_messages WHERE (from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1) ORDER BY at',[me,withId]):[];
    return send(res,200,{messages:list})}
  if(url==='/messages'&&me){
    if(pg&&(await q('SELECT 1 FROM soul_blocks WHERE (a=$1 AND b=$2) OR (a=$2 AND b=$1)',[me,d.to])).length)
      return send(res,403,{error:'Blocked'});
    const m={id:Date.now()+'',from_id:me,to_id:d.to,text:d.text,at:Date.now()};
    if(pg)await q('INSERT INTO soul_messages VALUES($1,$2,$3,$4,$5)',[m.id,m.from_id,m.to_id,m.text,m.at]);
    push(d.to,{type:'message',message:m});return send(res,200,{message:m})}
  if(url==='/rooms'&&me&&req.method==='GET'){
    let list=pg?await q('SELECT * FROM soul_rooms ORDER BY at DESC LIMIT 50'):db.rooms;
    return send(res,200,{rooms:list})}
  if(url==='/rooms'&&me){const u=await getUser(me);
    const r={id:Date.now()+'',name:d.name,host:me,host_name:u.name,at:Date.now()};
    if(pg)await q('INSERT INTO soul_rooms VALUES($1,$2,$3,$4,$5)',[r.id,r.name,r.host,r.host_name,r.at]);
    broadcast({type:'room',room:r});return send(res,200,{room:r})}
  if(url==='/gift'&&me){const coins=d.coins||10;
    if(pg){const u=await getUser(me);if(u.coins<coins)return send(res,402,{error:'Coins pathaadhu'});
      await q('UPDATE soul_users SET coins=coins-$1 WHERE id=$2',[coins,me]);
      await q('UPDATE soul_users SET earn=earn+$1 WHERE id=$2',[coins*0.05,d.to])}
    push(d.to,{type:'gift',from:me,coins});return send(res,200,{ok:true})}
  if(url==='/block'&&me){if(pg)await q('INSERT INTO soul_blocks VALUES($1,$2) ON CONFLICT DO NOTHING',[me,d.to]);
    return send(res,200,{ok:true})}
  if(url==='/report'&&me){if(pg)await q('INSERT INTO soul_reports VALUES($1,$2,$3,$4,$5)',
      [Date.now()+'',me,d.about||'',d.reason||'',Date.now()]);
    return send(res,200,{ok:true})}
  if(url==='/admin/data'){
    if((req.headers['x-admin-key']||'')!==(process.env.ADMIN_KEY||'soul-admin-2026'))
      return send(res,403,{error:'wrong key'});
    let users=[],counts={};
    if(pg){users=await q('SELECT id,name,phone,gender,lang,coins,earn,at FROM soul_users ORDER BY at DESC LIMIT 100');
      counts={users:(await q('SELECT count(*) c FROM soul_users'))[0].c,
      txns:(await q('SELECT count(*) c FROM soul_txns'))[0].c,
      revenue:(await q("SELECT COALESCE(sum(rupees),0) s FROM soul_txns WHERE kind='recharge'"))[0].s,
      rooms:(await q('SELECT count(*) c FROM soul_rooms'))[0].c}}
    return send(res,200,{counts,users})}
  if(url==='/admin'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
    return res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Soul Admin</title><body style="font-family:sans-serif;background:#160a2e;color:#fff;padding:20px">
<h1>Soul Admin Dashboard</h1><input id=k type=password placeholder="Admin key" style="padding:12px;border-radius:10px">
<button onclick=load() style="padding:12px 20px;border-radius:10px;background:#ec4899;color:#fff;border:0">Open</button>
<div id=out style="margin-top:20px"></div><script>
function load(){fetch('/admin/data',{headers:{'x-admin-key':k.value}}).then(r=>r.json()).then(d=>{
if(d.error){out.innerHTML='Wrong key';return}
out.innerHTML='<h2>Users '+d.counts.users+' | Revenue Rs.'+d.counts.revenue+' | Rooms '+d.counts.rooms+'</h2>'
+d.users.map(u=>'<p>'+u.name+' — '+u.phone+' — coins '+u.coins+' — earn Rs.'+u.earn+'</p>').join('')})}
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
