'use strict';
let operatorList=null,operatorThread=null,operatorBusy=false,operatorError='',operatorNew=false,operatorOutgoing=null,operatorOwner='';
let operatorConversation='',operatorContext=null,operatorPollAfter=0,operatorProvider='central',operatorLaunch=0;
function operatorSelectedInfo(){return (operatorThread?.provider||operatorProvider)==='central'?{...operatorList,...operatorList?.central,enabled:!!operatorList?.central?.enabled,provider:'central'}:operatorList;}
const operatorDrafts=new Map(),operatorViewports=new Map();
function operatorDraftId(){return operatorThread?.id||'new:'+operatorProvider+':'+operatorConversation;}
const operatorShortcuts={
  reply:{label:'Sugerir resposta',prompt:'Consulte o contexto atualizado do cliente selecionado e a última mensagem ainda sem resposta. Sugira uma resposta curta, acolhedora e pronta para eu revisar: uma a três frases, sem cumprimentar novamente nem repetir perguntas respondidas. Não envie. Entregue somente a sugestão; se faltar um fato essencial, informe a dúvida ao operador em vez de inventar.'},
  update:{label:'Atualizar situação',prompt:'Consulte as páginas e atividades vinculadas ao cliente selecionado no Notion. Resuma o que foi efetivamente desenvolvido, o andamento atual, as pendências e o próximo passo, em até cinco pontos curtos. Cite as páginas e as datas disponíveis. Diferencie concluído, em andamento e apenas planejado. Se uma fonte não estiver acessível ou atualizada, diga o que não pôde conferir. Não altere registros nem envie mensagem ao cliente.'},
  document:{label:'Localizar documento',prompt:'Localize o documento deste cliente: [descreva o documento]. Consulte os vínculos no Notion e, somente se houver ferramenta e acesso disponíveis, as pastas autorizadas no SharePoint. Confira cliente, trabalho, nome, versão e origem. Quero o arquivo original para revisar, sem gerar um substituto. Se encontrar apenas um link ou faltar acesso ao arquivo, explique isso. Prepare o envio para a conversa selecionada apenas depois de identificar o arquivo; não envie sem minha confirmação da prévia.'}
};
function operatorShortcutButtons(c,info){
  const enabled=info?.enabled&&!operatorBusy&&(!c||c.canSend)&&!!(c?.conversationId||operatorConversation);
  return '<div class="operator-shortcuts" aria-label="Pedidos rápidos">'+Object.entries(operatorShortcuts).map(([key,item])=>'<button type="button" data-operator-shortcut="'+key+'" '+(enabled?'':'disabled')+'>'+item.label+'</button>').join('')+'</div>';
}

function operatorIdentity(){return state?.user?state.user.id+'\n'+signedName().trim().toLocaleLowerCase('pt-BR'):'';}
function resetOperatorChat(){operatorList=null;operatorThread=null;operatorBusy=false;operatorError='';operatorNew=false;operatorOutgoing=null;operatorOwner='';operatorConversation='';operatorContext=null;operatorPollAfter=0;operatorProvider='central';operatorLaunch++;operatorDrafts.clear();operatorViewports.clear();}

function conversationIntegrationActions(conversation){
  if(localMode||!state.conversations.some(c=>c.id===conversation?.id))return '';
  return '<div class="conversation-integration-actions" data-assistant-conversation="'+esc(conversation.id)+'" aria-label="Integrações da conversa">'+
    '<button type="button" data-conversation-assistant="central">IA da Central</button><button type="button" data-conversation-assistant="notion">Notion</button>'+
    (canUseConversationChatGPT()?'<button type="button" data-conversation-assistant="chatgpt">ChatGPT</button>':'')+'</div>';
}

function canUseConversationChatGPT(){return state.user.role==='admin'&&state.internalTools?.integrations?.chatgptOAuth===true;}

