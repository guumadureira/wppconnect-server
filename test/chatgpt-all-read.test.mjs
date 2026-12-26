import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {createCentral} from '../server.mjs';

async function fixture(t,options={}){
  const origin='https://central.example',client=options.archive?'https://chatgpt.com/oauth/archivage/client.json':'https://chatgpt.com/oauth/client.json';
  const redirect='https://chatgpt.com/connector_platform_oauth_redirect',verifier='r'.repeat(43);
  const legacyKey='test-only-legacy-credential-12345678901234567890',calls=[];
  const firstId=randomUUID(),folderId='approvedfolder123',drive='b!driveTest1234',folderPath='/02_Engenharia/10_Serviços_Gerais/26-12-TESTE/IMAGENS';
  const config=options.archive?{ARCHIVE_ENABLED:'true',ARCHIVE_GRAPH_TENANT:randomUUID(),ARCHIVE_GRAPH_CLIENT:randomUUID(),ARCHIVE_GRAPH_SECRET:'synthetic-secret-not-real',ARCHIVE_SHAREPOINT_HOST:'tenant.sharepoint.com',ARCHIVE_DRIVE_ID:drive,ARCHIVE_CHATGPT_CLIENT_ID:client,ARCHIVE_FOLDER_ALLOWLIST:JSON.stringify([{conversationId:firstId,folderId,path:folderPath}])}:{};
  const app=createCentral({ ...config,DATABASE_PATH:':memory:',WHATSAPP_MODE:'demo',PUBLIC_ORIGIN:origin,
    SETUP_TOKEN:'test-setup',CHATGPT_OAUTH_ENABLED:'true',CHATGPT_OAUTH_ADMIN_EMAIL:'admin@example.invalid',
    CHATGPT_OAUTH_READ_ALL_CONTACTS:'true',CENTRAL_MCP_ENABLED:'true',CENTRAL_MCP_TOKEN:legacyKey,
    CENTRAL_MCP_ALLOWED_PHONES:'5544999990001',CENTRAL_MCP_SEND_ENABLED:'true'},async (url,opts)=>{
    if(options.archive&&url!==client)return options.transport(url,opts,{folderId,drive,folderPath});
    calls.push(String(url));assert.equal(url,client,'Somente CIMD fictício pode ser consultado');
    return Response.json({client_id:client,client_name:'ChatGPT',redirect_uris:[redirect],token_endpoint_auth_method:'none'});
  });
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));t.after(()=>app.close());
  const base='http://127.0.0.1:'+app.server.address().port;
  const post=(path,body,headers={})=>fetch(base+path,{method:'POST',redirect:'manual',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  assert.equal((await post('/api/setup',{name:'Admin',email:'admin@example.invalid',password:'test-password-only',setupToken:'test-setup'},{origin})).status,201);
  const ids=[],contacts=[];
  for(let i=0;i<36;i++){
    const id=i===0?firstId:randomUUID(),contactId=randomUUID(),phone='55449876'+String(i).padStart(5,'0');ids.push({id,phone});contacts.push(contactId);
    app.db.prepare('INSERT INTO conversations(id,name,phone,status,updated) VALUES(?,?,?,?,?)').run(id,'Conversa '+i,phone,i===0?'closed':'open',Date.now());
    app.db.prepare('INSERT INTO contacts(id,name,phone,email,notes,created,updated) VALUES(?,?,?,?,?,?,?)').run(contactId,'Contato '+i,phone,'test'+i+'@example.invalid','Observação fictícia',Date.now(),Date.now());
  }
  for(let i=0;i<70;i++)app.db.prepare("INSERT INTO messages(id,conversation_id,direction,body,status,created) VALUES(?,?,'in',?,'received',?)")
    .run(randomUUID(),ids[0].id,'Mensagem fictícia '+i,Date.now()+i);
  const q=new URLSearchParams({response_type:'code',client_id:client,redirect_uri:redirect,resource:origin+'/mcp/chatgpt',scope:options.grant?'central:read central:archive':'central:read',state:'test-state',
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
  const page=await fetch(base+'/oauth/authorize?'+q);assert.equal(page.status,200);
  const html=await page.text();assert.match(html,/todas as conversas e contatos/);
  const ticket=/name="ticket" value="([^"]+)"/.exec(html)[1];
  const approve=await fetch(base+'/oauth/approve',{method:'POST',redirect:'manual',headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({ticket,email:'admin@example.invalid',password:'test-password-only',...(options.grant?{archiveConsent:'yes'}:{})})});assert.equal(approve.status,302);
  const token=await fetch(base+'/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({
    grant_type:'authorization_code',client_id:client,redirect_uri:redirect,resource:origin+'/mcp/chatgpt',code:new URL(approve.headers.get('location')).searchParams.get('code'),code_verifier:verifier})});
  assert.equal(token.status,200);const credential=(await token.json()).access_token;
  const rpc=async(method,params)=>{const response=await post('/mcp/chatgpt',{jsonrpc:'2.0',id:randomUUID(),method,params},
    {authorization:'Bearer '+credential,accept:'application/json'});assert.equal(response.status,200);return response.json();};
  const tool=async(name,args)=>(await rpc('tools/call',{name,arguments:args})).result;
  const legacy=async(name,args)=>{const response=await post('/mcp',{jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}},
    {authorization:'Bearer '+legacyKey,accept:'application/json'});return response.json();};
  return{app,ids,contacts,rpc,tool,legacy,calls,folderId};
}

