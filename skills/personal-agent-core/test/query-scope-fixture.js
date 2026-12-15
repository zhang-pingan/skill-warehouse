import {fixture} from './execution-fixture.js'
import {mkdirSync} from 'node:fs'
import assert from 'node:assert/strict'

/** Run a four-session project/source matrix in a private temporary SQLite ledger. */
export async function runScope(body) {
  const cleanup=[]
  const f=await fixture({after:fn=>cleanup.push(fn)},{historyRead:true})
  try {
    const {service:s}=f,{ledger:l,memory:m}=s,{db}=s.database
    const projects={},rows={},labels=new Map()
    const op=(action,args)=>s.operate({...args,action},f.scope)
    const get=args=>op('memory_get',args)
    const search=(query,args)=>op('memory_search',{query,...args})
    const history=(query,args)=>op('search_history',{query,...args})
    const discover=(query,args)=>s.readQuery('discover',{query,objective:query,...args})
    const sql=(query,...args)=>db.prepare(query).run(...args)
    function project(name) {
      const cwd=f.root+'/'+name
      mkdirSync(cwd,{recursive:true})
      const {projectId}=l.upsertProject({name,canonicalPath:cwd})
      projects[name]=projectId
      return {cwd,projectId}
    }
    const stamp='2026-11-10T12:00:00.000Z'
    for(const name of ['A','B']) {
      const {projectId,cwd}=project(name)
      for(const system of ['dsh','codex']) {
        const id=name+(system==='dsh'?'D':'C')
        const {sessionRefId:ref}=l.upsertSession({system,externalId:id,cwd,sourceKind:system==='codex'?'app_server_thread':'session',durability:'durable'})
        const {taskId}=l.createTask({objective:'invoice '+id,projectId,acceptance:['Verify invoice'],sourceKey:'native:scope-'+id})
        l.attachTaskSession(taskId,ref,{relation:'executor'})
        sql('INSERT INTO history_sessions(session_ref_id,title,revision,published_revision,scan_complete,updated_at) VALUES(?,?,1,1,1,?)',ref,id,stamp)
        function publish(order,text,owner=null,task=null,sourceSystem=system){
          const key=id+'-'+order
          const source={sessionRefId:ref,sourceSystem,sourceKind:'message',externalId:id,sourceUri:'test://'+id,sourceLocator:'seq:'+order,sourceIdentity:key,authorRole:'user',occurredAt:stamp,text,queueExtraction:false,taskId:task}
          const {evidenceId,contentHash}=l.ingestSource(source)
          labels.set(evidenceId,key)
          sql('INSERT INTO history_messages(message_id,session_ref_id,source_json,content_hash,occurred_at,source_order,ownership,evidence_id) VALUES(?,?,?,?,?,?,?,?)',key,ref,JSON.stringify(source),contentHash,stamp,order,owner?'assigned':'no-task',evidenceId)
          if(owner)sql('INSERT INTO session_task_messages VALUES(?,?)',owner,key)
          return evidenceId
        }
        const title='invoice '+id
        sql("INSERT INTO session_tasks(session_task_id,session_ref_id,title,goal,summary,state,first_activity_at,last_activity_at,context_version,extracted_version) VALUES(?,?,?,?,'','open',?,?,?,?)",id,ref,title,title,stamp,stamp,'v'+id,'v'+id)
        const evidenceId=publish(1,'invoice '+id+' Atlas uses SQLite. Common rule. Shared fact. '+(id==='AC'?'Nebula Crimson':id==='BD'?'Crimson':'')+' Qualified '+id,id)
        const raw=publish(2,'invoice unassigned '+id)
        const entity=(name,aliases=[])=>m.ensureEntity({name,type:'tool',state:'user-stated',aliases,evidenceId,quote:name}).id
        const link=mid=>sql('INSERT OR IGNORE INTO session_task_memories VALUES(?,?)',id,mid)
        rows[id]={name,id,taskId,projectId,system,cwd,ref,evidenceId,raw,publish,entity,link}
      }
    }
    project('empty')
    const record=(content,evidence,extra={})=>m.createRecord({kind:'fact',content,state:'user-stated',createdBy:'user',evidence,...extra})
    const quote=(row,text='Common rule.')=>({id:row.evidenceId,quote:text})
    const link=(row,taskId)=>sql('INSERT INTO task_sources VALUES(?,?,?,?,?,?,?)','history:'+row.id,taskId,row.ref,row.id,'v'+row.id,'[]',stamp)
    const filters={projectId:projects.A,sourceSystem:'dsh'}
    await body({f,s,l,m,db,op,get,search,history,discover,sql,projects,rows,labels,record,quote,link,filters})
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
    assert.deepEqual(f.calls,[])
  } finally {for(const fn of cleanup)await fn()}
}