function bindConversationIntegrationActions(){
  document.querySelectorAll('[data-conversation-assistant]').forEach(button=>button.onclick=()=>act(()=>{
    const id=button.closest('[data-assistant-conversation]').dataset.assistantConversation;
    return button.dataset.conversationAssistant==='chatgpt'?prepareConversationForChatGPT(id):openAssistantForConversation(id,button.dataset.conversationAssistant);
  }));
}

async function openAssistantForConversation(id,provider){
  if(localMode||!state.conversations.some(c=>c.id===id)||!['central','notion'].includes(provider))throw Error('Selecione uma conversa individual da Central.');
  if(operatorOwner&&operatorOwner!==operatorIdentity())resetOperatorChat();
  if(operatorBusy)throw Error('Aguarde a consulta do assistente em andamento.');
  const identity=operatorIdentity(),startingView=view,startingConversation=active,launch=++operatorLaunch;
  const isCurrent=()=>operatorIdentity()===identity&&view===startingView&&active===startingConversation&&operatorLaunch===launch;
  const list=await api('/api/operator-chat');
  if(!isCurrent())return;
  const previous=list.chats.find(c=>c.conversationId===id&&c.provider===provider);
  const thread=previous?await api('/api/operator-chat/'+encodeURIComponent(previous.id)):null;
  if(!isCurrent())return;
  operatorList=list;operatorThread=thread;operatorProvider=provider;operatorConversation=id;operatorOwner=identity;
  operatorNew=!thread;operatorError='';operatorPollAfter=0;operatorOutgoing=null;operatorContext=null;
  view='assistant';render();
  if(provider==='notion')await loadSelectedOperatorContext();
}

function prepareConversationForChatGPT(id){
  if(localMode||!canUseConversationChatGPT()||!state.conversations.some(c=>c.id===id))throw Error('Selecione uma conversa individual com acesso administrativo ao ChatGPT.');
  const identity=operatorIdentity();
  const reference='Use o conector Central Domum Privada para consultar somente a conversa '+id+'. Se houver um cadastro vinculado e o conector Notion estiver disponível, consulte somente o cadastro indicado por clienteNotionId. Indique as fontes, a data da consulta e o que ainda precisa de confirmação. Prepare a resposta aqui para revisão.';
  modal('Consultar esta conversa no ChatGPT','<p>Abra o ChatGPT e cole o pedido para consultar pelo conector Central Domum Privada.</p><label class="field">Pedido para copiar<textarea readonly rows="5">'+esc(reference)+'</textarea></label><p><a href="https://chatgpt.com/" target="_blank" rel="noopener noreferrer">Abrir ChatGPT</a></p>','Copiar pedido',async()=>{
    if(identity!==operatorIdentity()||!canUseConversationChatGPT()||!state.conversations.some(c=>c.id===id))throw Error('Confirme seu acesso e abra a conversa novamente.');
    if(!navigator.clipboard?.writeText)throw Error('Selecione e copie o texto do pedido.');
    await navigator.clipboard.writeText(reference);toast('Pedido copiado para o ChatGPT.');
  });
}

async function loadSelectedOperatorContext(){
  const id=operatorThread?.conversationId||operatorConversation,identity=operatorIdentity();
  if(!id)return;
  const result=await api('/api/operator-context/'+encodeURIComponent(id));
  if(identity===operatorIdentity()&&id===(operatorThread?.conversationId||operatorConversation)&&view==='assistant'){operatorContext=result;render();}
}

