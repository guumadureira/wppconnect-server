import {randomUUID} from 'node:crypto';

export function createWorkRecords(db,{api,sources,context,checkParent,uuid,addEvent,origin,query,fail}){
  const get=(sql,...args)=>db.prepare(sql).get(...args);
  const all=(sql,...args)=>db.prepare(sql).all(...args);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  db.exec(`CREATE TABLE IF NOT EXISTS message_works(message_id TEXT PRIMARY KEY,client_id TEXT NOT NULL,work_id TEXT NOT NULL,work_name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS work_records(id TEXT PRIMARY KEY,message_id TEXT NOT NULL,conversation_id TEXT NOT NULL,client_id TEXT NOT NULL,work_id TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',remote_id TEXT,error TEXT,next_attempt INTEGER NOT NULL DEFAULT 0,UNIQUE(message_id,kind));
    UPDATE work_records SET state='uncertain',error='Operação interrompida. Confira no Notion.' WHERE state='sending';`);
  const relates=(page,key,id)=>page.properties?.[key]?.relation?.some(r=>uuid(r.id)===id);
  async function checkedPage(id,source,client){
    const page=await api('pages/'+uuid(id));checkParent(page,source);
    if(!relates(page,'Cliente cadastrado',client))fail(409,'O registro no Notion não pertence ao cliente atual.');
    return page;
  }
  function records(id){
    return all('SELECT r.*,m.status AS delivery FROM work_records r JOIN messages m ON m.id=r.message_id JOIN conversation_context c ON c.conversation_id=r.conversation_id AND c.client_id=r.client_id WHERE r.conversation_id=? ORDER BY r.rowid DESC',id).map(r=>({...r,payload:JSON.parse(r.payload)}));
  }
  function links(id){return all('SELECT w.* FROM message_works w JOIN messages m ON w.message_id=m.id JOIN conversation_context c ON c.conversation_id=m.conversation_id AND c.client_id=w.client_id WHERE m.conversation_id=?',id);}
  async function assign(chat,body,actor){
    const c=context(chat.id),work=uuid(body.workId);
    if(!c.client_id||body.version!==c.version)fail(409,'Atualize o vínculo do cliente antes de salvar.');
    const m=get('SELECT * FROM messages WHERE id=? AND conversation_id=?',body.messageId,chat.id);
    if(!m)fail(404,'Mensagem não encontrada nesta conversa.');
    const page=await checkedPage(work,sources.works,c.client_id);
    const title=(page.properties?.Trabalho?.title||[]).map(t=>t.plain_text??t.text?.content).join('')||'Trabalho';
    if(context(chat.id).version!==c.version)fail(409,'O contexto mudou. Atualize a conversa.');
    const previous=get('SELECT * FROM message_works WHERE message_id=?',m.id);
    if(previous?.work_id===work&&previous.client_id===c.client_id)return;
    if(get('SELECT id FROM work_records WHERE message_id=?',m.id))fail(409,'Esta mensagem já possui registro de documento ou tarefa. Confira o registro antes de alterar a obra.');
    db.exec('BEGIN IMMEDIATE');
    try{
      run('INSERT OR REPLACE INTO message_works VALUES(?,?,?,?)',m.id,c.client_id,work,title);
      run('UPDATE conversation_context SET version=version+1 WHERE conversation_id=?',chat.id);
      addEvent(chat.id,{key:randomUUID(),workId:work,messageId:m.id,kind:'contexto',summary:'Mensagem vinculada à obra '+title,actor:actor.signatureName,source:'Atendente'});
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  async function register(chat,body,actor){
    const c=context(chat.id),m=get('SELECT * FROM messages WHERE id=? AND conversation_id=?',body.messageId,chat.id);
    if(!m||!c.client_id||body.clientId!==c.client_id)fail(409,'Confira a mensagem e o cliente.');
    const link=get('SELECT * FROM message_works WHERE message_id=? AND client_id=?',m.id,c.client_id);
    if(!link||link.work_id!==body.workId)fail(409,'Vincule a mensagem à obra antes de registrar.');
    const kind=body.kind;
    let payload;
    if(kind==='task'){
      const owner=get('SELECT id,name FROM agents WHERE active=1 AND id=?',String(body.ownerId||''));
      if(!owner||typeof body.title!=='string'||!body.title.trim()||body.title.length>160||!/^\d{4}-\d\d-\d\d$/.test(body.due)||!Number.isFinite(Date.parse(body.due))||new Date(body.due).toISOString().slice(0,10)!==body.due)fail(400,'Confira atividade, responsável e prazo.');
      payload={title:body.title.trim(),due:body.due,owner:owner.name,ownerId:owner.id};
    }else if(kind==='document'){
      const file=get('SELECT a.id,a.name FROM media a JOIN message_media mm ON mm.media_id=a.id WHERE mm.message_id=?',m.id);
      if(!file||m.direction!=='out'||typeof body.versionLabel!=='string'||!body.versionLabel.trim()||body.versionLabel.length>60)fail(400,'Selecione um arquivo enviado e informe a versão.');
      payload={file:file.name,fileId:file.id,version:body.versionLabel.trim(),proposal:uuid(body.proposalId)};
      const p=await checkedPage(payload.proposal,sources.proposals,c.client_id);
      if(!relates(p,'Trabalhos vinculados',link.work_id))fail(409,'A proposta não está vinculada a esta obra no Notion.');
    }else fail(400,'Tipo de registro inválido.');
    const current=get('SELECT * FROM message_works WHERE message_id=?',m.id);
    if(context(chat.id).client_id!==c.client_id||current?.work_id!==link.work_id||current.client_id!==c.client_id)fail(409,'O vínculo mudou.');
    const encoded=JSON.stringify(payload),existing=get('SELECT * FROM work_records WHERE message_id=? AND kind=?',m.id,kind);
    if(existing){if(existing.payload!==encoded||existing.client_id!==c.client_id||existing.work_id!==link.work_id)fail(409,'Já existe um registro para esta mensagem.');return;}
    run('INSERT INTO work_records(id,message_id,conversation_id,client_id,work_id,kind,payload) VALUES(?,?,?,?,?,?,?)',randomUUID(),m.id,chat.id,c.client_id,link.work_id,kind,encoded);
  }
  const rich=content=>[{type:'text',text:{content}}];
  let worker;
  async function deliver(r){
    const p=JSON.parse(r.payload);
    const check=()=>{if(context(r.conversation_id).client_id!==r.client_id)fail(409,'Cliente alterado. Confira o vínculo.');};
    check();await checkedPage(r.work_id,sources.works,r.client_id);
    const ref='Mensagem '+r.message_id+' · Conversa '+r.conversation_id;
    const refText=rich(ref),base=origin();
    if(/^https:\/\//.test(base)){
      const target=new URL('/',base);target.searchParams.set('conversation',r.conversation_id);target.searchParams.set('message',r.message_id);
      refText[0].text.link={url:target.href};
    }
    let id;
    if(r.kind==='task'){
      const matches=await query(sources.tasks,{property:'Trabalho integrado',relation:{contains:r.work_id}});
      const normalized=value=>value.trim().toLocaleLowerCase('pt-BR');
      const same=matches.rows.filter(page=>relates(page,'Cliente cadastrado',r.client_id)
        &&normalized((page.properties?.Atividade?.title||[]).map(t=>t.plain_text??t.text?.content??'').join(''))===normalized(p.title)
        &&page.properties?.Prazo?.date?.start===p.due);
      if(same.length||!matches.complete)fail(409,'Confira a atividade equivalente ou a lista incompleta no Notion antes de criar outra.');
      const schema=await api('data_sources/'+uuid(sources.tasks));
      const names=schema.properties?.Responsável?.select?.options||[];
      const normalize=s=>s.trim().toLocaleLowerCase('pt-BR');
      const exact=names.find(o=>normalize(o.name)===normalize(p.owner));
      const first=normalize(p.owner).split(/\s+/)[0];
      const unique=all('SELECT name FROM agents WHERE active=1').filter(a=>normalize(a.name).split(/\s+/)[0]===first).length===1;
      const selected=exact||(unique&&names.find(o=>normalize(o.name)===first));
      check();
      const result=await api('pages','POST',{parent:{type:'data_source_id',data_source_id:sources.tasks},properties:{...(selected?{'Responsável':{select:{name:selected.name}}}:{}),Atividade:{title:rich(p.title)},Prazo:{date:{start:p.due}},'Cliente cadastrado':{relation:[{id:r.client_id}]},'Trabalho integrado':{relation:[{id:r.work_id}]}},notifications:{mode:'silent'},children:[{object:'block',type:'paragraph',paragraph:{rich_text:[...rich('Responsável na central: '+p.owner+' · '),...refText]}}]});
      id=uuid(result.id);
    }else{
      const proposal=await checkedPage(p.proposal,sources.proposals,r.client_id);
      if(!relates(proposal,'Trabalhos vinculados',r.work_id))fail(409,'A proposta mudou de obra.');
      check();
      const status=get('SELECT status FROM messages WHERE id=?',r.message_id).status;
      const label=({sent:'aceito pela Meta',delivered:'entregue',read:'lido',sending:'em envio',unknown:'sem confirmação',failed:'falhou',simulated:'simulado'})[status]||status;
      const paragraph={rich_text:[...rich(p.file+' · versão '+p.version+' · '+label+' · '),...refText]};
      if(r.remote_id){await api('blocks/'+uuid(r.remote_id),'PATCH',{paragraph});id=r.remote_id;}
      else{
        try{const result=await api('blocks/'+p.proposal+'/children','PATCH',{children:[{object:'block',type:'paragraph',paragraph}]});id=uuid(result.results?.[0]?.id);}
        catch(e){e.uncertain=true;throw e;}
      }
      run('UPDATE work_records SET synced_status=? WHERE id=?',status,r.id);
    }
    run("UPDATE work_records SET state='synced',remote_id=?,error=NULL WHERE id=?",id,r.id);
  }
  if(!all('PRAGMA table_info(work_records)').some(c=>c.name==='synced_status'))db.exec('ALTER TABLE work_records ADD COLUMN synced_status TEXT');
  function flush(){
    if(worker)return worker;
    worker=(async()=>{
      for(const r of all("SELECT r.* FROM work_records r JOIN messages m ON m.id=r.message_id WHERE (r.state IN ('pending','error') OR (r.kind='document' AND r.state='synced' AND r.synced_status<>m.status)) AND r.next_attempt<=? ORDER BY r.rowid LIMIT 10",Date.now())){
        run("UPDATE work_records SET state='sending' WHERE id=?",r.id);
        try{await deliver(r);}catch(e){run('UPDATE work_records SET state=?,error=?,next_attempt=? WHERE id=?',e.uncertain?'uncertain':'error',e.message,Date.now()+60000,r.id);}
      }
    })().finally(()=>{worker=null;});return worker;
  }
  return{assign,register,links,records,flush};
}
