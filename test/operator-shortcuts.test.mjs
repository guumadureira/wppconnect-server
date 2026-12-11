import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
function fixture(){
  const state={user:{id:'operator'},conversations:[{id:'client-a',name:'Cliente A',phone:'5544000000001',status:'open'},{id:'client-b',name:'Cliente B',phone:'5544000000002',status:'open'}]};
  const x={state,signature:'Pessoa A',replyDrafts:new Map(),setInterval(){},signedName:()=>x.signature,esc:s=>String(s),$:()=>null,chooseConversation:id=>{x.chosen=id;},toast:s=>{x.notice=s;},modal:(title,body,label,callback)=>{x.review={title,body,label,callback};},api:()=>{throw Error('No network or sending allowed');}};
  vm.createContext(x);vm.runInContext(readFileSync(new URL('../public/operator-chat.js',import.meta.url),'utf8'),x);
  vm.runInContext("operatorThread={id:'task',conversationId:'client-a',messages:[{id:'suggestion',role:'agent',text:'Podemos conferir o projeto.'}]}",x);
  return x;
}
test('resposta revisada fica no rascunho do cliente da tarefa sem envio automático',async()=>{
  const x=fixture();x.reviewOperatorReply('suggestion');assert.match(x.review.body,/Cliente A/);assert.match(x.review.body,/5544000000001/);
  await x.review.callback(new Map([['text','Posso conferir o projeto.']]));assert.equal(x.chosen,'client-a');assert.equal(x.replyDrafts.get('client-a'),'Posso conferir o projeto.');assert.equal(x.replyDrafts.has('client-b'),false);
});
test('revisão preserva rascunho existente e rejeita mudança de atendente ou conversa encerrada',async()=>{
  const x=fixture();x.replyDrafts.set('client-a','Texto em elaboração');x.reviewOperatorReply('suggestion');
  await assert.rejects(x.review.callback(new Map([['text','Outro texto']])),/rascunho/);assert.equal(x.replyDrafts.get('client-a'),'Texto em elaboração');
  x.replyDrafts.clear();x.signature='Pessoa B';await assert.rejects(x.review.callback(new Map([['text','Outro texto']])),/atendente mudou/);
  x.signature='Pessoa A';x.state.conversations[0].status='closed';await assert.rejects(x.review.callback(new Map([['text','Outro texto']])),/não está aberta/);assert.equal(x.replyDrafts.size,0);
});

test('atalho da conversa abre o assistente e o cadastro do mesmo cliente sem enviar comando',async()=>{
  const x=fixture(),calls=[];
  Object.assign(x,{localMode:false,active:'client-b',view:'inbox',render(){}});
  x.api=async(path,method='GET')=>{
    calls.push([path,method]);
    switch(path){
      case '/api/operator-chat':return{chats:[{id:'task-a',conversationId:'client-a',provider:'notion'},{id:'task-b',conversationId:'client-b',provider:'notion'}]};
      case '/api/operator-chat/task-b':return{id:'task-b',conversationId:'client-b',provider:'notion'};
      case '/api/operator-context/client-b':return{conversation:{id:'client-b'},client:{name:'Cliente B'}};
      default:throw Error('Caminho inesperado');
    }
  };
  await x.openAssistantForConversation('client-b','notion');
  assert.deepEqual(calls,[['/api/operator-chat','GET'],['/api/operator-chat/task-b','GET'],['/api/operator-context/client-b','GET']]);
  assert.equal(x.view,'assistant');
  assert.equal(vm.runInContext('operatorContext.conversation.id',x),'client-b');
  assert.equal(vm.runInContext('operatorThread.id',x),'task-b');
  await assert.rejects(x.openAssistantForConversation('group-id','central'),/conversa individual/);
});

test('referência do ChatGPT contém só o ID exato e exige perfil administrativo',async()=>{
  const x=fixture();
  Object.assign(x,{localMode:false,navigator:{clipboard:{writeText:async value=>{x.copied=value;}}}});
  assert.equal(x.conversationIntegrationActions({id:'group-id'}),'');
  assert.doesNotMatch(x.conversationIntegrationActions(x.state.conversations[0]),/ChatGPT/);
  assert.throws(()=>x.prepareConversationForChatGPT('client-a'),/administrativo/);
  x.state.user.role='admin';
  assert.doesNotMatch(x.conversationIntegrationActions(x.state.conversations[0]),/ChatGPT/);
  x.state.internalTools={integrations:{chatgptOAuth:true}};
  x.prepareConversationForChatGPT('client-b');
  assert.match(x.review.body,/href="https:\/\/chatgpt\.com\/"/);
  assert.equal(x.copied,undefined);
  await x.review.callback();
  assert.match(x.copied,/client-b/);
  assert.doesNotMatch(x.copied,/client-a|Cliente B|5544000000002/);
  x.state.user.role='agent';
  await assert.rejects(x.review.callback(),/Confirme seu acesso/);
});