function operatorChatView(){
  if(operatorOwner&&operatorOwner!==operatorIdentity())resetOperatorChat();
  const viewport=$('.operator-messages');if(viewport)operatorViewports.set(viewport.dataset.chatId,{top:viewport.scrollTop,pinned:viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight<70});
  const old=$('#operator-prompt');if(old)operatorDrafts.set(old.dataset.chatId,old.value);
  const info=operatorSelectedInfo(),c=operatorThread,key=operatorDraftId(),running=c&&(c.needsRefresh||['sending','queued','in_progress'].includes(c.state));
  const labels={sending:'Enviando comando',queued:'Na fila do Notion',in_progress:'Agente trabalhando',requires_action:'Aguardando sua decisão',completed:'Pronto',failed:'Execução não concluída',unknown:'Resultado a conferir',canceled:'Cancelado',terminated:'Encerrado'};
  return '<div class="operator-workspace"><aside class="operator-history"><div class="section-head"><h2>Seus comandos</h2><button id="operator-new" type="button">＋ Novo</button></div><p class="muted">Histórico desta conta e assinatura. Separado das conversas de clientes.</p>'+(info?.chats||[]).map(t=>'<button type="button" class="operator-thread '+(t.id===c?.id?'selected':'')+'" data-operator-thread="'+esc(t.id)+'"><strong>'+esc(t.title)+'</strong><small>'+esc(labels[t.state]||t.state)+' · '+formatDate(t.updated)+'</small></button>').join('')+'</aside><section class="operator-chat"><header class="operator-head"><div><h2>Assistente interno · '+(info?.provider==='central'?'Central':'Notion')+'</h2><small>'+esc(info?.billing||'Converse com o agente do Notion conectado pela administração.')+'</small></div><button id="operator-delete" type="button" '+(!c||operatorBusy?'disabled':'')+'>Excluir chat</button><button id="operator-refresh" type="button">Atualizar</button></header>'+operatorProviderPicker() +operatorClientPanel()+'<div>'+(!info?'<p class="hint">Carregando configuração…</p>':!info.enabled&&info.provider==='central'?'<div class="hint">O assistente da Central precisa ser habilitado pela administração. As consultas de cadastro e documentos abaixo continuam disponíveis.</div>':!info.enabled?'<div class="hint">'+esc(info.activationPending?'O chat ainda precisa ser habilitado no Render. ':'')+esc((info.missing||[]).length?'Configurações pendentes: '+info.missing.join(', ')+'.':'Confira o acesso do agente antes de ativar.')+(state.user.role==='admin'?'<p>Selecione o agente no Agent access da conexão Notion e habilite “View sessions and interact with agents”. Depois configure NOTION_OPERATOR_AGENT_ID e NOTION_OPERATOR_CHAT_ENABLED=true no Render.</p>':'<p>Peça à administração para concluir a configuração.</p>')+'</div>':'')+(state.user.role==='admin'&&info?.configured&&info.provider!=='central'?'<button id="operator-verify" type="button">Conferir acesso ao agente</button>':'')+(operatorError||c?.error?'<div class="hint" role="alert">'+esc(operatorError||c.error)+'</div>':'')+'</div><div class="operator-messages" data-chat-id="'+esc(key)+'" aria-live="polite">'+(!c?.messages?.length?'<div class="operator-welcome"><h3>O que vamos preparar?</h3><p>Selecione um cliente para consultar o andamento, sugerir uma resposta ou localizar documentos. Rascunhos ficam aqui para sua revisão.</p><p>O comando fica neste chat interno. Qualquer envio ao cliente exige uma prévia e sua confirmação.</p></div>':c.messages.map(m=>'<article class="operator-message '+(m.role==='operator'?'from-operator':'from-agent')+'"><small>'+esc(m.role==='operator'?'Você':c.provider==='central'?'Assistente da Central':'Agente do Notion')+' · '+formatDate(m.created)+'</small><div>'+esc(m.text)+'</div>'+operatorMessageSources(m)+(m.role==='agent'&&c.conversationId&&(c.provider!=='central'||m.suggestedReply)?'<button type="button" data-operator-reply="'+esc(m.id)+'">Revisar para o cliente</button>':'')+'</article>').join(''))+(running?'<p class="operator-pending" role="status">'+esc(c.needsRefresh&&c.state==='completed'?'Carregando resposta':labels[c.state])+'…</p>':'')+'</div>'+(c?.actions?.length?'<div class="operator-actions"><h3>Confira antes de decidir</h3><p>Revise a resposta e os documentos acima. Aprovar autoriza a ação exibida pelo agente.</p>'+c.actions.map(a=>'<div class="operator-action"><p>'+esc(a.title)+'</p>'+a.options.map(o=>'<button type="button" data-operator-action="'+esc(a.id)+'" data-option="'+esc(o.id)+'">'+esc(o.label||o.id)+'</button>').join('')+'</div>').join('')+'</div>':'')+operatorShortcutButtons(c,info)+'<form id="operator-form" class="operator-composer"><label for="operator-prompt">Pedido ao assistente</label><textarea id="operator-prompt" data-chat-id="'+esc(key)+'" placeholder="Ex.: encontre o cadastro do cliente e prepare uma proposta para revisão…" maxlength="6000" '+(!info?.enabled||operatorBusy||c&&!c.canSend?'disabled':'')+'>'+esc(operatorDrafts.get(key)||'')+'</textarea><div><small>Enter envia · Shift+Enter quebra linha</small><button class="primary" type="submit" '+(!info?.enabled||operatorBusy||c&&!c.canSend?'disabled':'')+'>Enviar comando</button><button id="operator-documents" type="button">Buscar e enviar documento</button></div></form></section></div>';
}
async function loadOperatorChat(id=operatorThread?.id,remote=false){
  if(localMode){operatorError='Entre na central conectada para usar o agente real do Notion.';render();return;}
  const identity=operatorIdentity();operatorOwner=identity;
  const list=await api('/api/operator-chat');if(operatorIdentity()!==identity)return;operatorList=list;
  if(!id&&!operatorNew)id=list.chats[0]?.id;
  if(id){const c=await api('/api/operator-chat/'+encodeURIComponent(id)+(remote?'/refresh':''),remote?'POST':'GET',remote?{}:undefined);if(operatorIdentity()!==identity)return;operatorThread=c;operatorError='';operatorPollAfter=0;operatorConversation=c.conversationId||'';if(operatorContext?.conversation.id!==operatorConversation)operatorContext=null;operatorList.chats=operatorList.chats.map(t=>t.id===c.id?{...t,state:c.state,updated:c.updated,error:c.error}:t);}
  if(view==='assistant')render();
}
function bindOperatorChat(){
  if(view!=='assistant')return;
  $('#operator-provider')?.addEventListener('change',e=>{operatorProvider=e.target.value;operatorError='';render();});
  const box=$('.operator-messages');if(box){const saved=operatorViewports.get(box.dataset.chatId);box.scrollTop=saved&&!saved.pinned?saved.top:box.scrollHeight;}
  $('#operator-new')?.addEventListener('click',()=>{operatorThread=null;operatorNew=true;operatorError='';operatorOutgoing=null;operatorConversation=state.conversations.some(c=>c.id===active)?active:'';operatorContext=null;render();});
  document.querySelectorAll('[data-operator-thread]').forEach(b=>b.onclick=()=>act(async()=>{operatorNew=false;operatorError='';operatorOutgoing=null;await loadOperatorChat(b.dataset.operatorThread,true);}));
  $('#operator-delete')?.addEventListener('click',()=>{
    const c=operatorThread;if(!c)return;
    modal('Excluir chat interno','<p>Excluir as mensagens deste chat na Central? Conversas dos clientes, documentos e sessões no Notion serão preservados. O registro de consumo permanece.</p><label><input type="checkbox" required> Confirmo a exclusão deste chat.</label>','Excluir',async()=>{
      await api('/api/operator-chat/'+c.id,'DELETE',{confirmed:true});operatorDrafts.delete(c.id);operatorViewports.delete(c.id);operatorThread=null;operatorNew=true;operatorOutgoing=null;await loadOperatorChat();
    });
  });
  $('#operator-refresh')?.addEventListener('click',()=>act(()=>loadOperatorChat(operatorThread?.id,true)));
  $('#operator-verify')?.addEventListener('click',()=>act(async()=>{const r=await api('/api/operator-chat/verify','POST',{});toast('Acesso conferido: '+r.name+'. Estado: '+r.agentStatus+'.');}));
  $('#operator-documents')?.addEventListener('click',()=>act(()=>openOperatorDocuments()));
  document.querySelectorAll('[data-operator-shortcut]').forEach(b=>b.onclick=()=>{
    const box=$('#operator-prompt'),item=operatorShortcuts[b.dataset.operatorShortcut];if(!box||box.disabled||!item)return;
    if(box.value.trim()){toast('Seu comando foi preservado. Limpe o campo para escolher outro pedido.');box.focus();return;}
    box.value=item.prompt;operatorDrafts.set(box.dataset.chatId,box.value);box.focus();
    const start=box.value.indexOf('[descreva o documento]');if(start>=0)box.setSelectionRange(start,start+'[descreva o documento]'.length);
  });
  document.querySelectorAll('[data-operator-reply]').forEach(b=>b.onclick=()=>act(()=>reviewOperatorReply(b.dataset.operatorReply)));

  $('#operator-client')?.addEventListener('change',e=>{operatorConversation=e.target.value;operatorContext=null;render();});
  $('#operator-client-load')?.addEventListener('click',()=>act(loadSelectedOperatorContext));
  document.querySelectorAll('[data-operator-document-page]').forEach(b=>b.onclick=()=>act(()=>openOperatorDocuments(b.dataset.operatorDocumentPage)));
  $('#operator-form')?.addEventListener('submit',e=>{e.preventDefault();if(operatorBusy)return;act(async()=>{
    const text=$('#operator-prompt').value.trim(),id=operatorThread?.id||null,key=operatorDraftId(),identity=operatorIdentity();if(!text)return;
    if(!operatorOutgoing||operatorOutgoing.text!==text||operatorOutgoing.key!==key)operatorOutgoing={key,text,requestId:uid()};
    operatorBusy=true;operatorError='';render();
    try{
      const result=await api('/api/operator-chat/messages','POST',{chatId:id,conversationId:operatorThread?.conversationId||operatorConversation||undefined,provider:operatorThread?.provider||operatorProvider,message:text,requestId:operatorOutgoing.requestId});if(identity!==operatorIdentity())return;operatorThread=result;operatorNew=false;
      if(!['failed','unknown'].includes(result.state)){operatorDrafts.delete(key);const input=$('#operator-prompt');if(input?.value.trim()===text)input.value='';operatorOutgoing=null;}
      await loadOperatorChat(result.id,!['failed','unknown'].includes(result.state));
    }catch(error){if(identity===operatorIdentity())operatorError=error.message;}
    finally{if(identity===operatorIdentity()){operatorBusy=false;render();}}
  });});
  $('#operator-prompt')?.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.isComposing){e.preventDefault();if(!operatorBusy&&!e.target.disabled)$('#operator-form').requestSubmit();}});
  document.querySelectorAll('[data-operator-action]').forEach(b=>b.onclick=()=>{
    const c=operatorThread,action=c.actions.find(a=>a.id===b.dataset.operatorAction),option=b.dataset.option,requestId=uid();
    modal(option==='approve'?'Autorizar ação do agente':'Recusar ação','<p>'+esc(action.title)+'</p><label><input type="checkbox" name="reviewed" required> Conferi o conteúdo e esta decisão.</label>',option==='approve'?'Autorizar':'Recusar',async()=>{operatorThread=await api('/api/operator-chat/'+c.id+'/action','POST',{actionId:action.id,option,reviewDigest:c.reviewDigest,confirmed:true,requestId});await loadOperatorChat(c.id,true);});
  });
}
const docRPC=(action,args)=>api('/api/operator-documents','POST',{action,arguments:args});
async function openOperatorDocuments(pageId=''){
  if(localMode)throw Error('Entre na central conectada para buscar documentos.');
  modal('Documento do Notion','<label class="field">Conversa de destino<select name="phone" required>'+state.conversations.map(c=>'<option value="'+esc(c.phone)+'" '+(c.id===(operatorThread?.conversationId||operatorConversation)?'selected':'')+'>'+esc(c.name)+' · '+esc(c.phone)+'</option>').join('')+'</select></label><label class="field">Página do documento<input name="page" required value="'+esc(pageId)+'" placeholder="Cole a URL ou ID da página no Notion"></label><p>Selecione a página destinada ao cliente. Arquivos preparados não são enviados automaticamente.</p>','Buscar',async data=>{
    const raw=String(data.get('page')),m=raw.match(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{32}/i);if(!m)throw Error('Informe uma página válida do Notion.');
    const id=m[0].replace(/-/g,'').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/,'$1-$2-$3-$4-$5'),phone=String(data.get('phone'));
    const list=await docRPC('listar_documentos_notion',{telefone:phone,paginaId:id});
    setTimeout(()=>chooseOperatorDocument(phone,id,list),0);
  });
}
function chooseOperatorDocument(phone,pageId,list){
  modal('Escolher documento','<p>'+esc(list.titulo)+' → '+esc(phone)+'</p><label class="field">Documento<select name="file">'+list.documentos.filter(d=>d.importavel).map(d=>'<option value="'+esc(d.arquivoId)+'">'+esc(d.nome)+'</option>').join('')+'<option value="page">Gerar PDF do texto desta página</option></select></label><p>Links do SharePoint e outros arquivos externos precisam ser anexados ao Notion ou à conversa antes do envio do original.</p><label class="field">Mensagem ao cliente<textarea name="text" maxlength="1024" required>Segue o documento para sua conferência.</textarea></label>','Preparar prévia',async data=>{
    const file=String(data.get('file')),text=String(data.get('text')),args={telefone:phone,paginaId:pageId,texto:text,requestId:uid()};
    if(file==='page'){
      const page=await docRPC('visualizar_pagina_notion',{telefone:phone,paginaId:pageId});
      setTimeout(()=>modal('Conferir o texto da página','<p>'+esc(page.titulo)+' → '+esc(phone)+'</p><pre class="operator-document-text">'+esc(page.conteudo.map(b=>b.cells?.join(' | ')||b.text||'').join('\n\n'))+'</pre><p>Este PDF contém o texto acima. Para preservar imagens ou modelos complexos, use um PDF anexado.</p>','Gerar PDF e prévia',async()=>{const d=await docRPC('preparar_pagina_notion_pdf',{...args,resumoConteudo:page.resumoConteudo});setTimeout(()=>reviewOperatorDocument(d),0);}),0);
    }else{const d=await docRPC('preparar_documento_notion',{...args,arquivoId:file});setTimeout(()=>reviewOperatorDocument(d),0);}
  });
}
function reviewOperatorDocument(d){
  modal('Conferir envio ao WhatsApp','<p><strong>Destinatário:</strong> '+esc(d.telefone)+'</p><p><strong>Arquivo:</strong> '+esc(d.anexo.nome)+'</p><p>'+esc(d.texto)+'</p><p><a href="'+esc(d.anexo.visualizar)+'" target="_blank" rel="noopener">Abrir e conferir o documento</a></p><label><input type="checkbox" required> Conferi destinatário, documento e mensagem.</label>','Enviar documento',async()=>{
    const r=await docRPC('confirmar_envio',{envioId:d.envioId,resumoCriptografico:d.resumoCriptografico,autorizadoPeloUsuario:true});toast(r.entregaConfirmada?'Entrega confirmada.':r.aceitoPelaMeta?'Envio aceito pela Meta; a entrega ainda será confirmada.':r.erro||r.estado);await refresh();
  });
}
setInterval(()=>{if(view==='assistant'&&!document.hidden&&!operatorBusy&&operatorThread&&(operatorThread.needsRefresh||['queued','in_progress'].includes(operatorThread.state))&&Date.now()>=operatorPollAfter){operatorBusy=true;loadOperatorChat(operatorThread.id,true).catch(e=>{operatorError=e.message;operatorPollAfter=Date.now()+60000;}).finally(()=>{operatorBusy=false;if(view==='assistant')render();});}},5000);