test('leitura completa pagina conversas e agenda, busca e consulta contato sem criar registros',async t=>{
  const f=await fixture(t);
  const page=(await f.tool('listar_conversas_autorizadas',{})).structuredContent;
  assert.equal(page.total,36);assert.equal(page.conversas.length,30);assert.ok(page.proximaPagina);
  const next=(await f.tool('listar_conversas_autorizadas',{antesDe:page.proximaPagina})).structuredContent;
  assert.equal(next.conversas.length,6);assert.equal(next.proximaPagina,null);
  assert.equal(new Set([...page.conversas,...next.conversas].map(c=>c.conversaId)).size,36);
  const found=(await f.tool('listar_conversas_autorizadas',{busca:'Conversa 35'})).structuredContent;
  assert.equal(found.total,1);assert.equal(found.conversas[0].conversaId,f.ids[35].id);
  const agenda=(await f.tool('listar_contatos',{})).structuredContent;
  assert.equal(agenda.total,36);assert.equal(agenda.contatos.length,30);
  const remaining=(await f.tool('listar_contatos',{antesDe:agenda.proximaPagina})).structuredContent;assert.equal(remaining.contatos.length,6);
  const contact=(await f.tool('consultar_contato',{contatoId:f.contacts[3]})).structuredContent;
  assert.equal(contact.email,'test3@example.invalid');assert.equal(contact.observacoes,'Observação fictícia');
  assert.equal((await f.tool('listar_contatos',{busca:'Contato 35'})).structuredContent.total,1);
  assert.equal((await f.tool('listar_contatos',{antesDe:randomUUID()})).isError,true);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n,36);
});

test('administrador lê histórico de qualquer conversa enquanto o canal legado mantém a lista própria',async t=>{
  const f=await fixture(t),id=f.ids[0].id;
  const client=randomUUID(),checkedAt=Date.parse('2026-10-30T14:38:00.000Z');
  f.app.db.prepare('INSERT INTO conversation_context(conversation_id,client_id,checked_at,snapshot,updated) VALUES(?,?,?,?,?)').run(id,client,checkedAt,JSON.stringify({restrictedHandle:'Conteúdo interno indevido'}),Date.now());
  const state=(await f.tool('consultar_conversa',{conversaId:id})).structuredContent;
  assert.equal(state.situacao,'closed');assert.equal(state.mensagens.length,30);
  assert.equal(state.clienteNotionId,client);
  assert.equal(state.clienteNotionUrl,'https://app.notion.com/p/'+client.replaceAll('-',''));
  assert.equal(state.contextoNotionConferidoEm,'2026-10-30T14:38:00.000Z');
  assert.doesNotMatch(JSON.stringify(state),/Conteúdo interno indevido/);
  const unlinked=(await f.tool('consultar_conversa',{conversaId:f.ids[1].id})).structuredContent;
  assert.equal(unlinked.clienteNotionUrl,null);assert.equal(unlinked.contextoNotionConferidoEm,null);
  const first=(await f.tool('consultar_historico',{conversaId:id})).structuredContent;
  const second=(await f.tool('consultar_historico',{telefone:f.ids[0].phone,antesDe:first.proximaPagina})).structuredContent;
  const third=(await f.tool('consultar_historico',{conversaId:id,antesDe:second.proximaPagina})).structuredContent;
  assert.equal(first.mensagens.length,30);assert.equal(second.mensagens.length,30);assert.equal(third.mensagens.length,10);
  assert.equal(third.proximaPagina,null);
  assert.equal((await f.tool('consultar_historico',{conversaId:f.ids[1].id,antesDe:first.proximaPagina})).isError,true);
  assert.equal((await f.legacy('consultar_conversa',{telefone:f.ids[0].phone})).result.isError,true);
  assert.equal((await f.legacy('consultar_conversa',{conversaId:id})).result.isError,true);
  assert.equal((await f.legacy('listar_contatos',{})).result.isError,true);
});

