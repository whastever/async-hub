import type {DemandBoard,DemandView,DemandDelta} from "../../../packages/protocol/src/demand";
import {fingerprint} from "./agent-access";
const fields=["work","nodes","rooms","marks","progress","coverage","messages","origins","suggestions","deliveries","requirements","scopeChanges","changes","annotations"] as const;
/** 摘要仅用于减少传输量，不证明任何读取权限。 */
export function demandCursor(view:DemandView) {
  const cursor:Record<string,string>={};
  for(const field of fields)cursor[field]=fingerprint([view[field]]);
  cursor.tail=fingerprint(view.messages.slice(1));
  cursor.whole=fingerprint(view.messages);
  return cursor;
}
/** 相同内容只传基准下标，重排不传整条正文。 */
function reuse<T extends object>(rows:T[],base:T[]){
  const indices=new Map(base.map((x,i)=>[fingerprint(x),i]));
  return rows.map(x=>indices.get(fingerprint(x))??x);
}
/** 当前视图已重新鉴权。旧快照只用于比对，不能成为返还正文来源。 */
export function demandDelta(view:DemandView,prior:Record<string,string>,previous:()=>DemandBoard|undefined):DemandDelta {
  const known=demandCursor(view);
  const delta:DemandDelta={known,changes:{...view}};
  const changes=delta.changes;
  for(const field of fields)if(prior[field]===known[field])delete changes[field];
  // 撤销第一条批注或改图后，旧快照没有对应字段，须显式清空客户端的旧数组。
  if (prior.annotations !== known.annotations && !view.annotations) changes.annotations = [];
  if (prior.changes !== known.changes && !view.changes) changes.changes = [];
  if (prior.requirements !== known.requirements && !view.requirements) changes.requirements = [];
  if (prior.scopeChanges !== known.scopeChanges && !view.scopeChanges) changes.scopeChanges = [];
  if(prior.work && prior.work!==known.work && !view.work)delta.clearWork=true;
  if(changes.messages?.length){
    const prefix=fingerprint(view.messages.slice(0,-1));
    const drop=prior.whole===prefix?0:prior.tail===prefix?1:undefined;
    if(drop!==undefined){
      delete changes.messages;
      delta.append={drop,message:view.messages.at(-1)!};
    }
  }
  if(!(changes.nodes&&prior.nodes || changes.rooms&&prior.rooms || changes.work&&prior.work))return delta;
  const base=previous();
  if(!base || base.id!==view.id)return delta;
  if(changes.nodes && prior.nodes===fingerprint([base.nodes])){
    delta.nodes=reuse(view.nodes,base.nodes);
    delete changes.nodes;
  }
  if(changes.rooms && prior.rooms===fingerprint([base.rooms])){
    delta.rooms=reuse(view.rooms,base.rooms).map((x,i)=>{
      const old=base.rooms[i];
      if(typeof x==="number" || !old || old.id!==x.id || x.turns.length!==old.turns.length+1)return x;
      const turn=x.turns.at(-1)!;
      return fingerprint({...x,turns:x.turns.slice(0,-1)})===fingerprint(old)?{base:i,turn}:x;
    });
    delete changes.rooms;
  }
  if(changes.work && base.work && prior.work===fingerprint([base.work])){
    const {attempts,outputs,checks,teams,...rest}=changes.work;
    delta.work={...rest,
      attempts:reuse(attempts,base.work.attempts),
      outputs:reuse(outputs,base.work.outputs),
      checks:reuse(checks,base.work.checks),
      ...(teams?{teams:reuse(teams,base.work.teams??[])}:{})};
    delete changes.work;
  }
  return delta;
}
