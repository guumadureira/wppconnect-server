import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const code = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/boot\(\);\s*$/, '');
const now = Date.UTC(2026, 9, 26, 12);
const day = 86400000;
function setup() {
  const root = { innerHTML: '' };
  const context = vm.createContext({
    Date: class extends Date { static now() { return now; } },
    location: { protocol: 'file:' }, localStorage: { getItem: () => null }, setInterval() {},
    document: { querySelector: selector => selector === '#root' ? root : null, querySelectorAll: () => [] },
  });
  new vm.Script(code).runInContext(context);
  vm.runInContext('state=seed();', context);
  return { context, root };
}

test('período de 15 dias considera mensagens, sem confundir edição administrativa com atendimento recente', () => {
  const { context } = setup();
  const select = vm.runInContext('conversationsInPeriod', context);
  const conversations = [
    { id: 'old', updated: now, last_inbound: now - 20 * day },
    { id: 'boundary', updated: now - 15 * day },
    { id: 'outbound', updated: now - 30 * day },
    { id: 'contact', updated: now },
  ];
  const messages = [
    { conversation_id: 'old', created: now - 20 * day },
    { conversation_id: 'boundary', created: now - 15 * day },
    { conversation_id: 'outbound', created: now - day, direction: 'out' },
  ];
  const before = JSON.stringify({ conversations, messages });
  assert.deepEqual(Array.from(select(conversations, messages, 15, now), c => c.id), ['boundary', 'outbound', 'contact']);
  assert.equal(select(conversations, messages, 0, now).length, 4);
  assert.equal(JSON.stringify({ conversations, messages }), before);
});

test('filtro e histórico anterior preservam mensagens e deixam pendências antigas acessíveis', () => {
  const { context, root } = setup();
  vm.runInContext(`
    state.conversations[0].updated=Date.now();
    state.messages.filter(m=>m.conversation_id==='c1').forEach(m=>m.created=Date.now()-20*86400000);
    state.conversations[1].status='closed';
    state.messages.unshift({id:'old-c3',conversation_id:'c3',body:'Mensagem anterior preservada',created:Date.now()-20*86400000,direction:'in',status:'received'});
    active='c3';render();
  `, context);
  assert.match(root.innerHTML, /Últimos 15 dias/);
  assert.doesNotMatch(root.innerHTML, /data-chat="c1"/);
  assert.match(root.innerHTML, /data-filter="all" aria-pressed="true"/);
  assert.match(root.innerHTML, /data-chat="c2"/);
  vm.runInContext("filter='open';render();",context);
  assert.doesNotMatch(root.innerHTML, /data-chat="c2"/);
  assert.match(root.innerHTML, /data-chat="c3"/);
  assert.match(root.innerHTML, /id="show-older-messages"/);
  assert.doesNotMatch(root.innerHTML, /Mensagem anterior preservada/);
  const count = vm.runInContext('state.messages.length', context);
  vm.runInContext("expandedHistory.add('c3');render();", context);
  assert.match(root.innerHTML, /Mensagem anterior preservada/);
  vm.runInContext("chooseConversation('c1');", context);
  assert.equal(vm.runInContext('historyDays', context), 0);
  assert.match(root.innerHTML, /data-chat="c1"/);
  vm.runInContext('setHistoryPeriod(15);', context);
  assert.doesNotMatch(root.innerHTML, /data-chat="c1"/);
  assert.equal(vm.runInContext('state.messages.length', context), count);
  assert.equal(vm.runInContext("state.conversations.find(c=>c.id==='c1').pending_since!==null", context), true);
});

test('período mantém filtros de status e busca, e não remove a seleção Todas ao abrir conversa', () => {
  const { context, root } = setup();
  vm.runInContext("filter='all';chooseConversation('c2');", context);
  assert.equal(vm.runInContext('filter', context), 'all');
  vm.runInContext("query='Mariana';render();", context);
  assert.match(root.innerHTML, /data-chat="c1"/);
  assert.doesNotMatch(root.innerHTML, /data-chat="c2"/);
  vm.runInContext("state.mode='live';query='inexistente';render();", context);
  assert.match(root.innerHTML, /Nenhuma conversa neste filtro/);
  assert.match(root.innerHTML, /histórico do celular ainda não é importado/);
  assert.equal(vm.runInContext('active', context), null);
  assert.equal(vm.runInContext('mobileChat', context), false);
});