test('leitura completa de anexos mantém vínculo entre URI, mensagem e conversa',async t=>{
  const f=await fixture(t),message=f.app.db.prepare('SELECT id FROM messages WHERE conversation_id=? LIMIT 1').get(f.ids[0].id);
  const media=f.app.media.store('document','application/pdf','teste.pdf',Buffer.from('%PDF-1.4 test'));f.app.media.link(message.id,media.id);
  const files=(await f.tool('listar_arquivos_recebidos',{conversaId:f.ids[0].id})).structuredContent;
  assert.equal(files.arquivos.length,1);
  const read=await f.rpc('resources/read',{uri:files.arquivos[0].uri});assert.ok(read.result.contents[0].blob);
  const wrong=files.arquivos[0].uri.replace(f.ids[0].id,f.ids[1].id);
  assert.ok((await f.rpc('resources/read',{uri:wrong})).error);
});

test('download OAuth entrega bytes em recurso MCP, SHA-256 e metadados sem base64 no texto',async t=>{
  const f=await fixture(t),id=f.ids[0].id,other=f.ids[1].id;
  const message=f.app.db.prepare('SELECT id FROM messages WHERE conversation_id=? LIMIT 1').get(id);
  const bytes=Buffer.from('%PDF-1.4 original fictício'),file=f.app.media.store('document','application/pdf','documento.pdf',bytes);
  f.app.media.link(message.id,file.id);
  const uri=(await f.tool('listar_arquivos_recebidos',{conversaId:id})).structuredContent.arquivos[0].uri;
  const discovered=(await f.rpc('tools/list')).result.tools.find(x=>x.name==='baixar_arquivo_recebido');
  assert.equal(discovered.annotations.readOnlyHint,true);
  assert.deepEqual(discovered.securitySchemes,[{type:'oauth2',scopes:['central:read']}]);
  assert.ok(discovered.outputSchema);
  const result=await f.tool('baixar_arquivo_recebido',{uri});
  assert.equal(result.isError,undefined);
  assert.equal(result.structuredContent.nome,'documento.pdf');
  assert.equal(result.structuredContent.arquivoId,file.id);
  assert.equal(result.structuredContent.mensagemId,message.id);
  assert.equal(result.structuredContent.conversaId,id);
  assert.equal(result.structuredContent.tamanho,bytes.length);
  assert.equal(result.structuredContent.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(result.content[1],{type:'resource',resource:{uri,mimeType:'application/pdf',blob:bytes.toString('base64')}});
  assert.doesNotMatch(result.content[0].text,new RegExp(bytes.toString('base64')));
  assert.equal(result.structuredContent.blob,undefined);
  assert.equal((await f.tool('visualizar_imagem_recebida',{uri})).isError,true);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri:uri.replace(id,other)})).isError,true);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri:uri.replace(message.id,randomUUID())})).isError,true);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri:'https://example.invalid/'+file.id})).isError,true);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri,url:'https://example.invalid'})).isError,true);
  assert.equal((await f.legacy('baixar_arquivo_recebido',{uri})).result.isError,true);
  assert.equal((await f.legacy('visualizar_imagem_recebida',{uri})).result.isError,true);
  f.app.db.prepare("UPDATE media SET state='pending' WHERE id=?").run(file.id);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri})).isError,true);
  f.app.db.prepare("UPDATE media SET state='ready',byte_size=20000001 WHERE id=?").run(file.id);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri})).isError,true);
  f.app.db.prepare('UPDATE media SET byte_size=? WHERE id=?').run(bytes.length+1,file.id);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri})).isError,true);
  f.app.db.prepare('UPDATE media SET byte_size=? WHERE id=?').run(bytes.length,file.id);
  f.app.db.prepare("UPDATE messages SET direction='out' WHERE id=?").run(message.id);
  assert.equal((await f.tool('baixar_arquivo_recebido',{uri})).isError,true);
  f.app.db.prepare("UPDATE messages SET direction='in' WHERE id=?").run(message.id);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM message_media').get().n,1);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM integration_drafts').get().n,0);
  assert.equal(f.calls.length,1);
});

