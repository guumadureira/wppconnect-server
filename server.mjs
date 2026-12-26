import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createWhatsAppSignup } from './whatsapp-signup.mjs';
import { createMediaStore } from './media.mjs';
import { createNotionContext } from './notion-context.mjs';
import {createNotionGlobalContext} from './notion-global-context.mjs';
import { createAIAttendance, simulateAttendance } from './ai-attendance.mjs';
import { createCentralMCP } from './central-mcp.mjs';
import { createChatGPTAuth } from './chatgpt-oauth.mjs';
import {createSupplierRegister} from './supplier-register.mjs';
import {createHistoryImport} from './history-import.mjs';
import {createGroupHistory} from './group-history.mjs';
import {createGroupPilot} from './group-pilot.mjs';
import {createOperatorChat} from './operator-chat.mjs';
import {createOperatorContext} from './operator-context.mjs';
import {createOperatorAI} from './operator-ai.mjs';
import {samePhone,normalizeContactPhone} from './contact-phone.mjs';
import {createDirectionContactGuard} from './direction-contact.mjs';
import {createCoexistenceDiagnostics} from './coexistence-diagnostics.mjs';
import {createDirectionDecisions} from './direction-decisions.mjs';
import {createAIQuality} from './ai-quality.mjs';
import {createTemplateResumption} from './template-retomada.mjs';

