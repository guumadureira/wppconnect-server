import {createHmac,timingSafeEqual,createHash} from 'node:crypto';
import {normalizeGroupName} from './group-history.mjs';

const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const jidPattern=/^[0-9]{5,30}(?:-[0-9]{5,20})?@g\.us$/;
const uuidPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const sessionPattern=/^[a-zA-Z0-9_-]{1,64}$/;
const validText=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v);
const digest=x=>createHash('sha256').update(x).digest('hex');
function readPilotBindings(value){
 let rows;try{rows=JSON.parse(value||'[]');}catch{fail(400,'Lista de grupos invalida.');}
 if(!Array.isArray(rows)||rows.length<1||rows.length>20)fail(400,'Selecione de 1 a 20 grupos.');
 const bindings=new Map(),names=new Map(),ids=new Set(),usedNames=new Set();
 for(const row of rows){
  if(typeof row?.jid!=='string'||typeof row.groupId!=='string'||!jidPattern.test(row.jid)||!uuidPattern.test(row.groupId)||bindings.has(row.jid)||ids.has(row.groupId.toLowerCase()))fail(400,'Vinculos de grupos invalidos ou duplicados.');
  bindings.set(row.jid,row.groupId);ids.add(row.groupId.toLowerCase());
  if(Object.hasOwn(row,'name')){
   const name=normalizeGroupName(row.name);
   if(usedNames.has(name))fail(400,'Nomes de grupos duplicados.');
   names.set(row.groupId,name);usedNames.add(name);
  }
 }
 return {bindings,names};
}
export function pilotBindings(value){return readPilotBindings(value).bindings;}
export function signPilot(raw,key,timestamp=Date.now()){
 const time=String(timestamp);
 return{'x-group-time':time,'x-group-signature':'sha256='+createHmac('sha256',key).update(time+'.').update(raw).digest('hex')};
}