test('atalhos laterais incluem pendências antigas e separam atenção de retornos sem alterar dados',()=>{
  const {context,root}=setup();
  vm.runInContext("state.messages.filter(m=>m.conversation_id==='c1').forEach(m=>m.created=Date.now()-20*86400000);query='inexistente';filter='closed';view='contacts';",context);
  const before=vm.runInContext('JSON.stringify(state)',context);
  vm.runInContext("focusInbox('attention')",context);
  assert.match(root.innerHTML,/data-chat="c1"/);assert.doesNotMatch(root.innerHTML,/data-chat="c2"|data-chat="c3"/);
  assert.equal(vm.runInContext('historyDays',context),0);
  vm.runInContext("focusInbox('followups')",context);
  assert.match(root.innerHTML,/data-chat="c3"/);assert.doesNotMatch(root.innerHTML,/data-chat="c1"|data-chat="c2"/);
  vm.runInContext("focusInbox('all')",context);
  for(const id of ['c1','c2','c3'])assert.ok(root.innerHTML.includes('data-chat="'+id+'"'));
  assert.equal(vm.runInContext('JSON.stringify(state)',context),before);
});

test('abrir um contato fora do atalho seleciona a conversa pedida, sem trocar pelo primeiro resultado',()=>{
  const {context,root}=setup();
  vm.runInContext("focusInbox('attention');chooseConversation('c3')",context);
  assert.equal(vm.runInContext('active',context),'c3');assert.equal(vm.runInContext('inboxFocus',context),'all');
  assert.match(root.innerHTML,/data-conversation-id="c3"/);
});

test('grupos administrativos aparecem entre as conversas, com busca e filtro próprios',()=>{
  const {context,root}=setup();
  vm.runInContext(`
    localMode=false;state.internalTools={groupsEnabled:true};
    state.groups=[{id:'g1',name:'Obra Interna',message_count:1,latest_at:Date.now()-20*60000,latest_body:'Resumo registrado'},
      {id:'g2',name:'Grupo sem mensagens',message_count:0,latest_at:null,latest_body:null}];
    api=async()=>({messages:[]});render();
  `,context);
  const ids=Array.from(root.innerHTML.matchAll(/data-(?:group-)?chat="([cg]\d)"/g),match=>match[1]);
  assert.deepEqual(ids,['c2','g1','c1','c3','g2']);
  assert.match(root.innerHTML,/data-filter="groups"/);
  vm.runInContext("filter='groups';query='INTERNA';render();",context);
  assert.match(root.innerHTML,/data-group-chat="g1"/);
  assert.doesNotMatch(root.innerHTML,/data-chat="c\d"|data-group-chat="g2"/);
  vm.runInContext("filter='closed';state.conversations[1].status='closed';query='';render();",context);
  assert.match(root.innerHTML,/data-chat="c2"/);
  assert.doesNotMatch(root.innerHTML,/data-group-chat/);
  vm.runInContext("state.user.role='agent';filter='all';render();",context);
  assert.doesNotMatch(root.innerHTML,/data-group-chat|data-filter="groups"/);
});

test('histórico do grupo é somente leitura e descarta uma seleção antiga durante o carregamento',async()=>{
  const {context,root}=setup();
  vm.runInContext(`
    localMode=false;state.internalTools={groupsEnabled:true};
    state.groups=[{id:'g1',name:'Obra Interna',message_count:1,latest_at:Date.now(),latest_body:'Resumo registrado'}];
    let completeGroup;
    api=()=>new Promise(resolve=>{completeGroup=resolve;});
    chooseGroup('g1');
  `,context);
  assert.doesNotMatch(root.innerHTML,/id="reply-form"|id="take-conversation"/);
  assert.match(root.innerHTML,/Carregando mensagens/);
  vm.runInContext(`
    chooseConversation('c2');
    completeGroup({messages:[{id:'m-grupo',author:'<Grupo>',body:'Mensagem <b>fictícia</b>',created:Date.now(),source:'linked_device'}]});
  `,context);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(root.innerHTML,/data-conversation-id="c2"/);
  assert.match(root.innerHTML,/id="reply-form"/);
  assert.doesNotMatch(root.innerHTML,/Mensagem &lt;b&gt;fictícia/);
  vm.runInContext("chooseGroup('g1');",context);
  assert.match(root.innerHTML,/data-conversation-id="group:g1"/);
  assert.match(root.innerHTML,/Mensagem &lt;b&gt;fictícia&lt;\/b&gt;.*Dispositivo vinculado/s);
  assert.doesNotMatch(root.innerHTML,/id="reply-form"|id="take-conversation"/);
});