test('visualização OAuth usa conteúdo de imagem nativo sem alterar os bytes do original',async t=>{
  const f=await fixture(t),id=f.ids[0].id;
  const message=f.app.db.prepare('SELECT id FROM messages WHERE conversation_id=? LIMIT 1').get(id);
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR24AAAAASUVORK5CYII=','base64');
  const file=f.app.media.store('image','image/png','foto.png',bytes);f.app.media.link(message.id,file.id);
  const uri=(await f.tool('listar_arquivos_recebidos',{conversaId:id})).structuredContent.arquivos[0].uri;
  const result=await f.tool('visualizar_imagem_recebida',{uri});
  assert.equal(result.structuredContent.recurso,'imagem_mcp');
  assert.equal(result.structuredContent.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(result.content[1],{type:'image',mimeType:'image/png',data:bytes.toString('base64')});
  const downloaded=await f.tool('baixar_arquivo_recebido',{uri});
  assert.equal(downloaded.structuredContent.recurso,'recurso_mcp_embutido');
  assert.deepEqual(Buffer.from(downloaded.content[1].resource.blob,'base64'),bytes);
  assert.deepEqual(Buffer.from(f.app.media.content(file.id).data),bytes);
  assert.equal(f.calls.length,1);
});

test('seleção por ID é explícita e todas as operações mutáveis continuam bloqueadas',async t=>{
  const f=await fixture(t),id=f.ids[0].id;
  assert.equal((await f.tool('consultar_conversa',{})).isError,true);
  assert.equal((await f.tool('consultar_conversa',{conversaId:id,telefone:f.ids[0].phone})).isError,true);
  assert.equal((await f.tool('consultar_conversa',{conversaId:randomUUID()})).isError,true);
  const aliasId=randomUUID(),aliasPhone=f.ids[0].phone.slice(0,4)+f.ids[0].phone.slice(5);
  f.app.db.prepare('INSERT INTO conversations(id,name,phone,updated) VALUES(?,?,?,?)').run(aliasId,'Cadastro com variante',aliasPhone,Date.now());
  assert.equal((await f.tool('consultar_conversa',{telefone:f.ids[0].phone})).isError,true);
  assert.equal((await f.tool('consultar_conversa',{conversaId:aliasId})).structuredContent.conversaId,aliasId);
  assert.equal((await f.tool('consultar_conversa',{conversaId:id})).structuredContent.conversaId,id);
  const discovered=(await f.rpc('tools/list')).result.tools;
  assert.equal(discovered.length,9);assert.ok(discovered.every(t=>t.annotations.readOnlyHint));
  for(const [name,args] of [['preparar_envio',{telefone:f.ids[0].phone,texto:'Não enviar',requestId:randomUUID()}],
    ['confirmar_envio',{envioId:randomUUID(),resumoCriptografico:'test',autorizadoPeloUsuario:true}],
    ['atualizar_contexto_notion',{telefone:f.ids[0].phone}],['consultar_envio',{envioId:randomUUID()}]]){
    assert.ok(!discovered.some(t=>t.name===name));assert.equal((await f.tool(name,args)).isError,true);
  }
  assert.equal(f.app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE direction='out'").get().n,0);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM integration_drafts').get().n,0);
  assert.equal(f.calls.length,1);
});

test('arquivamento exige grant explícito, conversa/pasta exata, bytes e verificação sem sobrescrita',async t=>{
 const bytes=Buffer.from('%PDF-1.4 original de teste'),state={writes:0,conflict:false,interrupt:false};
 let name;
 const transport=async(url,opts,{folderId,drive,folderPath})=>{
   const u=new URL(url),method=opts.method||'GET';
   const item=()=>({id:'savedItem123',name,size:bytes.length,file:{},parentReference:{id:folderId,driveId:drive}});
   if(u.hostname==='login.microsoftonline.com')return Response.json({access_token:'fake-token'});
   if(u.hostname==='tenant.sharepoint.com'){
     assert.equal(opts.headers?.authorization,undefined);
     if(method==='PUT'){assert.deepEqual(opts.body,bytes);state.writes++;state.saved=true;if(state.interrupt)throw Error('interrupção');return Response.json(item(),{status:201});}
     return new Response(state.changed?Buffer.from('corrupt'):bytes);
   }
   assert.equal(u.hostname,'graph.microsoft.com');assert.equal(opts.headers.authorization,'Bearer fake-token');
   if(u.pathname.endsWith('/'+folderId))return Response.json({id:folderId,name:'IMAGENS',folder:{},parentReference:{driveId:drive,path:'/drives/'+drive+'/root:'+folderPath.slice(0,-8)}});
   if(u.pathname.endsWith('/content'))return new Response(null,{status:302,headers:{location:'https://tenant.sharepoint.com/download'}});
   if(u.pathname.endsWith('/children'))return Response.json({value:state.saved?[item()]:[]});
   if(u.pathname.endsWith('/createUploadSession')){assert.equal(JSON.parse(opts.body).item['@microsoft.graph.conflictBehavior'],'fail');return Response.json({uploadUrl:'https://tenant.sharepoint.com/session'});}
   if(u.pathname.endsWith(':')){name=decodeURIComponent(u.pathname.split('/').at(-1).slice(0,-1));return state.saved?Response.json(item()):new Response(null,{status:404});}
   throw Error('unexpected request');
 };
 // Separate fixture with configured server but original read-only OAuth cannot write.
 const read=await fixture(t,{archive:true,transport:()=>{throw Error('no Graph access permitted')}});
 assert.ok(!(await read.rpc('tools/list')).result.tools.some(x=>x.name==='arquivar_arquivo_sharepoint'));
 assert.ok((await read.tool('arquivar_arquivo_sharepoint',{uri:'central://invalid',folderId:read.folderId})).isError);
 const f=await fixture(t,{archive:true,grant:true,transport}),message=f.app.db.prepare('SELECT id FROM messages WHERE conversation_id=? LIMIT 1').get(f.ids[0].id);
 const file=f.app.media.store('document','application/pdf','documento.pdf',bytes);f.app.media.link(message.id,file.id);
 const uri=(await f.tool('listar_arquivos_recebidos',{conversaId:f.ids[0].id})).structuredContent.arquivos[0].uri;
 const args={uri,folderId:f.folderId};
 assert.ok((await f.rpc('tools/list')).result.tools.some(x=>x.name==='arquivar_arquivo_sharepoint'));
 assert.ok((await f.tool('arquivar_arquivo_sharepoint',{...args,folderId:'foreignfolder123'})).isError);
 assert.ok((await f.tool('arquivar_arquivo_sharepoint',{...args,uri:uri.replace(f.ids[0].id,f.ids[1].id)})).isError);
 state.interrupt=true;
 const first=await f.tool('arquivar_arquivo_sharepoint',args);
 assert.equal(first.structuredContent.sha256,createHash('sha256').update(bytes).digest('hex'));
 assert.equal(first.structuredContent.estado,'ja_arquivado');assert.equal(state.writes,1);
 const next=await f.tool('arquivar_arquivo_sharepoint',args);
 assert.equal(next.structuredContent.estado,'ja_arquivado');assert.equal(state.writes,1);
 state.changed=true;
 assert.ok((await f.tool('arquivar_arquivo_sharepoint',args)).isError);assert.equal(state.writes,1);
});