function operatorClientPanel(){
  const id=operatorThread?.conversationId||operatorConversation,ctx=operatorContext?.conversation.id===id?operatorContext:null;
  const options=state.conversations.map(c=>'<option value="'+esc(c.id)+'" '+(c.id===id?'selected':'')+'>'+esc(c.name)+' · '+esc(c.phone)+'</option>').join('');
  const docs=ctx?[...(ctx.client?[{title:'Cadastro: '+ctx.client.name,id:ctx.client.id}]:[]),...Object.values(ctx.sections).flatMap(s=>s.records)]:[];
  return '<div class="operator-client-panel"><label>Cliente desta tarefa<select id="operator-client" '+(operatorThread||operatorBusy?'disabled':'')+'><option value="">Sem cliente específico</option>'+options+'</select></label><button id="operator-client-load" type="button" '+(!id?'disabled':'')+'>Consultar cadastro e contexto</button>'+(operatorThread?'<small>Para outro cliente, abra um novo chat interno.</small>':'')+(ctx?'<details open><summary>Contexto do cliente</summary><p>'+esc(ctx.summary||'Ainda sem resumo da conversa.')+'</p><p>'+esc(ctx.missing)+'</p><p>'+esc(ctx.nextStep)+'</p>'+(ctx.warning?'<p class="hint">'+esc(ctx.warning)+'</p>':'')+Object.entries(ctx.sections).filter(([,s])=>!s.available).map(([k])=>'<p class="hint">Fonte indisponível: '+esc(k)+'.</p>').join('')+'<div class="context-actions">'+docs.map(d=>'<button type="button" data-operator-document-page="'+esc(d.id)+'">Documentos · '+esc(d.title)+'</button>').join('')+'</div></details>':'')+'</div>';
}

