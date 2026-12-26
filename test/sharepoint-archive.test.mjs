import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {archivePolicy,createSharePointArchive} from '../sharepoint-archive.mjs';
const conversationId=randomUUID(),folderId='folderid123',drive='b!drive123456',path='/02_Engenharia/10_Serviços_Gerais/TEST/IMAGENS';
const config={ARCHIVE_ENABLED:'true',ARCHIVE_GRAPH_TENANT:randomUUID(),ARCHIVE_GRAPH_CLIENT:randomUUID(),ARCHIVE_GRAPH_SECRET:'test-only-not-real-secret',ARCHIVE_SHAREPOINT_HOST:'tenant.sharepoint.com',ARCHIVE_DRIVE_ID:drive,ARCHIVE_CHATGPT_CLIENT_ID:'https://chatgpt.com/oauth/test/client.json',ARCHIVE_FOLDER_ALLOWLIST:JSON.stringify([{conversationId,folderId,path}])};
const source={conversationId,mediaId:randomUUID(),row:{name:'img.jpg'},bytes:Buffer.from('test bytes')};
test('configuração incompleta, diretoria/backup, raiz e nome malicioso falham antes de rede',async()=>{
 for(const bad of [{ARCHIVE_ENABLED:'false'},{ARCHIVE_GRAPH_SECRET:''},{ARCHIVE_FOLDER_ALLOWLIST:JSON.stringify([{conversationId,folderId,path:'/02_Engenharia/10_Serviços_Gerais/Backups'}])},{ARCHIVE_FOLDER_ALLOWLIST:JSON.stringify([{conversationId,folderId,path:'/02_Engenharia'}])}]) {
  const c={...config,...bad};assert.equal(archivePolicy(c).enabled,false);
  await assert.rejects(createSharePointArchive(c,()=>assert.fail('network')).archive(source,folderId));
 }
 const a=createSharePointArchive(config,()=>assert.fail('network'));
 await assert.rejects(a.archive({...source,row:{name:'../bad.jpg'}},folderId));
 await assert.rejects(a.archive(source,'otherfolder123'));
});
test('sessão de upload fora do tenant bloqueada, nenhuma transferência',async()=>{
 const a=createSharePointArchive(config,async(url,opts)=>{
   const u=new URL(url); assert.notEqual(u.hostname,'evil.invalid');
   if(u.hostname==='login.microsoftonline.com')return Response.json({access_token:'fake'});
   if(u.pathname.endsWith('/'+folderId))return Response.json({id:folderId,name:'IMAGENS',folder:{},parentReference:{driveId:drive,path:'/drives/'+drive+'/root:'+path.slice(0,-8)}});
   if(u.pathname.endsWith('/children'))return Response.json({value:[]});
   if(u.pathname.endsWith('/createUploadSession'))return Response.json({uploadUrl:'https://evil.invalid/secret'});
   return new Response(null,{status:404});
 });
 await assert.rejects(a.archive(source,folderId),/Host de transferência/);
});

test('reconhece original já arquivado com nome diferente e falha fechado se pasta paginada',async()=>{
 let paged=false, writes=0;
 const candidate={id:'oldfile123',name:'DOMUM-FOTO-01.jpg',size:source.bytes.length,file:{},parentReference:{driveId:drive,id:folderId}};
 const a=createSharePointArchive(config,async(url,opts)=>{
   const u=new URL(url);
   if(u.hostname==='login.microsoftonline.com')return Response.json({access_token:'fake'});
   if(u.hostname==='tenant.sharepoint.com'){assert.equal(opts.headers?.authorization,undefined);return new Response(source.bytes);}
   if(u.pathname.endsWith('/'+folderId))return Response.json({id:folderId,name:'IMAGENS',folder:{},parentReference:{driveId:drive,path:'/drives/'+drive+'/root:'+path.slice(0,-8)}});
   if(u.pathname.endsWith('/children'))return Response.json({value:[candidate],...(paged?{'@odata.nextLink':'https://graph.microsoft.com/next'}:{})});
   if(u.pathname.endsWith('/content'))return new Response(null,{status:302,headers:{location:'https://tenant.sharepoint.com/read'}});
   if(opts.method==='POST'||opts.method==='PUT'){writes++;assert.fail('no write');}
   return new Response(null,{status:404});
 });
 const duplicate=await a.archive(source,folderId);assert.equal(duplicate.estado,'ja_arquivado');assert.equal(duplicate.nome,candidate.name);assert.equal(writes,0);
 paged=true;await assert.rejects(a.archive(source,folderId),/duplicidade incompleta/);assert.equal(writes,0);
});
test('corrida no commit final verifica arquivo concorrente sem sobrescrever',async()=>{
 let saved=false,name='',writes=0;
 const item=()=>({id:'racefile123',name,size:source.bytes.length,file:{},parentReference:{driveId:drive,id:folderId}});
 const a=createSharePointArchive(config,async(url,opts)=>{
   const u=new URL(url);
   if(u.hostname==='login.microsoftonline.com')return Response.json({access_token:'fake'});
   if(u.hostname==='tenant.sharepoint.com'){assert.equal(opts.headers?.authorization,undefined);if(opts.method==='PUT'){saved=true;writes++;return new Response(null,{status:409});}return new Response(source.bytes);}
   if(u.pathname.endsWith('/'+folderId))return Response.json({id:folderId,name:'IMAGENS',folder:{},parentReference:{driveId:drive,path:'/drives/'+drive+'/root:'+path.slice(0,-8)}});
   if(u.pathname.endsWith('/children'))return Response.json({value:saved?[item()]:[]});
   if(u.pathname.endsWith('/createUploadSession'))return Response.json({uploadUrl:'https://tenant.sharepoint.com/session'});
   if(u.pathname.endsWith('/content'))return new Response(null,{status:302,headers:{location:'https://tenant.sharepoint.com/read'}});
   if(u.pathname.endsWith(':')){name=decodeURIComponent(u.pathname.split('/').at(-1).slice(0,-1));return saved?Response.json(item()):new Response(null,{status:404});}
   assert.fail('unexpected request');
 });
 assert.equal((await a.archive(source,folderId)).estado,'ja_arquivado');assert.equal(writes,1);
 assert.equal((await a.archive(source,folderId)).estado,'ja_arquivado');assert.equal(writes,1);
});
