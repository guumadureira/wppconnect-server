import {createHash} from 'node:crypto';
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i,id=/^[A-Za-z0-9!_-]{8,200}$/;
const client=/^https:\/\/chatgpt\.com\/oauth\/[A-Za-z0-9_-]{1,96}\/client\.json$/;
const hash=b=>createHash('sha256').update(b).digest('hex');
const hardLimit=20_000_000;
const cleanName=s=>typeof s==='string'&&s.length<=150&&/^[\p{L}\p{N} _().-]+$/u.test(s)&&!s.startsWith('.')&&!s.endsWith('.')&&!s.endsWith(' ')&&!/^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(s);
const pathSafe=s=>typeof s==='string'&&/^\/02_Engenharia\/10_Serviços_Gerais\/[^/]+(?:\/[^/]+)*$/u.test(s)&&s.split('/').slice(1).every(x=>cleanName(x)&&!/(backup|diretoria|restrito|financeiro|sigiloso)/i.test(x));

export function archivePolicy(config={}){
  const tenant=String(config.ARCHIVE_GRAPH_TENANT||''),app=String(config.ARCHIVE_GRAPH_CLIENT||''),secret=String(config.ARCHIVE_GRAPH_SECRET||'');
  const host=String(config.ARCHIVE_SHAREPOINT_HOST||''),drive=String(config.ARCHIVE_DRIVE_ID||''),clientId=String(config.ARCHIVE_CHATGPT_CLIENT_ID||'');
  let folders=[];try{folders=JSON.parse(config.ARCHIVE_FOLDER_ALLOWLIST||'[]');}catch{}
  const checked=Array.isArray(folders)&&folders.length>0&&folders.length<=100&&folders.every(f=>f&&Object.keys(f).sort().join(',')==='conversationId,folderId,path'&&uuid.test(f.conversationId)&&id.test(f.folderId)&&pathSafe(f.path))&&new Set(folders.map(f=>f.conversationId+'|'+f.folderId)).size===folders.length;
  const enabled=String(config.ARCHIVE_ENABLED)==='true'&&uuid.test(tenant)&&uuid.test(app)&&secret.length>=16&&/^[a-z0-9-]+\.sharepoint\.com$/.test(host)&&id.test(drive)&&client.test(clientId)&&checked;
  return {enabled,tenant,app,secret,host,drive,clientId,folders:enabled?folders:[],stamp:enabled?hash(JSON.stringify([tenant,app,host,drive,clientId,folders,hash(secret)])):null};
}
export function createSharePointArchive(config,transport=fetch){
  const p=archivePolicy(config);
  const safeUrl=raw=>{let u;try{u=new URL(raw);}catch{fail(502,'URL de transferência inválida.');}if(u.protocol!=='https:'||u.hostname!==p.host||u.port||u.username||u.password||u.hash)fail(502,'Host de transferência não autorizado.');return u.href;};
  const call=async(url,options)=>{try{return await transport(url,{...options,redirect:'manual',signal:AbortSignal.timeout(30000)});}catch{fail(502,'Transferência interrompida. Repita a mesma solicitação para reconciliar.');}};
  const json=async(r)=>{try{return await r.json();}catch{fail(502,'Resposta Microsoft inválida.');}};
  const token=async()=>{const r=await call('https://login.microsoftonline.com/'+p.tenant+'/oauth2/v2.0/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:p.app,client_secret:p.secret,scope:'https://graph.microsoft.com/.default',grant_type:'client_credentials'})});if(!r.ok)fail(502,'Autorização Microsoft indisponível.');const data=await json(r);if(typeof data.access_token!=='string'||!data.access_token)fail(502,'Autorização Microsoft inválida.');return data.access_token;};
  const segment=encodeURIComponent;
  const base='https://graph.microsoft.com/v1.0/drives/'+segment(p.drive)+'/items/';
  const validateItem=(item,folderId,name)=>{if(!item||!id.test(item.id||'')||item.parentReference?.driveId!==p.drive||item.parentReference?.id!==folderId||item.name!==name||!item.file||item.remoteItem)fail(409,'Arquivo retornado fora do destino previsto.');};
  const verify=async(item,folderId,name,bytes,graph,compareOnly=false)=>{validateItem(item,folderId,name);if(item.size!==bytes.length){if(compareOnly)return null;fail(409,'Arquivo existente com conteúdo diferente. Nenhuma sobrescrita.');}let r=await graph(base+segment(item.id)+'/content');if(r.status===302){r=await call(safeUrl(r.headers.get('location')),{method:'GET'});}if(!r.ok)fail(502,'Não foi possível verificar o original arquivado.');let count=0;const digest=createHash('sha256');for await(const chunk of r.body||[]){count+=chunk.length;if(count>bytes.length){await r.body?.cancel?.().catch(()=>{});if(compareOnly)return null;fail(409,'Arquivo existente com conteúdo diferente. Nenhuma sobrescrita.');}digest.update(chunk);}if(count!==bytes.length||digest.digest('hex')!==hash(bytes)){if(compareOnly)return null;fail(409,'Arquivo existente com conteúdo diferente. Nenhuma sobrescrita.');}return {itemId:item.id,sha256:hash(bytes),tamanho:bytes.length,nome:name,folderId};};
  async function archive(source,folderId,authorizeAgain=()=>{}){
    if(!p.enabled)fail(403,'Arquivamento não configurado.');
    const target=p.folders.find(f=>f.conversationId===source.conversationId&&f.folderId===folderId);
    if(!target)fail(403,'Conversa e pasta não autorizadas para arquivamento.');
    const bytes=source.bytes;if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>hardLimit||!uuid.test(source.mediaId)||!cleanName(source.row.name))fail(400,'Arquivo ou nome inválido.');
    const name=source.mediaId+'--'+source.row.name;
    const bearer=await token();
    const graph=async(url,opts={})=>call(url,{...opts,headers:{authorization:'Bearer '+bearer,...opts.headers}});
    async function confirmFolder(){authorizeAgain();const r=await graph(base+segment(folderId));if(!r.ok)fail(403,'Pasta não acessível.');const x=await json(r);const path=x.parentReference?.path;if(x.id!==folderId||!x.folder||x.remoteItem||x.parentReference?.driveId!==p.drive||typeof path!=='string'||!path.startsWith('/drives/'+p.drive+'/root:')||path.slice(('/drives/'+p.drive+'/root:').length)+'/'+x.name!==target.path)fail(403,'Pasta fora do caminho operacional autorizado.');}
    const url=base+segment(folderId)+':/'+segment(name)+':';
    async function existing(){const r=await graph(url);if(r.status===404)return null;if(!r.ok)fail(502,'Não foi possível conferir duplicidade.');return await json(r);}
    async function findExistingDigest(){
      const r=await graph(base+segment(folderId)+'/children?$select=id,name,size,file,parentReference,remoteItem&$top=100');if(!r.ok)fail(502,'Não foi possível verificar todos os arquivos do destino.');
      const page=await json(r);if(!Array.isArray(page.value)||page['@odata.nextLink']||page.value.length>100)fail(409,'Conferência de duplicidade incompleta: pasta acima do limite.');
      const candidates=page.value.filter(x=>x.file&&x.size===bytes.length);if(candidates.length>12)fail(409,'Muitos arquivos de mesmo tamanho: conferência manual necessária.');
      for(const candidate of candidates){authorizeAgain();const match=await verify(candidate,folderId,candidate.name,bytes,graph,true);if(match)return {...match,estado:'ja_arquivado'};}return null;
    }
    await confirmFolder();
    let item=await existing();
    if(item)return {...await verify(item,folderId,name,bytes,graph),estado:'ja_arquivado'};
    const duplicate=await findExistingDigest();if(duplicate)return duplicate;
    await confirmFolder();
    const s=await graph(url+'/createUploadSession',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({item:{'@microsoft.graph.conflictBehavior':'fail'}})});
    if(s.status===409){item=await existing();if(item)return {...await verify(item,folderId,name,bytes,graph),estado:'ja_arquivado'};}
    if(!s.ok)fail(502,'Microsoft não criou sessão de upload. Não repita com sobrescrita.');
    const session=safeUrl((await json(s)).uploadUrl);
    await confirmFolder();
    const beforeWrite=await findExistingDigest();if(beforeWrite)return beforeWrite;
    authorizeAgain();let uploaded;try{uploaded=await call(session,{method:'PUT',headers:{'content-length':String(bytes.length),'content-range':'bytes 0-'+(bytes.length-1)+'/'+bytes.length,'content-type':'application/octet-stream'},body:bytes});}catch{
      item=await existing();if(item)return {...await verify(item,folderId,name,bytes,graph),estado:'ja_arquivado'};
      fail(502,'Resultado incerto. Repita a mesma solicitação para reconciliar; nunca renomeie.');
    }
    if(uploaded.status===409||uploaded.status>=500){item=await existing();if(item)return {...await verify(item,folderId,name,bytes,graph),estado:'ja_arquivado'};fail(502,'Resultado incerto; repita a mesma solicitação.');}
    if(![200,201].includes(uploaded.status))fail(502,'Upload não concluído; repita a mesma solicitação.');
    item=await json(uploaded);await confirmFolder();
    return {...await verify(item,folderId,name,bytes,graph),estado:'arquivado'};
  }
  return {enabled:p.enabled,archive};
}