function reviewOperatorReply(messageId){
  const thread=operatorThread,identity=operatorIdentity(),message=thread?.messages.find(m=>m.id===messageId&&m.role==='agent'),c=state.conversations.find(c=>c.id===thread?.conversationId);
  if(!message||!c||thread.provider==='central'&&!message.suggestedReply)throw Error('Selecione o cliente desta tarefa antes de preparar a resposta.');
  if(c.status==='closed')throw Error('Reabra a conversa do cliente antes de preparar uma resposta.');
  modal('Revisar resposta ao cliente','<p><strong>'+esc(c.name)+'</strong> · '+esc(c.phone)+'</p><p>Revise o texto e retire observações internas, links privados e informações que não devem ir ao cliente.</p><label class="field">Mensagem<textarea name="text" maxlength="3900" required>'+esc(thread.provider==='central'?message.suggestedReply:message.text)+'</textarea></label><label><input type="checkbox" required> Conferi o destinatário e o conteúdo para o cliente.</label>','Levar para a conversa',async data=>{
    if(identity!==operatorIdentity())throw Error('O atendente mudou. Abra a revisão novamente.');
    const current=state.conversations.find(x=>x.id===c.id),text=String(data.get('text')).trim();
    if(!current||current.status==='closed')throw Error('A conversa não está aberta. Confira antes de continuar.');
    if(!text||text.length>3900)throw Error('Use uma resposta de até 3900 caracteres.');
    if((replyDrafts.get(c.id)||'').trim())throw Error('Já existe um rascunho nessa conversa. Ele foi preservado; revise-o antes de substituir.');
    replyDrafts.set(c.id,text);chooseConversation(c.id);$('#reply')?.focus();toast('Rascunho preparado. Confira e clique em Enviar na conversa.');
  });
}

function operatorProviderPicker(){
  const provider=operatorThread?.provider||operatorProvider;
  return '<label class="field">Assistente<select id="operator-provider" '+(operatorThread||operatorBusy?'disabled':'')+'><option value="central" '+(provider==='central'?'selected':'')+'>Central · OpenAI</option><option value="notion" '+(provider==='notion'?'selected':'')+'>Agente do Notion</option></select></label>';
}
function operatorMessageSources(message){
  return (message.sources||[]).map(p=>'<button type="button" data-operator-document-page="'+esc(p.id)+'">Documentos · '+esc(p.title)+'</button>').join('');
}
