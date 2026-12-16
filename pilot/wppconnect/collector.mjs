import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdirSync,chmodSync,writeFileSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {createGroupCollector,probeCollector} from '../../group-pilot.mjs';

// Explicitly launched on the private pilot computer, never by npm start at root.
if(process.env.GROUP_COLLECTOR_ENABLED!=='true')throw Error('Coletor desligado. Configure o piloto privado antes de iniciar.');
const session=process.env.GROUP_PILOT_SESSION||'';
const expectedAccount=process.env.GROUP_PILOT_EXPECTED_ACCOUNT||'';
const discovery=process.argv.includes('--discover');
const reuseOnly=process.env.GROUP_PILOT_REUSE_ONLY==='true';
const groupName=process.env.GROUP_PILOT_DISCOVERY_NAME?.trim();
if(!/^[a-zA-Z0-9_-]{1,64}$/.test(session)||!/^\d{5,30}@(c\.us|lid)$/.test(expectedAccount))throw Error('Configure a sessão e a identidade esperada do aparelho.');
if(discovery&&!groupName)throw Error('Informe o nome exato do grupo autorizado em GROUP_PILOT_DISCOVERY_NAME.');
const allowedAccounts=new Set([expectedAccount]);
// A legacy Brazilian mobile number and its ninth-digit form identify the same line.
if(/^55[1-9]\d[6-9]\d{7}@c\.us$/.test(expectedAccount))allowedAccounts.add(expectedAccount.slice(0,4)+'9'+expectedAccount.slice(4));
const accountDirectory=createHash('sha256').update(JSON.stringify([session,expectedAccount])).digest('hex').slice(0,24);
const directory=resolve(process.env.GROUP_PILOT_PRIVATE_DIR||'private',accountDirectory);
mkdirSync(directory,{recursive:true,mode:0o700});chmodSync(directory,0o700);
process.umask(0o077);
const qrFile=resolve(directory,'pairing.png');
const target=discovery?null:new URL(process.env.GROUP_PILOT_TARGET);
const localTarget=target&&['127.0.0.1','localhost','[::1]'].includes(target.hostname);
const targetId=target&&createHash('sha256').update(target.href).digest('hex').slice(0,16);
const outboxFile=localTarget?'outbox.sqlite':`outbox-${targetId}.sqlite`;
const db=discovery?null:new DatabaseSync(resolve(directory,outboxFile));
const collector=discovery?null:createGroupCollector(db,{
 session,
 allGroups:process.env.GROUP_PILOT_ALL_GROUPS==='true',
 bindings:process.env.GROUP_PILOT_BINDINGS_JSON,
 key:String(process.env.GROUP_PILOT_KEY||''),
 target:target.href
});
const executablePath=process.env.GROUP_PILOT_CHROME_PATH;
let client,timer,closing=false,ticking=null,stage='carregamento do SDK';
try{
 // Load the SDK only after validation. A broken configuration must not start pairing.
 const require=createRequire(import.meta.url);
 const sdk='@wppconnect-team/wppconnect';
 const {create}=require(sdk);
 const {createLogger}=createRequire(require.resolve(sdk))('winston');
 stage='abertura do WhatsApp Web';
 client=await create({
  session,
  folderNameToken:resolve(directory,'tokens'),
  puppeteerOptions:{userDataDir:resolve(directory,'browser'),pipe:true,...(executablePath?{executablePath}:{})},
  useChrome:!executablePath,headless:true,logQR:false,disableWelcome:true,updatesLog:false,
  disableGoogleAnalytics:true,debug:false,autoClose:reuseOnly?45000:300000,
  deviceName:'Domum - piloto de grupos',logger:createLogger({silent:true}),
  catchQR:base64=>{
   if(reuseOnly)return;
   const matched=/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(base64||'');
   if(!matched)throw Error('QR em formato inesperado.');
   writeFileSync(qrFile,Buffer.from(matched[1],'base64'),{mode:0o600});
   console.info('QR disponivel no arquivo privado de emparelhamento. Nao compartilhe esse arquivo.');
  }
 });
 stage='verificação da conta de teste';
 const account=await client.getWid();
 const otherIdentity=expectedAccount.endsWith('@c.us')?'phoneNumber':'lid';
 const linkedIdentity=allowedAccounts.has(account)?null:await client.getPnLidEntry(account);
 if(!allowedAccounts.has(account)&&!allowedAccounts.has(linkedIdentity?.[otherIdentity]?._serialized))throw Error('Aparelho diferente do autorizado.');
 if(discovery){
  stage='localização do grupo selecionado';
  const groups=await client.page.evaluate(async requestedName=>{
   const normalize=value=>typeof value==='string'?value.normalize('NFC').replace(/[\u200e\u200f\u202a-\u202e]/g,'').replace(/\s+/g,' ').trim().toLocaleLowerCase('pt-BR'):'';
   const options={onlyGroups:true,ignoreGroupMetadata:true};
   const listings=await Promise.allSettled([WPP.chat.list(options),WPP.chat.list({...options,onlyArchived:true})]);
   const groups=listings.flatMap(result=>result.status==='fulfilled'?result.value:[]);
   const matches=new Set();
   for(const group of groups){
    const names=[group.name,group.formattedTitle,group.groupMetadata?.subject];
    if(!names.some(name=>normalize(name)===normalize(requestedName)))continue;
    const id=group.id?._serialized??group.id?.toString();
    if(/^[0-9]{5,30}(?:-[0-9]{5,20})?@g\.us$/.test(id||''))matches.add(id);
   }
   return {matches:[...matches],groups:groups.length,queries:listings.filter(result=>result.status==='fulfilled').length};
  },groupName);
  console.info(`Busca do grupo autorizado: ${groups.queries} consultas, ${groups.groups} entradas, ${groups.matches.length} correspondências.`);
  const [jid]=groups.matches.length===1?groups.matches:[];
  if(!/^[0-9]{5,30}(?:-[0-9]{5,20})?@g\.us$/.test(jid||''))throw Error('O nome deve identificar um único grupo da conta.');
  writeFileSync(resolve(directory,'groups.json'),JSON.stringify([{jid,name:groupName}]),{mode:0o600});
  await client.close();rmSync(qrFile,{force:true});
  console.info('Grupo autorizado identificado no arquivo privado groups.json.');
 }else{
 stage='inscrição para receber mensagens novas';
 await client.onAnyMessage(message=>collector.accept(message.fromMe===true&&!message.author?{...message,author:account}:message));
 await client.onStateChange(state=>collector.setConnected(state==='CONNECTED'));
 const tick=()=>{
  if(ticking||closing)return ticking;
  ticking=(async()=>{
   try{collector.setConnected(await probeCollector(()=>client.getConnectionState())==='CONNECTED');}catch{collector.setConnected(false);}
   if(collector.state().connected)rmSync(qrFile,{force:true});
   await collector.flush();
   const health=collector.state();
   console.info(new Date().toLocaleTimeString(),health.connected?'WhatsApp conectado':'WhatsApp sem sinal','Fila',health.queued,'Aguardando nova tentativa',health.deferred,'Lacunas',health.gaps,'Central',health.delivery);
   try{
    await collector.syncTitles(ids=>probeCollector(()=>client.page.evaluate(async pending=>{
     const wanted=new Set(pending);
     const names=new Map();
     const options={onlyGroups:true,ignoreGroupMetadata:true};
     const lists=await Promise.allSettled([WPP.chat.list(options),WPP.chat.list({...options,onlyArchived:true})]);
     for(const list of lists){
      if(list.status!=='fulfilled')continue;
      for(const chat of list.value){
       const jid=chat.id?._serialized??chat.id?.toString();
       if(!wanted.has(jid))continue;
       const name=[chat.groupMetadata?.subject,chat.name,chat.formattedTitle]
        .find(value=>typeof value==='string'&&value.trim()&&!value.endsWith('@g.us'));
       if(name)names.set(jid,name.trim().slice(0,100));
      }
     }
     return Array.from(names,([jid,name])=>({jid,name}));
    },ids)));
   }catch{console.warn('Nova tentativa de identificar grupos no proximo ciclo.');}
  })().finally(()=>{ticking=null;});return ticking;
 };
 const poll=()=>tick().catch(()=>console.warn('Falha de leitura. Nova tentativa em 30 segundos.'));
 await poll();
 timer=setInterval(()=>{void poll();},30000);
 console.info(process.env.GROUP_PILOT_ALL_GROUPS==='true'?'Todos os grupos com mensagens novas':'Apenas grupos selecionados');
 const stop=async()=>{
  if(closing)return;closing=true;clearInterval(timer);collector.stop();await ticking;
  await collector.flush();await client.close();db.close();rmSync(qrFile,{force:true});
 };
 const handleStop=()=>{void stop().catch(()=>{console.error('Encerramento incompleto; confira o processo privado.');process.exitCode=1;});};
 process.once('SIGINT',handleStop);process.once('SIGTERM',handleStop);
 }
}catch{
 collector?.stop();clearInterval(timer);if(client)await client.close().catch(()=>{});
 db?.close();rmSync(qrFile,{force:true});
 console.error(`Coletor interrompido na etapa de ${stage}.`);
 process.exitCode=1;
}