/** Separate receive-only credential. No individual chat, AI or Notion APIs. */
export function createGroupPilot(db,config,history){
 const enabled=config.GROUP_PILOT_ENABLED==='true';
 if(!enabled)return{enabled:false,receive:()=>fail(404,'Piloto nao habilitado.'),status:()=>({enabled:false})};
 const key=String(config.GROUP_PILOT_KEY||''),session=config.GROUP_PILOT_SESSION;
 if(key.length<32||!sessionPattern.test(session||''))fail(400,'Configure a credencial e a sessao privadas do piloto.');
 const allGroups=config.GROUP_PILOT_ALL_GROUPS==='true';
 const configured=config.GROUP_PILOT_BINDINGS_JSON;
 const {bindings,names}=allGroups && (!configured || configured.trim()==='[]')
  ? {bindings:new Map(),names:new Map()} : readPilotBindings(configured);
 if(names.size)history.provision(names);
 db.exec(`CREATE TABLE IF NOT EXISTS group_pilot_state(session TEXT PRIMARY KEY,last_event INTEGER,last_heartbeat INTEGER,connected INTEGER NOT NULL DEFAULT 0,queued INTEGER NOT NULL DEFAULT 0,gaps INTEGER NOT NULL DEFAULT 0,received INTEGER NOT NULL DEFAULT 0,duplicates INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS group_pilot_receipts(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,kind TEXT NOT NULL,from_me INTEGER NOT NULL,received INTEGER NOT NULL);`);
 const get=(s,...p)=>db.prepare(s).get(...p),run=(s,...p)=>db.prepare(s).run(...p);
 run('INSERT OR IGNORE INTO group_pilot_state(session) VALUES(?)',session);
 // One-time cleanup of an empty manual entry reported on 2026-12-12.
 // Match only the original name and creation window. Never touch a linked group.
 const cutoff=1797096432811;
 const targetHash='bcf4c9185cbbddb8a777398001147716e08043435ce8023210ed61bcd80a8880';
 const candidate=db.prepare('SELECT id,name FROM whatsapp_groups WHERE created<=?').all(cutoff)
  .find(row=>digest(row.name)===targetHash);
 if(candidate&&![...bindings.values()].some(id=>id.toLowerCase()===candidate.id.toLowerCase())){
  const removed=run(`DELETE FROM whatsapp_groups WHERE id=? AND name=? AND created<=?
   AND NOT EXISTS(SELECT 1 FROM whatsapp_group_messages WHERE group_id=whatsapp_groups.id)
   AND NOT EXISTS(SELECT 1 FROM whatsapp_group_previews WHERE group_id=whatsapp_groups.id)
   AND NOT EXISTS(SELECT 1 FROM group_author_names WHERE group_id=whatsapp_groups.id)
   AND NOT EXISTS(SELECT 1 FROM group_pilot_receipts WHERE group_id=whatsapp_groups.id)`,candidate.id,candidate.name,cutoff);
  console.info('Empty group cleanup 20261212:',removed.changes);
 }else console.info('Empty group cleanup 20261212: absent or linked');
 const notebookKey=config.GROUP_PILOT_NOTEBOOK_KEY;
 const notebookSession='domum-notebook';
 const paired=notebookKey?.length>=32 && session!==notebookSession;
 if(paired)run('INSERT OR IGNORE INTO group_pilot_state(session) VALUES(?)',notebookSession);

 const automaticId=jid=>digest(JSON.stringify([session,jid])).slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
 function repairName(jid,title){
  if(!jidPattern.test(jid)||bindings.has(jid)||typeof title!=='string')return false;
  const name=title.trim().slice(0,100);
  if(!validText(name,100)||/@g\.us$/i.test(name))return false;
  const id=automaticId(jid);
  let candidate=name;
  for(let suffix=2;get('SELECT id FROM whatsapp_groups WHERE name=?',candidate);suffix++){
   candidate=name+' ('+suffix+')';
  }
  return run('UPDATE whatsapp_groups SET name=? WHERE id=? AND name=?',candidate,id,jid).changes===1;
 }
 let until=0,requests=0;
 function receive(raw,headers,now=Date.now()){
  if(!Buffer.isBuffer(raw)||raw.length>32768)fail(413,'Evento excede o limite.');
  if(headers.origin)fail(403,'Use o coletor privado, nao o navegador.');
  if(!String(headers['content-type']||'').startsWith('application/json'))fail(415,'Use JSON.');
  const time=headers['x-group-time'],signature=headers['x-group-signature'];
  if(typeof time!=='string'||!/^\d{13}$/.test(time)||Math.abs(now-Number(time))>120000)fail(403,'Evento sem autenticacao atual.');
  const expected=signPilot(raw,key,time)['x-group-signature'];
  const matches=value=>typeof signature==='string'&&Buffer.byteLength(signature)===value.length&&timingSafeEqual(Buffer.from(signature),Buffer.from(value));
  const source=matches(expected)?session:paired&&matches(signPilot(raw,notebookKey,time)['x-group-signature'])?notebookSession:null;
  if(!source)fail(403,'Assinatura invalida.');
  if(now>=until){until=now+60000;requests=0;}if(++requests>120)fail(429,'Aguarde a proxima janela do piloto.');
  let event;try{event=JSON.parse(raw.toString('utf8'));}catch{fail(400,'JSON invalido.');}
  if(!event||event.session!==source)fail(403,'Sessao nao autorizada.');
  if(allGroups&&event.event==='groupTitles'){
   if(!Array.isArray(event.titles)||event.titles.length>40)fail(400,'Lista de nomes invalida.');
   let updated=0;
   for(const entry of event.titles){
    if(typeof entry?.jid==='string'&&repairName(entry.jid,entry.name))updated++;
   }
   const pending=db.prepare("SELECT id,name FROM whatsapp_groups WHERE name LIKE '%@g.us'").all()
    .filter(row=>jidPattern.test(row.name)&&row.id===automaticId(row.name)).map(row=>row.name);
   return {accepted:true,pending,updated};
  }
  if(event.event==='heartbeat'){
   if(typeof event.connected!=='boolean'||!Number.isSafeInteger(event.at)||Math.abs(now-event.at)>120000||![event.queued,event.gaps].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=1000000))fail(400,'Estado do coletor invalido.');
   // A delayed heartbeat cannot replace a newer connection state.
   run('UPDATE group_pilot_state SET connected=?,last_heartbeat=?,queued=?,gaps=MAX(gaps,?) WHERE session=? AND COALESCE(last_heartbeat,0)<?',Number(event.connected),event.at,event.queued,event.gaps,source,event.at);
   return{accepted:true};
  }
  const m=event.message;
  if(event.event!=='message'||!m||!(bindings.has(m.jid)||(allGroups&&typeof m.jid==='string'&&jidPattern.test(m.jid))))fail(403,'Grupo nao autorizado.');
  if(!validText(m.id,512)||!validText(m.author,160)||!validText(m.body,8000)||!['text','image','document','audio','video','sticker','unsupported'].includes(m.kind)||typeof m.fromMe!=='boolean'||!Number.isSafeInteger(m.created)||m.created<946684800000||m.created>now+300000)fail(400,'Mensagem de grupo invalida.');
  const groupId=bindings.get(m.jid)??automaticId(m.jid),receipt=digest(JSON.stringify([session,m.id]));
  const old=get('SELECT * FROM group_pilot_receipts WHERE id=?',receipt);
  if(old&&(old.group_id!==groupId||old.kind!==m.kind||old.from_me!==Number(m.fromMe)))fail(409,'Identificador de mensagem divergente.');
  if(!old&&get('SELECT COUNT(*) AS n FROM whatsapp_group_messages WHERE group_id=?',groupId).n>=10000)fail(507,'Limite do piloto atingido. Confira armazenamento e cobertura.');
  db.exec('BEGIN IMMEDIATE');
  try{
   if(!bindings.has(m.jid)&&!get('SELECT id FROM whatsapp_groups WHERE id=?',groupId)){
    run('INSERT INTO whatsapp_groups VALUES(?,?,?)',groupId,m.jid,now);
   }
   if(allGroups)repairName(m.jid,m.groupName);
   const result=history.receive(groupId,{...m,session});
   run('INSERT OR IGNORE INTO group_pilot_receipts VALUES(?,?,?,?,?)',receipt,groupId,m.kind,Number(m.fromMe),now);
   run('UPDATE group_pilot_state SET last_event=MAX(COALESCE(last_event,0),?),received=received+?,duplicates=duplicates+? WHERE session=?',now,Number(!result.duplicate),Number(result.duplicate),session);
   db.exec('COMMIT');return{accepted:true,duplicate:result.duplicate};
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 function status(now=Date.now()){
  const row=get('SELECT * FROM group_pilot_state WHERE session=?',session);
  const laptop=paired?get('SELECT * FROM group_pilot_state WHERE session=?',notebookSession):null;
  const online=[row,laptop].some(state=>state?.connected&&state.last_heartbeat>now-90000);
  const devices=[row,laptop].filter(Boolean).map(d=>({
   state:!d.last_heartbeat?'never':d.last_heartbeat<=now-90000?'stale':d.connected?'online':'disconnected',
   signal:d.last_heartbeat,queued:d.queued,gaps:d.gaps
  }));
  if(laptop){
   row.last_heartbeat=Math.max(row.last_heartbeat,laptop.last_heartbeat)||null;
   row.queued+=laptop.queued;
   row.gaps+=laptop.gaps;
  }
  return{enabled:true,online,devices,allGroups,configuredGroups:bindings.size,lastEventAt:row.last_event,lastHeartbeatAt:row.last_heartbeat,queued:row.queued,observedGaps:row.gaps,received:row.received,duplicates:row.duplicates,coverage:row.gaps?'gap_detected':'since_connection_only',historyComplete:false,mediaContentAvailable:false,aiResponses:false,notionSync:false};
 }
 return{enabled,receive,status};
}

/** Filter before persistence; never enumerate chats or download media. */
export function groupMessage(message,allowed,now=Date.now()){
 if(!message||message.isGroupMsg!==true||message.isNotification||message.isMdHistoryMsg===true)return null;
 const jid=typeof message.chatId==='string'?message.chatId:message.chatId?._serialized;
 if(!allowed.has(jid))return null;
 const kind=({chat:'text',image:'image',document:'document',ptt:'audio',audio:'audio',video:'video',sticker:'sticker'})[message.type]||'unsupported';
 const created=Number(message.timestamp)*1000;
 const author=typeof message.author==='string'?message.author:message.author?._serialized;
 const sender=message.sender;
 const senderId=typeof sender?.id==='string'?sender.id:sender?.id?._serialized;
 const label=!message.fromMe&&(!senderId||senderId===author)&&[sender?.name,sender?.pushname,message.notifyName]
   .find(v=>typeof v==='string'&&v.trim()&&v.length<=100&&!/[\x00-\x1f@\u202a-\u202e\u2066-\u2069]/i.test(v)&&/\p{L}/u.test(v));
 const body=kind==='text'?message.body:'['+kind+' — conteudo nao coletado no piloto]';
 const id=typeof message.id==='string'?message.id:message.id?._serialized;
 if(!validText(id,512)||!validText(author,160)||!validText(body,8000)||!Number.isSafeInteger(created)||created<946684800000||created>now+300000)return null;
 return{jid,id,author,...(label?{authorName:label.trim()}:{}),body,kind,created,fromMe:message.fromMe===true};
}

/** Durable local outbox: retry the same event, stop collecting on capacity gap. */
export function createGroupCollector(db,{session,bindings,key,target,allGroups=false},transport=fetch){
 if(!sessionPattern.test(session||'')||key.length<32)fail(400,'Configuracao privada do coletor invalida.');
 const endpoint=new URL(target);
 if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!=='/webhooks/group-pilot'||!(endpoint.protocol==='https:'||endpoint.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname)))fail(400,'Destino HTTPS ou loopback invalido.');
 const allowed=allGroups?{has:jid=>typeof jid==='string'&&jidPattern.test(jid)}:pilotBindings(bindings);
 db.exec(`CREATE TABLE IF NOT EXISTS group_collector_outbox(id TEXT PRIMARY KEY,payload TEXT NOT NULL,created INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS group_collector_state(id INTEGER PRIMARY KEY CHECK(id=1),gaps INTEGER NOT NULL DEFAULT 0);INSERT OR IGNORE INTO group_collector_state(id) VALUES(1);`);
 const get=(s,...p)=>db.prepare(s).get(...p),run=(s,...p)=>db.prepare(s).run(...p);
 db.exec('CREATE TABLE IF NOT EXISTS group_retry(id TEXT PRIMARY KEY REFERENCES group_collector_outbox(id) ON DELETE CASCADE, attempts INTEGER NOT NULL, due INTEGER NOT NULL)');
 let connected=false,busy=false,closed=false,delivery='aguardando';
 const state=()=>({deferred:get('SELECT COUNT(*) n FROM group_retry WHERE due>?',Date.now()).n,queued:get('SELECT COUNT(*) AS n FROM group_collector_outbox').n,gaps:get('SELECT gaps FROM group_collector_state WHERE id=1').gaps,connected,delivery});
 function accept(raw){
  if(closed)return false;
  const m=groupMessage(raw,allowed);
  if(!m){
   const jid=typeof raw?.chatId==='string'?raw.chatId:raw?.chatId?._serialized;
   if(raw?.isGroupMsg===true&&allowed.has(jid)&&!raw.isNotification&&raw.isMdHistoryMsg!==true)run('UPDATE group_collector_state SET gaps=gaps+1 WHERE id=1');
   return false;
  }
  if(allGroups)m.groupName=String(raw.chat?.groupMetadata?.subject||raw.chat?.name||raw.chat?.formattedTitle||m.jid).slice(0,100);
  const id=digest(JSON.stringify([session,m.id])),payload=JSON.stringify({session,event:'message',message:m});
  const old=get('SELECT payload FROM group_collector_outbox WHERE id=?',id);
  if(old){
   // A contact rename does not change the queued event's identity.
   const event=JSON.parse(old.payload);
   delete event.message.authorName;
   delete event.message.groupName;
   delete m.groupName;
   delete m.authorName;
   if(JSON.stringify(event)!==JSON.stringify({session,event:'message',message:m})){
    run('UPDATE group_collector_state SET gaps=gaps+1 WHERE id=1');
   }
   return false;
  }
  if(state().queued>=1000){run('UPDATE group_collector_state SET gaps=gaps+1 WHERE id=1');return false;}
  run('INSERT INTO group_collector_outbox VALUES(?,?,?)',id,payload,Date.now());return true;
 }
 async function post(payload,details=false){
  const response=await transport(endpoint.href,{method:'POST',headers:{'content-type':'application/json',...signPilot(payload,key)},body:payload,redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!response.ok)delivery='HTTP '+response.status;
  if(!response.ok)return !details&&[400,403,409,413,422,507].includes(response.status)?'rejected':false;
  try{
   const result=await response.json();
   if(result.accepted===true)return details?result:true;
  }catch{/* Never print response contents. */}
  delivery='sem confirmação';
  return false;
 }
 async function flush(){
  if(busy)return;busy=true;
  try{
   const heartbeat=JSON.stringify({session,event:'heartbeat',connected,at:Date.now(),queued:state().queued,gaps:state().gaps});
   delivery='sem resposta';
   const reply=await post(heartbeat);
   if(reply!==true)return;
   delivery='conectada';
   const started=Date.now();
   const rows=db.prepare(`SELECT q.*,COALESCE(r.attempts,0) attempts FROM group_collector_outbox q
    LEFT JOIN group_retry r ON q.id=r.id WHERE r.due IS NULL OR r.due<=?
    ORDER BY COALESCE(r.due,q.created),q.rowid LIMIT 20`).all(started);
   for(const row of rows){
    if(Date.now()-started>=15000)break;
    const outcome=await post(row.payload);
    if(!outcome)break;
    if(outcome==='rejected'){
     // Retry only this event after 1, 2, 4, 8, then 15 minutes.
     const delay=Math.min(900000,60000*2**Math.min(4,row.attempts));
     run('INSERT OR REPLACE INTO group_retry(id,attempts,due) VALUES(?,?,?)',row.id,row.attempts+1,Date.now()+delay);
     continue;
    }
    run('DELETE FROM group_collector_outbox WHERE id=?',row.id);
   }
  }catch{delivery='falha de comunicação ou fila local';}finally{busy=false;}
 }
 async function syncTitles(lookup){
  if(!allGroups||!connected||closed)return;
  const exchange=titles=>post(JSON.stringify({session,event:'groupTitles',titles}),true);
  const result=await exchange([]);
  if(!result?.pending?.length)return;
  const titles=await lookup(result.pending);
  for(let i=0;i<titles.length;i+=40){
   const reply=await exchange(titles.slice(i,i+40));
   if(reply?.updated)console.info('Grupos identificados:',reply.updated);
  }
 }
 return{accept,flush,syncTitles,state,setConnected:value=>{connected=value===true;},stop:()=>{closed=true;connected=false;}};
}


// Keep the outbox moving even when a Chromium call stops responding.
export async function probeCollector(read,ms=8000){
 let timer;
 try{
  const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),ms);});
  return await Promise.race([deadline,Promise.resolve().then(read)]);
 }finally{clearTimeout(timer);}
}
