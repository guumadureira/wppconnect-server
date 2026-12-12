import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {groupMessage} from '../group-pilot.mjs';
import {createGroupHistory,authorLabel} from '../group-history.mjs';

test('Contato único, telefone, perfil e identificador interno',()=>{
 const contacts=[{name:'Ana',phone:'5544999991111'}];
 assert.equal(authorLabel('5544999991111@c.us',contacts,'Bia'),'Ana');
 assert.equal(authorLabel('5544999991111:7@s.whatsapp.net'),'+55 (44) 99999-1111');
 assert.equal(authorLabel('5544999991111@c.us',contacts.concat(contacts),'Bia'),'Bia');
 assert.match(authorLabel('5544999991111@lid',contacts),/^Participante [A-F0-9]{6}$/);
 assert.equal(authorLabel('Ana Silva'),'Ana Silva');
});
test('Perfil vale apenas no grupo de origem e preserva a identidade anterior',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 const history=createGroupHistory(db),a=history.create({name:'Obra A'}),b=history.create({name:'Obra B'});
 const chatId='12345@g.us',author='32456789@lid';
 const raw={chatId,isGroupMsg:true,author,body:'oi',timestamp:Math.floor(Date.now()/1000),id:'abc',type:'chat',sender:{pushname:'Bia'}};
 const m=groupMessage(raw,new Set([chatId]));
 assert.equal(m.authorName,'Bia');
 history.receive(a.id,{...m,session:'s'});
 history.receive(b.id,{...m,session:'s',id:'def',authorName:undefined});
 assert.equal(history.detail(a.id).messages[0].displayName,'Bia');
 assert.equal(history.detail(a.id).messages[0].author,author);
 const messageId=history.detail(a.id).messages[0].id;
 assert.throws(()=>history.alias(b.id,{messageId,name:'Teste'}));
 assert.throws(()=>history.alias(a.id,{messageId,name:' '}));
 history.alias(a.id,{messageId,name:'Beatriz'});
 history.receive(a.id,{...m,session:'s',id:'ghi',authorName:'Outro perfil'});
 assert.equal(history.detail(a.id).messages[0].displayName,'Beatriz');
 assert.equal(history.detail(a.id).messages[1].displayName,'Beatriz');
 assert.match(history.detail(b.id).messages[0].displayName,/^Participante /);
 }finally{db.close();}
});
test('Primeiro contato, 24 horas exatas, conta restrita e demonstração',()=>{
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
 const code=html.slice(html.indexOf('function requiresTemplate('),html.indexOf('function chat(c)'));
 const state={mode:'live',user:{role:'admin'},internalTools:{templates:{enabled:true}}};
 const notice=new Function('state','Date',code+';return templateNotice')(state,{now:()=>90000000});
 const c={id:'abc',status:'open'};
 assert.match(notice(c),/retomadas\?conversa=abc/);
 assert.equal(notice({...c,last_inbound:3600001}),'');
 assert.match(notice({...c,last_inbound:3600000}),/encerrada/);
 state.user.role='agent';
 assert.doesNotMatch(notice(c),/href/);
 state.mode='demo';
 assert.equal(notice(c),'');
});