const derive = promisify(scrypt);
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => Date.now();
const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const clean = (value, max = 120) => typeof value === 'string' ? value.trim().slice(0, max) : '';
async function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${Buffer.from(await derive(password, salt, 64)).toString('hex')}`;
}
async function checkPassword(password, encoded) {
  const salt = encoded?.split(':')[0] || '00000000000000000000000000000000';
  const calculated = await passwordHash(String(password || '').slice(0, 512), salt);
  return safeEqual(calculated, encoded || '');
}

export function createCentral(config = process.env, transport = fetch, options = {}) {
  const database = config.DATABASE_PATH || './data/central.sqlite';
  if (database !== ':memory:') mkdirSync(dirname(resolve(database)), { recursive: true });
  const db = new DatabaseSync(database);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,password TEXT NOT NULL,role TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS contacts(id TEXT PRIMARY KEY,name TEXT NOT NULL,phone TEXT UNIQUE NOT NULL,email TEXT NOT NULL DEFAULT '',notes TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL,updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id),expires INTEGER NOT NULL,signature_name TEXT);
    CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,name TEXT NOT NULL,phone TEXT UNIQUE NOT NULL,owner_id TEXT REFERENCES agents(id),status TEXT NOT NULL DEFAULT 'open',pending_since INTEGER,last_inbound INTEGER,last_received INTEGER,followup_at INTEGER,updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id),provider_id TEXT UNIQUE,request_id TEXT UNIQUE,direction TEXT NOT NULL,body TEXT NOT NULL,agent_id TEXT REFERENCES agents(id),agent_name TEXT,status TEXT NOT NULL,created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),minutes INTEGER NOT NULL DEFAULT 30);
    INSERT OR IGNORE INTO settings(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,kind TEXT NOT NULL,due INTEGER NOT NULL,delivered INTEGER NOT NULL DEFAULT 0,attempted INTEGER);
    CREATE TABLE IF NOT EXISTS incoming_receipts(sequence INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT UNIQUE NOT NULL,conversation_id TEXT NOT NULL,received INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS business_contact_state(phone TEXT PRIMARY KEY, changed INTEGER NOT NULL, name TEXT);
    CREATE TABLE IF NOT EXISTS whatsapp_coexistence_observations(field TEXT PRIMARY KEY,deliveries INTEGER NOT NULL DEFAULT 0,last_seen INTEGER NOT NULL);
  `);
  if (!db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'signature_name')) db.exec('ALTER TABLE sessions ADD COLUMN signature_name TEXT');
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const matchingPhones=(table,phone)=>all('SELECT * FROM '+table).filter(row=>samePhone(row.phone,phone));
  const uniquePhone=(table,phone)=>{
    const exact=get('SELECT * FROM '+table+' WHERE phone=?',phone);if(exact)return exact;
    const matches=matchingPhones(table,phone);
    if(matches.length>1)fail(409,'Há cadastros duplicados para esse telefone. Confira os registros antes de continuar.');
    return matches[0];
  };
  const live = config.WHATSAPP_MODE === 'live';
  const media = createMediaStore(db,config,transport,live);
  let ai,manualHistory;
  const directionGuard=createDirectionContactGuard(config);
  const customerContext = createNotionContext(db,config,transport,{requestIntervalMs:options.notionRequestIntervalMs,aiEnabled:()=>ai?.status().enabled||false,isDirectionContact:directionGuard.isDirectionContact});
  const globalContext=createNotionGlobalContext(config,transport);
  const ready = live && ['WHATSAPP_PHONE_NUMBER_ID','WHATSAPP_ACCESS_TOKEN','META_APP_SECRET','WEBHOOK_VERIFY_TOKEN','META_GRAPH_VERSION'].every(k => config[k]);
  const suppliers=createSupplierRegister(db,config,transport);
  const directionDecisions=createDirectionDecisions(db,config);
  const templateResumption=createTemplateResumption(db,config,transport,{ready:!!ready});
  ai = createAIAttendance(db,config,transport,customerContext,{ready:!!ready,debounceMs:options.aiDebounceMs,media,suppliers,isDirectionContact:directionGuard.isDirectionContact,directionDecisions,globalContext,importedHistory:id=>manualHistory?.forAI(id)});
  manualHistory=createHistoryImport(db,customerContext,ai);
  const groupsEnabled=config.GROUP_HISTORY_ENABLED==='true'||config.GROUP_PILOT_ENABLED==='true';
  const groupHistory=groupsEnabled?createGroupHistory(db):null;
  const groupPilot=createGroupPilot(db,config,groupHistory);
  const centralMCP=createCentralMCP(db,config,transport,{context:customerContext,ai,media,ready:!!ready});
  const chatgptAuth=createChatGPTAuth(db,config,async(email,password)=>{
    const agent=get('SELECT * FROM agents WHERE email=? AND active=1',email);
    if(!await checkPassword(password,agent?.password))return null;
    return {id:agent.id,role:agent.role};
  },transport);
  const operatorContext=createOperatorContext(db,customerContext);
  const centralAssistant=createOperatorAI(db,config,transport,{usage:()=>ai.status(),validContext:ctx=>!!get('SELECT id FROM conversations WHERE id=?',ctx.conversation.id)&&customerContext.view(ctx.conversation.id).client_id===(ctx.client?.id||null)});
  const operatorChat=createOperatorChat(db,config,transport,{conversationContext:operatorContext,centralAssistant});
  const quality=createAIQuality(db);
  // Only operational counts and timestamps; no payload, phone or credentials.
  // These observations start again with each server process.
  const metaCode = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  let lastSendFailure = null;
  const webhook = {startedAt:now(),postRequests:0,acceptedRequests:0,rejectedRequests:0,recordedMessages:0,duplicates:0,ignoredNumberEvents:0,invalidMessages:0,lastRequestAt:null,lastCompletedAt:null,lastMessageAt:null,lastResult:null};
  const rejectWebhook = (status, message, reason) => { throw Object.assign(new Error(message), {status,webhookReason:reason}); };
  const attempts = new Map();
  const signup = createWhatsAppSignup(config, db, transport);
  const coexistenceDiagnostics=createCoexistenceDiagnostics(db,config,transport,{ready:!!ready});
  const tick = () => {
    const minutes = get('SELECT minutes FROM settings WHERE id=1').minutes;
    for (const c of all("SELECT * FROM conversations WHERE status='open'")) {
      const dueItems = [];
      if (c.pending_since) dueItems.push(['unanswered', c.pending_since + minutes * 60000]);
      if (c.followup_at) dueItems.push(['followup', c.followup_at]);
      for (const [kind, due] of dueItems) if (due <= now()) run('INSERT OR IGNORE INTO alerts(id,conversation_id,kind,due) VALUES(?,?,?,?)', `${c.id}:${kind}:${due}`, c.id, kind, due);
    }
    run('DELETE FROM sessions WHERE expires < ?', now());
  };
  async function deliverAlerts() {
    tick();
    if (!config.ALERT_WEBHOOK_URL) return;
    const pending = all(`SELECT a.*,c.name,c.owner_id,g.name AS owner_name FROM alerts a JOIN conversations c ON c.id=a.conversation_id LEFT JOIN agents g ON g.id=c.owner_id
      WHERE a.delivered=0 AND c.status='open' AND (a.attempted IS NULL OR a.attempted < ?) AND
      ((a.kind='unanswered' AND c.pending_since IS NOT NULL AND a.due=c.pending_since+(SELECT minutes*60000 FROM settings WHERE id=1)) OR (a.kind='followup' AND a.due=c.followup_at))`, now() - 300000);
    for (const a of pending) {
      run('UPDATE alerts SET attempted=? WHERE id=?', now(), a.id);
      try {
        const r = await transport(config.ALERT_WEBHOOK_URL, { method:'POST', headers:{'content-type':'application/json', ...(config.ALERT_WEBHOOK_TOKEN ? {authorization:`Bearer ${config.ALERT_WEBHOOK_TOKEN}`} : {})}, body:JSON.stringify({id:a.id,event:a.kind,customer:a.name,ownerId:a.owner_id,ownerName:a.owner_name,due:new Date(a.due).toISOString()}),signal:AbortSignal.timeout(10000) });
        if (r.ok) run('UPDATE alerts SET delivered=1 WHERE id=?', a.id);
      } catch { /* Retry with the same event ID; destinations should deduplicate it. */ }
    }
  }
  function intake(value, field = 'messages') {
    const result = {recordedMessages:0,duplicates:0,ignoredNumberEvents:0,invalidMessages:0,sendFailure:null};
    if (String(value.metadata?.phone_number_id) !== String(config.WHATSAPP_PHONE_NUMBER_ID)) {result.ignoredNumberEvents++;return result;}
    // Persist only event-type counts, never raw webhook payloads or customer identities.
    if(['messages','smb_message_echoes','history','smb_app_state_sync'].includes(field)){
      run('INSERT INTO whatsapp_coexistence_observations(field,deliveries,last_seen) VALUES(?,1,?) ON CONFLICT(field) DO UPDATE SET deliveries=deliveries+1,last_seen=excluded.last_seen',field,now());
    }
    if(field==='smb_app_state_sync' && Array.isArray(value.state_sync)){
      for(const event of value.state_sync){
        if(event?.type!=='contact'||!['add','update','remove'].includes(event.action))continue;
        const phone=normalizeContactPhone(event.contact?.phone_number);
        const name=clean(event.contact?.full_name||event.contact?.first_name,120);
        const stamp=Number(event.metadata?.timestamp||event.timestamp||0);
        if(!phone||!Number.isSafeInteger(stamp)||stamp<0||(!name&&event.action!=='remove'))continue;
        const prior=get('SELECT changed,name FROM business_contact_state WHERE phone=?',phone);
        if(prior&&(prior.changed>stamp||(prior.changed===stamp&&prior.name===null&&event.action!=='remove')))continue;
        run('INSERT OR REPLACE INTO business_contact_state(phone,changed,name) VALUES(?,?,?)',phone,stamp,event.action==='remove'?null:name);
        if(event.action==='remove')continue;
        const matches=matchingPhones('contacts',phone);
        if(matches.length>1)continue;
        const existing=matches[0],at=now();
        if(!existing)run('INSERT INTO contacts(id,name,phone,email,notes,created,updated) VALUES(?,?,?,?,?,?,?)',randomUUID(),name,phone,'','',at,at);
        else if(existing.name!==name&&(existing.name===prior?.name||samePhone(existing.name,phone)))run('UPDATE contacts SET name=?,updated=? WHERE id=?',name,at,existing.id);
        const conversations=matchingPhones('conversations',phone);
        const chat=conversations.length===1?conversations[0]:null;
        if(chat){
          if(chat.name===prior?.name||samePhone(chat.name,phone))run('UPDATE conversations SET name=? WHERE id=?',name,chat.id);
          customerContext.queueLookup(chat,{lookupOnly:true});
        }
      }
    }
    // Historical messages do not enter the live attendance queue.
    // Never reinterpret their payload as a new customer message.
    if(!['messages','smb_message_echoes'].includes(field))return result;
    const incoming = field === 'smb_message_echoes' ? (Array.isArray(value.message_echoes)?value.message_echoes:[]) : (Array.isArray(value.messages)?value.messages:[]);
    for (const m of incoming) {
      if(typeof m?.id!=='string'||!m.id||m.id.length>256) {result.invalidMessages++;continue;}
      if (get('SELECT id FROM messages WHERE provider_id=?', m.id)) {result.duplicates++;continue;}
      const echo = field === 'smb_message_echoes';
      if(echo){
        const from=String(m.from||'').replace(/\D/g,''),display=String(value.metadata?.display_phone_number||'').replace(/\D/g,'');
        const authorized=String(config.META_COEXISTENCE_PHONE_NUMBER||'').replace(/\D/g,'');
        if(!from||(display&&display!==from)||(authorized&&authorized!==from)){result.invalidMessages++;continue;}
      }
      const rawPhone=clean(echo?m.to:m.from,30);
      const phone=/^[+()0-9\s-]{5,30}$/.test(rawPhone)?rawPhone.replace(/\D/g,''):'';
      if (!/^\d{5,20}$/.test(phone)) {result.invalidMessages++;continue;}
      const timestamp = Number(m.timestamp) * 1000;
      const at = Number.isFinite(timestamp) && timestamp > 0 ? Math.min(timestamp, now()) : now();
      let c = uniquePhone('conversations', phone);
      const fresh=!c;
      if (!c) {
        const name = uniquePhone('contacts',phone)?.name || clean(value.contacts?.find(p => p.wa_id === phone)?.profile?.name) || phone;
        const id = randomUUID();
        run('INSERT INTO conversations(id,name,phone,updated) VALUES(?,?,?,?)', id, name, phone, at);
        c = get('SELECT * FROM conversations WHERE id=?', id);
      }
      const body = clean(m.text?.body, 4096) || clean(m[m.type]?.caption,1024) || ({image:'[Imagem]',document:'[Documento]',sticker:'[Figurinha]',audio:'[Áudio]'})[m.type] || `[${clean(m.type,40) || 'Mensagem não textual'} — consulte o aplicativo WhatsApp Business]`;
      const messageId=randomUUID();
      const received = run('INSERT INTO messages(id,conversation_id,provider_id,direction,body,agent_name,status,created) VALUES(?,?,?,?,?,?,?,?)',messageId,c.id,m.id,echo?'out':'in',body,echo?'Aplicativo Business (atendente não identificado)':null,echo?'sent':'received',at).lastInsertRowid;
      media.incoming(messageId,m);
      if(!echo&&['image','document','audio'].includes(m.type)&&get('SELECT media_id FROM message_media WHERE message_id=?',messageId))customerContext.receivedFile(c.id,messageId,m.type);
      result.recordedMessages++;
      if (echo) {
        run('UPDATE conversations SET pending_since=CASE WHEN last_inbound<? THEN NULL ELSE pending_since END,updated=MAX(updated,?) WHERE id=?', at, at, c.id);
        customerContext.receivedBusinessEcho(c.id,messageId,body);
      } else {
        run('INSERT INTO incoming_receipts(message_id,conversation_id,received) VALUES(?,?,?)',messageId,c.id,now());
        customerContext.receivedMessage(c.id,messageId,body);
        const lastOut = get("SELECT MAX(created) AS at FROM messages WHERE conversation_id=? AND direction='out' AND status IN ('sent','delivered','read')", c.id)?.at || 0;
        // Provider timestamps have second precision. Keep ambiguous same-second
        // inbound messages pending rather than silently losing a customer reply.
        const pending = at >= Math.floor(lastOut/1000)*1000 ? Math.min(c.pending_since || at, at) : c.pending_since;
        run("UPDATE conversations SET pending_since=?,last_inbound=MAX(COALESCE(last_inbound,0),?),last_received=?,updated=MAX(updated,?),status=CASE WHEN ?>=CAST(updated/1000 AS INTEGER)*1000 THEN 'open' ELSE status END WHERE id=?", pending,at,received,at,at,c.id);
      }
      ai.incoming(get('SELECT * FROM conversations WHERE id=?',c.id),get('SELECT * FROM messages WHERE id=?',messageId),{fresh,echo,type:m.type});
      if(!echo)customerContext.queueLookup(get('SELECT * FROM conversations WHERE id=?',c.id));
      else if(!get('SELECT client_id FROM conversation_context WHERE conversation_id=?',c.id)?.client_id)
        customerContext.queueLookup(get('SELECT * FROM conversations WHERE id=?',c.id),{lookupOnly:true});
    }
    for (const s of value.statuses || []) {
      if (!['sent','delivered','read','failed'].includes(s.status)) continue;
      const m = get('SELECT * FROM messages WHERE provider_id=?', s.id);
      if (!m) continue;
      const rank = {sending:0,unknown:0,sent:1,delivered:2,read:3,failed:4};
      if (s.status === 'failed' || rank[s.status] > rank[m.status]) run('UPDATE messages SET status=? WHERE id=?',s.status,m.id);
      templateResumption.reconcileProvider(s.id,s.status);
      if (s.status === 'failed') {
        result.sendFailure={at:now(),source:'delivery',code:metaCode(s.errors?.[0]?.code)};
        const c = get('SELECT * FROM conversations WHERE id=?',m.conversation_id);
        const after = get("SELECT id FROM messages WHERE conversation_id=? AND direction='out' AND created>? AND status IN ('sent','delivered','read')",c.id,m.created);
        if (!after && c.last_inbound) run('UPDATE conversations SET pending_since=COALESCE(pending_since,last_inbound) WHERE id=?',c.id);
      }
    }
    return result;
  }
  async function handler(req, res) {
    const origin = config.PUBLIC_ORIGIN || config.RENDER_EXTERNAL_URL || 'http://localhost:3000';
    const url = new URL(req.url, origin);
    const reply = (status, data) => {res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(data));};
    const readBody = async () => {
      const chunks=[];let length=0;
      const groupPreview=groupsEnabled&&/^\/api\/groups\/[a-f0-9-]+\/preview$/i.test(url.pathname);
      const limit=url.pathname==='/mcp'?5_610_000:url.pathname==='/webhooks/group-pilot'?32768:url.pathname.startsWith('/oauth/')?8192:groupPreview||/^\/api\/conversations\/[^/]+\/history-import\//.test(url.pathname)?2_100_000:131072;
      for await (const chunk of req) {length+=chunk.length;if(length>limit) fail(413,'Mensagem muito grande.');chunks.push(chunk);}
      return Buffer.concat(chunks);
    };
    try {
      res.setHeader('x-content-type-options','nosniff');
      res.setHeader('referrer-policy','same-origin');
      res.setHeader('content-security-policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'");
      if(url.pathname==='/healthz' && req.method==='GET')return reply(200,{status:'ok',mode:live?'live':'demo',revision:/^[a-f0-9]{40}$/i.test(config.RENDER_GIT_COMMIT||'')?config.RENDER_GIT_COMMIT:null});
      // Dedicated service credential; never reuse or bypass browser-session authentication.
      if(chatgptAuth.matches(url.pathname))return await chatgptAuth.handle(req,res,{url,readBody,forwardMcp:(_req,_res,grant,recheckArchive)=>centralMCP.handle(req,res,{origin,readBody,reply,externalReadOnly:true,archiveGranted:grant.archive,recheckArchive})});
      if(url.pathname==='/webhooks/group-pilot'){
        if(req.method!=='POST')fail(405,'Use POST.');
        if(!groupPilot.enabled)fail(404,'Piloto nao habilitado.');
        return reply(200,groupPilot.receive(await readBody(),req.headers));
      }
      if(url.pathname==='/mcp')return await centralMCP.handle(req,res,{origin,readBody,reply});
      if (url.pathname === '/webhooks/whatsapp') {
        if (req.method==='GET') {
          if (!config.WEBHOOK_VERIFY_TOKEN || url.searchParams.get('hub.mode')!=='subscribe' || !safeEqual(url.searchParams.get('hub.verify_token'), config.WEBHOOK_VERIFY_TOKEN)) fail(403,'Verificação inválida.');
          res.writeHead(200,{'content-type':'text/plain'});return res.end(url.searchParams.get('hub.challenge') || '');
        }
        if (req.method !== 'POST') fail(405,'Método não permitido.');
        webhook.postRequests++;webhook.lastRequestAt=now();
        if (!ready) rejectWebhook(503,'Conexão ainda não configurada.','not_configured');
        const raw = await readBody();
        const expected = 'sha256='+createHmac('sha256',config.META_APP_SECRET).update(raw).digest('hex');
        if (!safeEqual(req.headers['x-hub-signature-256'],expected)) rejectWebhook(403,'Assinatura inválida.','signature_rejected');
        let event;
        try {event=JSON.parse(raw);}catch {rejectWebhook(400,'Evento inválido.','invalid_payload');}
        if (!event || event.object!=='whatsapp_business_account' || !Array.isArray(event.entry)) rejectWebhook(400,'Evento inválido.','invalid_payload');
        const observed = {recordedMessages:0,duplicates:0,ignoredNumberEvents:0,invalidMessages:0};
        let observedSendFailure=null;
        db.exec('BEGIN');
        try {
          for(const entry of event.entry) for(const change of entry.changes || []) {
            const result=intake(change.value || {},change.field);
            for(const key of Object.keys(observed))observed[key]+=result[key];
            if(result.sendFailure)observedSendFailure=result.sendFailure;
          }
          db.exec('COMMIT');
        } catch(e) {db.exec('ROLLBACK');throw e;}
        if(observedSendFailure)lastSendFailure=observedSendFailure;
        for(const key of Object.keys(observed))webhook[key]+=observed[key];
        if(observed.recordedMessages)webhook.lastMessageAt=now();
        tick();
        webhook.acceptedRequests++;webhook.lastCompletedAt=now();
        webhook.lastResult=observed.recordedMessages?'recorded':observed.ignoredNumberEvents?'other_number':observed.duplicates?'duplicate':observed.invalidMessages?'invalid_message':'no_new_message';
        setImmediate(()=>media.processPending().catch(()=>{}));
        setImmediate(()=>customerContext.processQueue().catch(()=>{}));
        setImmediate(()=>customerContext.processLookups().then(()=>customerContext.processQueue()).catch(()=>{}));
        return reply(200,{ok:true});
      }
      const publicFiles = {
        '/sobre': ['sobre.html', 'text/html; charset=utf-8'],
        '/privacidade': ['privacidade.html', 'text/html; charset=utf-8'],
        '/exclusao-de-dados': ['exclusao-de-dados.html', 'text/html; charset=utf-8'],
        '/assets/app-icon.png': ['app-icon.png', 'image/png'],
        '/assets/domum-wordmark-dark.png': ['domum-wordmark-dark.png', 'image/png'],
        '/assets/domum-wordmark-light.png': ['domum-wordmark-light.png', 'image/png'],
        '/assets/domum-symbol.png': ['domum-symbol.png', 'image/png'],
        '/assets/domum-interface.css': ['domum-interface.css', 'text/css; charset=utf-8'],
        '/assets/operator-chat.js': ['operator-chat.js','text/javascript; charset=utf-8'],
        '/assets/incoming-alerts.js': ['incoming-alerts.js','text/javascript; charset=utf-8'],
        '/assets/ai-quality.js': ['ai-quality.js','text/javascript; charset=utf-8'],
        '/assets/incoming-alerts.mjs': ['incoming-alerts.mjs','text/javascript; charset=utf-8'],
        '/assets/manrope-latin.woff2': ['fonts/manrope-latin.woff2', 'font/woff2'],
      };
      if (Object.hasOwn(publicFiles, url.pathname) && ['GET','HEAD'].includes(req.method)) {
        const [file, type] = publicFiles[url.pathname];
        res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        res.writeHead(200, {'content-type':type, 'cache-control':'public, max-age=300'});
        return res.end(req.method === 'HEAD' ? undefined : readFileSync(new URL('./public/'+file, import.meta.url)));
      }
      if (url.pathname==='/' && req.method==='GET') {
        res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
        return res.end(readFileSync(new URL('./public/index.html',import.meta.url)));
      }
      const signupPage = ['/connect/whatsapp','/assets/whatsapp-signup.mjs'].includes(url.pathname);
      const directionPage=url.pathname==='/direcao';
      const resumptionPage=url.pathname==='/retomadas';
      const groupsPage=url.pathname==='/grupos';
      if (!url.pathname.startsWith('/api/') && !signupPage && !directionPage && !resumptionPage && !groupsPage) fail(404,'Página não encontrada.');
      if (!['GET','HEAD'].includes(req.method) && req.headers.origin !== origin) fail(403,'Origem não autorizada.');
      let body = {};
      if (['POST','PATCH','DELETE'].includes(req.method) && !(url.pathname==='/api/media'&&req.method==='POST')) {const raw=await readBody();try{body=JSON.parse(raw.toString() || '{}');}catch{fail(400,'Dados inválidos.');}if(!body||typeof body!=='object'||Array.isArray(body))fail(400,'Dados inválidos.');}
      const token = (req.headers.cookie || '').split(';').map(v=>v.trim()).find(v=>v.startsWith('central_session='))?.slice(16);
      const user = token ? get('SELECT a.id,a.name,a.email,a.role,COALESCE(s.signature_name,a.name) AS signatureName FROM sessions s JOIN agents a ON a.id=s.agent_id WHERE s.token=? AND s.expires>? AND a.active=1',hash(token),now()) : null;
      const setupRequired = !get('SELECT id FROM agents LIMIT 1');
      if (url.pathname==='/api/session' && req.method==='GET') return reply(200,{user,setupRequired,mode:live?'live':'demo',connected:!!ready});
      if (url.pathname==='/api/setup' && req.method==='POST') {
        if (!setupRequired) fail(409,'A instalação já foi concluída.');
        const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && ['localhost','127.0.0.1','[::1]'].includes(new URL(origin).hostname);
        if (config.SETUP_TOKEN ? !safeEqual(body.setupToken,config.SETUP_TOKEN) : !local) fail(403,'É necessário o código de instalação configurado no servidor.');
        const name=clean(body.name,80),email=clean(body.email).toLowerCase();
        if (!name || !email.includes('@') || typeof body.password!=='string' || !body.password.length || body.password.length>512) fail(400,'Informe nome, e-mail e senha.');
        const encoded = await passwordHash(body.password);
        if (get('SELECT id FROM agents LIMIT 1')) fail(409,'A instalação já foi concluída.');
        run('INSERT INTO agents(id,name,email,password,role) VALUES(?,?,?,?,?)',randomUUID(),name,email,encoded,'admin');
        return reply(201,{ok:true});
      }
      if (url.pathname==='/api/login' && req.method==='POST') {
        const key=req.socket.remoteAddress;
        const counter=attempts.get(key) || {count:0,until:now()+900000};
        if(counter.until<now()) {counter.count=0;counter.until=now()+900000;}
        if(counter.count>=10) fail(429,'Muitas tentativas. Aguarde 15 minutos.');
        counter.count++;attempts.set(key,counter);
        const agent=get('SELECT * FROM agents WHERE email=? AND active=1',clean(body.email).toLowerCase());
        if(!await checkPassword(body.password,agent?.password)) fail(401,'E-mail ou senha incorretos.');
        const signatureName = body.signatureName === undefined || body.signatureName === '' ? null : body.signatureName;
        if (signatureName !== null && (typeof signatureName !== 'string' || !signatureName.trim() || signatureName.trim().length > 80 || /[\r\n\x00-\x1f\x7f]/.test(signatureName))) fail(400,'Informe o nome do atendente, com até 80 caracteres.');
        attempts.delete(key);
        const session=randomBytes(32).toString('hex');
        run('INSERT INTO sessions(token,agent_id,expires,signature_name) VALUES(?,?,?,?)',hash(session),agent.id,now()+12*3600000,signatureName?.trim() || null);
        res.setHeader('set-cookie',`central_session=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${origin.startsWith('https:')?'; Secure':''}`);
        return reply(200,{ok:true});
      }
      if (!user) fail(401,'Entre com seu usuário para continuar.');
      if(groupsPage||url.pathname.startsWith('/api/groups')){
        if(!groupsEnabled)fail(404,'Grupos nao habilitados.');
        if(user.role!=='admin')fail(403,'Piloto de grupos restrito ao administrador.');
        if(groupsPage&&req.method==='GET'){
          res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
          return res.end(readFileSync(new URL('./public/grupos.html',import.meta.url)));
        }
        if(url.pathname==='/api/groups/pilot-status'&&req.method==='GET')return reply(200,groupPilot.status());
        if(url.pathname==='/api/groups'&&req.method==='GET')return reply(200,{groups:groupHistory.list(),pilot:groupPilot.status(),aiResponses:false});
        if(url.pathname==='/api/groups'&&req.method==='POST')return reply(201,groupHistory.create(body));
        const match=url.pathname.match(/^\/api\/groups\/([a-f0-9-]{36})(?:\/(preview|confirm|alias))?$/i);
        if(match&&req.method==='GET'&&!match[2])return reply(200,groupHistory.detail(match[1]));
        if(match&&req.method==='POST'&&match[2])return reply(200,groupHistory[match[2]](match[1],body,user));
        fail(405,'Metodo nao permitido.');
      }
      if(directionPage&&req.method==='GET'){
        directionDecisions.list(user,'pending');
        res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
        return res.end(readFileSync(new URL('./public/direcao.html',import.meta.url)));
      }
      if(url.pathname==='/api/direction/decisions'){
        if(req.method==='GET')return reply(200,{decisions:directionDecisions.list(user,url.searchParams.get('status')||'pending')});
        if(req.method==='POST')return reply(201,{decision:directionDecisions.create(body,user)});
        fail(405,'Método não permitido.');
      }
      const decisionMatch=url.pathname.match(/^\/api\/direction\/decisions\/([a-f0-9-]{36})$/i);
      if(decisionMatch){
        if(req.method==='GET')return reply(200,{decision:directionDecisions.detail(decisionMatch[1],user)});
        if(req.method==='PATCH')return reply(200,{decision:directionDecisions.act(decisionMatch[1],body,user)});
        fail(405,'Método não permitido.');
      }
      if(resumptionPage&&req.method==='GET'){
        if(user.role!=='admin')fail(403,'Somente administradores podem consultar retomadas.');
        res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
        return res.end(readFileSync(new URL('./public/retomadas.html',import.meta.url)));
      }
      if(url.pathname==='/api/template-resumption/status'&&req.method==='GET'){
        if(user.role!=='admin')fail(403,'Somente administradores podem consultar modelos de retomada.');
        return reply(200,templateResumption.status());
      }
      const templateMatch=url.pathname.match(/^\/api\/conversations\/([^/]+)\/(template-consent|template-resumptions)$/);
      if(templateMatch){
        const [,id,action]=templateMatch;
        if(action==='template-consent'){
          if(req.method==='GET')return reply(200,{consents:templateResumption.consents(id,user)});
          if(req.method==='POST')return reply(200,{consents:templateResumption.consent(id,body,user)});
        }
        if(action==='template-resumptions'){
          if(req.method==='GET')return reply(200,{resumptions:templateResumption.list(id,user)});
          if(req.method==='POST')return reply(201,{resumption:await templateResumption.send(id,body,user)});
        }
        fail(405,'Método não permitido.');
      }
      if(url.pathname==='/api/incoming-events'&&req.method==='GET'){
        const latest=get('SELECT COALESCE(MAX(sequence),0) AS n FROM incoming_receipts').n;
        if(!url.searchParams.has('after'))return reply(200,{cursor:latest,events:[]});
        const raw=url.searchParams.get('after'),after=Number(raw);
        if(!/^\d+$/.test(raw)||!Number.isSafeInteger(after))fail(400,'Marcador de notificações inválido.');
        if(after>latest)return reply(200,{cursor:latest,events:[],reset:true});
        const events=all('SELECT r.sequence,r.message_id,r.conversation_id,r.received,c.name FROM incoming_receipts r JOIN conversations c ON c.id=r.conversation_id WHERE r.sequence>? ORDER BY r.sequence LIMIT 100',after);
        return reply(200,{events,cursor:events.at(-1)?.sequence??latest,more:events.length===100});
      }
      const operatorContextMatch=url.pathname.match(/^\/api\/operator-context\/([a-f0-9-]{36})$/i);
      if(operatorContextMatch&&req.method==='GET')return reply(200,await operatorContext(operatorContextMatch[1]));
      if(url.pathname==='/api/operator-chat'&&req.method==='GET')return reply(200,operatorChat.list(user));
      if(url.pathname==='/api/operator-chat/verify'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem conferir a configuração do agente.');
        return reply(200,await operatorChat.verify());
      }
      if(url.pathname==='/api/operator-chat/messages'&&req.method==='POST')return reply(200,await operatorChat.send(user,body));
      if(url.pathname==='/api/operator-documents'&&req.method==='POST'){
        const owner=hash(user.id+'\n'+String(user.signatureName||user.name).trim().toLocaleLowerCase('pt-BR'));
        return reply(200,await centralMCP.operatorCall(body.action,body.arguments,owner));
      }
      const operatorMatch=url.pathname.match(/^\/api\/operator-chat\/([a-f0-9-]+)(?:\/(refresh|action))?$/i);
      if(operatorMatch){
        if(req.method==='DELETE'&&!operatorMatch[2])return reply(200,operatorChat.remove(user,operatorMatch[1],body.confirmed));
        if(req.method==='GET'&&!operatorMatch[2])return reply(200,operatorChat.view(user,operatorMatch[1]));
        if(req.method==='POST'&&operatorMatch[2]==='refresh')return reply(200,await operatorChat.refresh(user,operatorMatch[1]));
        if(req.method==='POST'&&operatorMatch[2]==='action')return reply(200,await operatorChat.action(user,{...body,chatId:operatorMatch[1]}));
      }
      if(url.pathname==='/api/integration/status'&&req.method==='GET'){
        if(user.role!=='admin')fail(403,'Somente administradores podem verificar esta conexão.');
        return reply(200,centralMCP.status());
      }
      if(url.pathname==='/api/ai/status'&&req.method==='GET')return reply(200,ai.status());
      if(url.pathname==='/api/suppliers/status'&&req.method==='GET')return reply(200,suppliers.status());
      if(url.pathname==='/api/suppliers/sync'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem sincronizar fornecedores.');
        if(!suppliers.status().enabled)fail(503,'Configure NOTION_SUPPLIERS_DATA_SOURCE_ID e o acesso à base antes de sincronizar.');
        await suppliers.process(true);return reply(200,suppliers.status());
      }
      const qualityMatch=url.pathname.match(/^\/api\/conversations\/([^/]+)\/ai-quality(?:\/([a-f0-9-]+))?$/i);
      if(qualityMatch){
        const [,id,reportId]=qualityMatch;
        if(!get('SELECT id FROM conversations WHERE id=?',id))fail(404,'Conversa não encontrada.');
        if(req.method==='GET'&&!reportId)return reply(200,{reports:quality.list(id)});
        if(req.method==='POST'&&!reportId)return reply(201,{reports:quality.report(id,body,user)});
        if(req.method==='PATCH'&&reportId)return reply(200,{reports:quality.review(id,reportId,body,user)});
        fail(405,'Método não permitido.');
      }
      const historyMatch=url.pathname.match(/^\/api\/conversations\/([^/]+)\/history-import\/(inspect|preview|confirm)$/);
      if(historyMatch&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem importar histórico.');
        const c=get('SELECT * FROM conversations WHERE id=?',historyMatch[1]);if(!c)fail(404,'Conversa não encontrada.');
        return reply(200,historyMatch[2]==='inspect'?manualHistory.inspect(body):manualHistory[historyMatch[2]](c,body,user));
      }
      if(url.pathname==='/api/ai/simulate'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem abrir o teste.');
        return reply(200,simulateAttendance(body.message));
      }
      if(url.pathname==='/api/notion/global-context/status'&&req.method==='GET'){
        if(user.role!=='admin')fail(403,'Somente administradores podem consultar o contexto geral.');
        return reply(200,globalContext.status());
      }
      if(url.pathname==='/api/notion/global-context/refresh'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem atualizar o contexto geral.');
        const state=await globalContext.refresh(true);
        return reply(200,{available:state.available,checkedAt:state.checkedAt||null,
          source:state.source,diagnostic:globalContext.status()});
      }
      if(url.pathname==='/api/reconciliation'&&req.method==='GET'){
        const phoneCounts=new Map();
        for(const row of all('SELECT phone FROM contacts')){const phone=normalizeContactPhone(row.phone);if(phone)phoneCounts.set(phone,(phoneCounts.get(phone)||0)+1);}
        const rows=all(`SELECT c.id,c.name,c.phone,x.client_id,x.work_id,x.kind,x.last_error,
          EXISTS(SELECT 1 FROM context_lookup_jobs j WHERE j.conversation_id=c.id AND j.state='error') AS lookup_error,
          EXISTS(SELECT 1 FROM service_events e WHERE e.conversation_id=c.id AND e.sync_state IN ('error','uncertain')) AS sync_error,
          EXISTS(SELECT 1 FROM work_records r WHERE r.conversation_id=c.id AND r.state IN ('error','uncertain')) AS record_error,
          EXISTS(SELECT 1 FROM messages m JOIN message_media mm ON mm.message_id=m.id JOIN media a ON a.id=mm.media_id WHERE m.conversation_id=c.id AND a.kind='document' AND NOT EXISTS(SELECT 1 FROM message_works w WHERE w.message_id=m.id AND w.client_id=x.client_id)) AS document_pending,
          (SELECT COUNT(*) FROM json_each(x.snapshot,'$.sections.works.rows')) AS works
          FROM conversations c LEFT JOIN conversation_context x ON x.conversation_id=c.id ORDER BY c.updated DESC`);
        return reply(200,rows.map(r=>({id:r.id,name:r.name,reasons:[
          !r.client_id&&r.kind!=='comercial'?'Vincular cliente':null,
          phoneCounts.get(normalizeContactPhone(r.phone))>1?'Telefone em mais de um cadastro':null,
          r.lookup_error?'Revisar correspondência do contato':null,
          !r.work_id&&r.works>0?'Escolher obra da conversa':null,
          r.document_pending?'Documento sem obra':null,
          r.sync_error||r.last_error?'Conferir sincronização do Notion':null,
          r.record_error?'Conferir documento ou tarefa no Notion':null
        ].filter(Boolean)})).filter(r=>r.reasons.length));
      }
      if(url.pathname==='/api/notion/status'&&req.method==='GET')return reply(200,customerContext.status());
      if(url.pathname==='/api/notion/verify'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem verificar a integração.');
        return reply(200,await customerContext.verify());
      }
      if(url.pathname==='/api/notion/reconcile-history'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem conferir registros de histórico.');
        if(!customerContext.status().enabled)fail(503,'Configure o acesso da Central ao Notion antes de consultar o histórico.');
        return reply(200,await customerContext.reconcileUncertain());
      }
      if(url.pathname==='/api/notion/sync'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem sincronizar a fila.');
        if(!customerContext.status().enabled)fail(503,'Configure a integração própria da central com o Notion antes de sincronizar.');
        await customerContext.processQueue(true);return reply(200,customerContext.status());
      }
      const contextMatch=url.pathname.match(/^\/api\/conversations\/([^/]+)\/context(?:\/(lookup|link|refresh|client|requests|control|message-work|work-record)(?:\/([^/]+))?)?$/);
      if(contextMatch){
        const c=get('SELECT * FROM conversations WHERE id=?',contextMatch[1]);if(!c)fail(404,'Conversa não encontrada.');
        const action=contextMatch[2],requestId=contextMatch[3];let result;
        if(!action&&req.method==='GET')return reply(200,{...customerContext.view(c.id),ai:ai.result(c.id)});
        if(!action&&req.method==='PATCH')result=await customerContext.save(c,body,user);
        else if(['message-work','work-record'].includes(action)&&req.method==='POST'){
          if(action==='message-work')await customerContext.workRecords.assign(c,body,user);
          else await customerContext.workRecords.register(c,body,user);
          result=customerContext.view(c.id);
        }
        else if(action==='lookup'&&req.method==='POST')return reply(200,await customerContext.lookup(c,body.query||''));
        else if(action==='link'&&req.method==='POST')result=await customerContext.link(c,body,user);
        else if(action==='refresh'&&req.method==='POST')return reply(200,await customerContext.refresh(c));
        else if(action==='client'&&req.method==='POST')result=await customerContext.createClient(c,body,user);
        else if(action==='control'&&req.method==='POST'){
          if(body.mode==='assisted'&&ai.status().enabled)ai.release(c);
          result=customerContext.control(c,body,user);
          if(body.mode==='human')ai.pause(c.id);
        }
        else if(action==='requests'&&!requestId&&req.method==='POST')result=customerContext.request(c,body,user);
        else if(action==='requests'&&requestId&&req.method==='PATCH')result=customerContext.updateRequest(c,requestId,body,user);
        else if(!result)fail(405,'Método não permitido.');
        setImmediate(()=>customerContext.processQueue().catch(()=>{}));return reply(200,result);
      }
      if(url.pathname==='/api/media'&&req.method==='POST')return reply(201,{attachment:await media.upload(req,url.searchParams)});
      if(url.pathname==='/api/stickers'&&req.method==='GET')return reply(200,{stickers:media.favorites()});
      const mediaMatch=url.pathname.match(/^\/api\/media\/([a-f\d-]{36})\/(content|retry|favorite)$/);
      if(mediaMatch){
        const [,id,action]=mediaMatch;
        if(action==='retry'&&req.method==='POST')return reply(200,{attachment:await media.ensure(id,true)});
        if(action==='favorite'&&req.method==='PATCH'){
          if(typeof body.favorite!=='boolean')fail(400,'Informe se deseja salvar a figurinha.');
          return reply(200,{attachment:media.favorite(id,body.favorite)});
        }
        if(action==='content'&&['GET','HEAD'].includes(req.method)){
          const file=media.content(id),inline=!url.searchParams.has('download')&&['image','sticker','audio'].includes(file.kind);
          res.setHeader('content-security-policy',"default-src 'none'; sandbox; frame-ancestors 'none'");
          const encodedName=encodeURIComponent(file.name).replace(/['()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
          const bytes=Buffer.from(file.data),range=req.headers.range;
          let start=0,end=bytes.length-1,partial=false;
          if(file.kind==='audio'&&range){
            const match=/^bytes=(\d*)-(\d*)$/.exec(range);
            if(!match||(!match[1]&&!match[2])){res.setHeader('content-range','bytes */'+bytes.length);fail(416,'Faixa de áudio inválida.');}
            start=match[1]?Number(match[1]):Math.max(0,bytes.length-Number(match[2]));end=match[1]&&match[2]?Math.min(Number(match[2]),bytes.length-1):bytes.length-1;
            if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=bytes.length){res.setHeader('content-range','bytes */'+bytes.length);fail(416,'Faixa de áudio inválida.');}
            partial=true;res.setHeader('content-range',`bytes ${start}-${end}/${bytes.length}`);
          }
          if(file.kind==='audio')res.setHeader('accept-ranges','bytes');
          res.writeHead(partial?206:200,{'content-type':file.mime,'content-length':end-start+1,'cache-control':'private, no-store','content-disposition':(inline?'inline':'attachment')+`; filename="arquivo"; filename*=UTF-8''${encodedName}`});
          return res.end(req.method==='HEAD'?undefined:bytes.subarray(start,end+1));
        }
        fail(405,'Método não permitido.');
      }
      if (url.pathname === '/api/session/signature' && req.method === 'PATCH') {
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 80 || /[\r\n\x00-\x1f\x7f]/.test(body.name)) fail(400,'Informe o nome do atendente, com até 80 caracteres.');
        const name = body.name.trim();
        run('UPDATE sessions SET signature_name=? WHERE token=?',name,hash(token));
        return reply(200,{signatureName:name});
      }
      if (signupPage || url.pathname.startsWith('/api/whatsapp/signup')) {
        if (user.role !== 'admin') fail(403,'Somente administradores podem preparar a conexão.');
        if (signupPage && req.method === 'GET') {
          const page = url.pathname === '/connect/whatsapp';
          if (page) res.setHeader('content-security-policy', "default-src 'self'; script-src 'self' https://connect.facebook.net; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://www.facebook.com; connect-src 'self' https://www.facebook.com https://graph.facebook.com; frame-src https://www.facebook.com https://web.facebook.com https://business.facebook.com https://staticxx.facebook.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
          res.setHeader('referrer-policy','no-referrer');
          res.writeHead(200,{'content-type':page?'text/html; charset=utf-8':'text/javascript; charset=utf-8','cache-control':'no-store'});
          return res.end(readFileSync(new URL(page?'./public/whatsapp-signup.html':'./public/whatsapp-signup.mjs',import.meta.url)));
        }
        if (url.pathname === '/api/whatsapp/signup' && req.method === 'GET') return reply(200,signup.status(origin));
        if (url.pathname === '/api/whatsapp/signup/start' && req.method === 'POST') return reply(201,signup.start(hash(token),origin));
        if (url.pathname === '/api/whatsapp/signup/complete' && req.method === 'POST') return reply(200,await signup.complete(hash(token),origin,body));
        fail(405,'Método não permitido.');
      }
      if(url.pathname==='/api/coexistence/verify'&&req.method==='POST'){
        if(user.role!=='admin')fail(403,'Somente administradores podem conferir a coexistência.');
        return reply(200,await coexistenceDiagnostics.inspect());
      }
      if(url.pathname==='/api/connection-status' && req.method==='GET'){
        if(user.role!=='admin')fail(403,'Somente administradores podem consultar a configuração.');
        const required=['WHATSAPP_PHONE_NUMBER_ID','WHATSAPP_ACCESS_TOKEN','META_APP_SECRET','WEBHOOK_VERIFY_TOKEN','META_GRAPH_VERSION'];
        const businessAppEchoes=get("SELECT COUNT(*) AS recorded,MAX(created) AS lastMessageAt FROM messages WHERE direction='out' AND agent_name='Aplicativo Business (atendente não identificado)'");
        const businessAppNotionEvents=all("SELECT sync_state,COUNT(*) AS count FROM service_events WHERE event_key LIKE 'business-app:%' GROUP BY sync_state ORDER BY sync_state");
        const coexistenceObservations=all('SELECT field,deliveries,last_seen AS lastSeenAt FROM whatsapp_coexistence_observations ORDER BY field');
        return reply(200,{mode:live?'live':'demo',credentialsConfigured:!!ready,connectionVerified:false,missing:required.filter(name=>!config[name]),webhookPath:'/webhooks/whatsapp',publicHttps:origin.startsWith('https://'),webhook,businessAppEchoes,businessAppNotionEvents,coexistenceObservations,historyBackfillImplemented:false,contactSyncImplemented:true,lastSendFailure});
      }
      if (url.pathname==='/api/logout' && req.method==='POST') {
        if(token)run('DELETE FROM sessions WHERE token=?',hash(token));
        res.setHeader('set-cookie','central_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');return reply(200,{ok:true});
      }
      if (url.pathname==='/api/state' && req.method==='GET') {
        tick();
        const groups=user.role==='admin'&&groupHistory?groupHistory.inbox():[];
        return reply(200,{incomingCursor:get('SELECT COALESCE(MAX(sequence),0) AS n FROM incoming_receipts').n,user,mode:live?'live':'demo',connected:!!ready,externalAlerts:!!config.ALERT_WEBHOOK_URL,agents:all('SELECT id,name,email,role,active FROM agents'),contacts:all('SELECT * FROM contacts ORDER BY name COLLATE NOCASE'),conversations:all('SELECT * FROM conversations ORDER BY updated DESC').map(c=>{const matches=matchingPhones('contacts',c.phone);return {...c,contact_id:matches.length===1?matches[0].id:null};}),groups,messages:[...media.messages(all('SELECT * FROM messages ORDER BY created')),...manualHistory.messages()].sort((a,b)=>a.created-b.created),suppliers:suppliers.status(),mediaStorage:media.stats(),contexts:all('SELECT conversation_id,client_name,kind,mode,version FROM conversation_context'),notion:customerContext.status(),ai:ai.status(),internalTools:user.role==='admin'?{groupsEnabled,integrations:{chatgptOAuth:chatgptAuth.enabled,notionMcp:centralMCP.status().enabled,notionAgent:operatorChat.status().enabled,groups:groupPilot.status()},directionDecisions:directionDecisions.canReview(user),templates:templateResumption.status(),globalContext:globalContext.status()}:null,settings:get('SELECT minutes FROM settings WHERE id=1')});
      }
      if (url.pathname === '/api/contacts' && req.method === 'GET') return reply(200,{contacts:all('SELECT * FROM contacts ORDER BY name COLLATE NOCASE')});
      const contactMatch=url.pathname.match(/^\/api\/contacts\/([^/]+)$/);
      if ((url.pathname === '/api/contacts' && req.method === 'POST') || (contactMatch && req.method === 'PATCH')) {
        const existing=contactMatch?get('SELECT * FROM contacts WHERE id=?',contactMatch[1]):null;
        if(contactMatch&&!existing)fail(404,'Contato não encontrado.');
        const name=body.name,email=body.email??existing?.email??'',notes=body.notes??existing?.notes??'';
        const phone=body.phone===undefined?existing?.phone:normalizeContactPhone(body.phone);
        if(typeof name!=='string'||!name.trim()||name.trim().length>120)fail(400,'Informe o nome do contato, com até 120 caracteres.');
        if(!phone||!(/^[1-9]\d{7,14}$/).test(phone))fail(400,'Informe o telefone com código do país e DDD, por exemplo +55 44 99999-9999.');
        if(existing&&!samePhone(phone,existing.phone))fail(400,'Para outro número, cadastre um novo contato. O histórico permanece vinculado ao número original.');
        if(typeof email!=='string'||email.length>254||(email.trim()&&!(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).test(email.trim())))fail(400,'Informe um e-mail válido ou deixe o campo vazio.');
        if(typeof notes!=='string'||notes.length>2000)fail(400,'Use até 2000 caracteres nas observações.');
        if(matchingPhones('contacts',phone).some(row=>row.id!==existing?.id))fail(409,'Esse telefone já está salvo nos contatos, possivelmente em outro formato.');
        const id=existing?.id||randomUUID(),at=now();
        db.exec('BEGIN');
        try{
          if(existing)run('UPDATE contacts SET name=?,email=?,notes=?,updated=? WHERE id=?',name.trim(),email.trim(),notes.trim(),at,id);
          else run('INSERT INTO contacts(id,name,phone,email,notes,created,updated) VALUES(?,?,?,?,?,?,?)',id,name.trim(),phone,email.trim(),notes.trim(),at,at);
          for(const chat of matchingPhones('conversations',phone))run('UPDATE conversations SET name=? WHERE id=?',name.trim(),chat.id);
          db.exec('COMMIT');
        }catch(error){db.exec('ROLLBACK');throw error;}
        return reply(existing?200:201,{contact:get('SELECT * FROM contacts WHERE id=?',id)});
      }
      if(url.pathname==='/api/conversations'&&req.method==='POST'){
        const contact=get('SELECT * FROM contacts WHERE id=?',clean(body.contactId,80));
        if(!contact)fail(404,'Selecione um contato salvo.');
        let conversation=uniquePhone('conversations',contact.phone);
        if(!conversation){
          const id=randomUUID();run('INSERT INTO conversations(id,name,phone,updated) VALUES(?,?,?,?)',id,contact.name,contact.phone,now());
          conversation=get('SELECT * FROM conversations WHERE id=?',id);
          return reply(201,{conversation});
        }
        return reply(200,{conversation});
      }
      if (url.pathname==='/api/settings' && req.method==='PATCH') {
        if(user.role!=='admin')fail(403,'Somente administradores podem configurar a central.');
        const minutes=Number(body.minutes);if(!Number.isInteger(minutes)||minutes<1||minutes>1440)fail(400,'Use um prazo de 1 a 1440 minutos.');
        run('UPDATE settings SET minutes=? WHERE id=1',minutes);return reply(200,{ok:true});
      }
      if (url.pathname==='/api/agents' && req.method==='POST') {
        if(user.role!=='admin')fail(403,'Somente administradores podem cadastrar atendentes.');
        const name=clean(body.name,80),email=clean(body.email).toLowerCase();
        if(!name||!email.includes('@')||typeof body.password!=='string'||!body.password.length||body.password.length>512)fail(400,'Informe nome, e-mail e senha.');
        if(get('SELECT id FROM agents WHERE email=?',email))fail(409,'Já existe um atendente com esse e-mail.');
        run('INSERT INTO agents(id,name,email,password,role) VALUES(?,?,?,?,?)',randomUUID(),name,email,await passwordHash(body.password),'agent');return reply(201,{ok:true});
      }
      const agentMatch=url.pathname.match(/^\/api\/agents\/([^/]+)$/);
      if(agentMatch && req.method==='PATCH') {
        if(user.role!=='admin')fail(403,'Somente administradores podem editar atendentes.');
        const a=get('SELECT * FROM agents WHERE id=?',agentMatch[1]);if(!a)fail(404,'Atendente não encontrado.');
        const name=clean(body.name,80);if(!name)fail(400,'Informe o nome da assinatura.');
        run('UPDATE agents SET name=? WHERE id=?',name,a.id);return reply(200,{ok:true});
      }
      const chatMatch=url.pathname.match(/^\/api\/conversations\/([^/]+)(\/messages)?$/);
      if(chatMatch) {
        const c=get('SELECT * FROM conversations WHERE id=?',chatMatch[1]);if(!c)fail(404,'Conversa não encontrada.');
        if(req.method==='PATCH'&&!chatMatch[2]) {
          const owner=body.owner_id===null?null:body.owner_id;
          if(owner && !get('SELECT id FROM agents WHERE id=? AND active=1',owner))fail(400,'Atendente inválido.');
          const status=body.status || c.status;if(!['open','closed'].includes(status))fail(400,'Situação inválida.');
          const follow=body.followup_at===null?null:body.followup_at===undefined?c.followup_at:Number(body.followup_at);
          if(body.followup_at!==undefined&&follow!==null&&(!Number.isFinite(follow)||follow<=now()))fail(400,'Escolha uma data futura para o retorno.');
          if(status==='closed'||body.owner_id!==undefined)ai.pause(c.id);
          run('UPDATE conversations SET owner_id=?,status=?,followup_at=?,updated=? WHERE id=?',owner===undefined?c.owner_id:owner,status,follow,now(),c.id);return reply(200,{ok:true});
        }
        if(req.method==='POST'&&chatMatch[2]) {
          const text=clean(body.text,3900),requestId=clean(body.requestId,80),attachmentId=clean(body.attachmentId,80);
          if((!text&&!attachmentId)||!requestId)fail(400,'Escreva uma mensagem ou selecione um anexo.');
          const previous=get('SELECT * FROM messages WHERE request_id=?',requestId);
          if(previous) {if(previous.conversation_id!==c.id||previous.agent_id!==user.id)fail(409,'Identificador de envio já utilizado.');return reply(200,{message:media.messages([previous])[0]});}
          const attachment=attachmentId?media.find(attachmentId):null;
          if(attachmentId&&(!attachment||attachment.state!=='ready'))fail(409,'Selecione um anexo disponível.');
          if(attachment&&text.length+user.signatureName.length+2>1024)fail(400,'A legenda do anexo deve ter até 1024 caracteres, incluindo a assinatura.');
          if(['sticker','audio'].includes(attachment?.kind)&&text)fail(400,'Envie o áudio ou figurinha sem legenda. A mensagem de texto pode ser enviada separadamente.');
          if(c.status!=='open')fail(409,'Reabra a conversa antes de responder.');
          if(live&&!ready)fail(503,'A conexão com o WhatsApp ainda não foi configurada.');
          if(live&&(!c.last_inbound||now()-c.last_inbound>=24*3600000))fail(409,'A janela de 24 horas terminou. O retorno pela API exige um modelo aprovado; use o aplicativo Business para este contato.');
          ai.pause(c.id);
          const id=randomUUID(),at=now(),signed=`*${user.signatureName}:* ${text||({image:'[Imagem]',document:'[Documento]',sticker:'[Figurinha]',audio:'[Áudio]'})[attachment?.kind]}`;
          run('INSERT INTO messages(id,conversation_id,request_id,direction,body,agent_id,agent_name,status,created) VALUES(?,?,?,?,?,?,?,?,?)',id,c.id,requestId,'out',signed,user.id,user.signatureName,live?'sending':'simulated',at);
          if(attachment)media.link(id,attachmentId);
          if(live) {
            let response;
            try {
              const content=attachment?await media.payload(attachmentId,signed):{type:'text',text:{body:signed}};
              response=await transport(`https://graph.facebook.com/${config.META_GRAPH_VERSION}/${config.WHATSAPP_PHONE_NUMBER_ID}/messages`,{method:'POST',headers:{authorization:`Bearer ${config.WHATSAPP_ACCESS_TOKEN}`,'content-type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',to:c.phone,...content}),signal:AbortSignal.timeout(15000)});
              const result=await response.json();
              if(!response.ok||!result.messages?.[0]?.id) {
                lastSendFailure={at:now(),source:'api',code:metaCode(result.error?.code)};
                run("UPDATE messages SET status='failed' WHERE id=?",id);
                fail(502,'O WhatsApp recusou o envio.'+(lastSendFailure.code?' Código Meta: '+lastSendFailure.code+'.':'')+' A conversa continua pendente.');
              }
              const pid=result.messages[0].id;
              const echoed=get('SELECT id FROM messages WHERE provider_id=?',pid);
              if(echoed&&echoed.id!==id)run('DELETE FROM messages WHERE id=?',echoed.id);
              run("UPDATE messages SET status='sent',provider_id=? WHERE id=?",pid,id);
            } catch(e) {
              if(e.status){run("UPDATE messages SET status='failed' WHERE id=?",id);throw e;}
              lastSendFailure={at:now(),source:'transport',code:null};
              run("UPDATE messages SET status='unknown' WHERE id=?",id);fail(502,'Não foi possível confirmar o envio. Confira no Business antes de tentar novamente; a pendência foi mantida.');
            }
          }
          // Clear only the inbound message observed before this send started.
          // A new reply arriving while the provider request is in flight stays pending.
          run("UPDATE conversations SET pending_since=CASE WHEN last_received IS ? THEN NULL ELSE pending_since END,owner_id=COALESCE(owner_id,?),updated=MAX(updated,?) WHERE id=?",c.last_received,user.id,at,c.id);
          return reply(201,{message:media.messages([get('SELECT * FROM messages WHERE id=?',id)])[0]});
        }
      }
      if (url.pathname==='/api/demo/incoming' && req.method==='POST') {
        if(live)fail(403,'A simulação está desativada no modo real.');
        const at=now(),id=randomUUID(),text=clean(body.text,4096)||'Olá! Preciso de atendimento.';
        let c=body.conversation_id?get('SELECT * FROM conversations WHERE id=?',clean(body.conversation_id,80)):null;
        if(body.conversation_id&&!c)fail(404,'Conversa não encontrada.');
        if(!c){const phone=String(5500000000000+Math.floor(Math.random()*100000));run('INSERT INTO conversations(id,name,phone,updated) VALUES(?,?,?,?)',id,clean(body.name)||'Cliente de exemplo',phone,at);c=get('SELECT * FROM conversations WHERE id=?',id);}
        const received=run("INSERT INTO messages(id,conversation_id,direction,body,status,created) VALUES(?,?,'in',?,'received',?)",randomUUID(),c.id,text,at).lastInsertRowid;
        run("UPDATE conversations SET last_inbound=?,last_received=?,pending_since=COALESCE(pending_since,?),updated=?,status='open' WHERE id=?",at,received,at,at,c.id);
        return reply(201,{ok:true,id:c.id});
      }
      fail(404,'Recurso não encontrado.');
    } catch(error) {
      if(url.pathname==='/webhooks/whatsapp' && req.method==='POST') {
        webhook.rejectedRequests++;webhook.lastCompletedAt=now();
        webhook.lastResult=error.webhookReason || (error.status===413?'payload_too_large':'processing_error');
      }
      if(res.headersSent){res.destroy();return;}
      const status=error.status || 500;
      reply(status,{error:status<500||error.status?error.message:'Não foi possível concluir esta ação.'});
    }
  }
  const server=http.createServer(handler);
  const aiTimer=setInterval(()=>ai.process().catch(()=>{}),1500);aiTimer.unref();
  let delivering=false;
  const timer=setInterval(async()=>{
    if(delivering)return;
    delivering=true;
    try{await deliverAlerts();await media.processPending();await customerContext.processLookups();await customerContext.processQueue();await suppliers.process();}catch{console.error('Falha ao verificar lembretes, anexos ou integração.');}finally{delivering=false;}
  },60000);
  timer.unref();
  return {server,db,intake,tick,deliverAlerts,media,customerContext,globalContext,ai,suppliers,directionDecisions,templateResumption,manualHistory,groupHistory,groupPilot,operatorChat,close:()=>{
    clearInterval(timer);
    clearInterval(aiTimer);
    return new Promise((resolve,reject)=>server.close(async error=>{
      await media.close();
      await ai.close();
      await operatorChat.close();
      await customerContext.close();
      await suppliers.close();
      db.close();
      if(error&&error.code!=='ERR_SERVER_NOT_RUNNING')reject(error);else resolve();
    }));
  }};
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const central=createCentral();
  let previousHealth='';
  function reportGroupHealth(){
    const {enabled,devices,allGroups,lastEventAt,received,duplicates}=central.groupPilot.status();
    const key=JSON.stringify(devices?.map(d=>[d.state,d.queued>0])??'disabled');
    if(key===previousHealth)return;
    previousHealth=key;
    console.info('group-health',JSON.stringify({enabled,devices,allGroups,lastEventAt,received,duplicates}));
  }
  reportGroupHealth();
  setInterval(reportGroupHealth,60000).unref();
  const port=Number(process.env.PORT||3000),host=process.env.HOST||'127.0.0.1';
  central.server.listen(port,host,()=>console.log(`Central de atendimento iniciada na porta ${port}; modo ${process.env.WHATSAPP_MODE==='live'?'real':'demonstração'}.`));
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>central.close().then(()=>process.exit(0)));
}

