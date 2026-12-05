import crypto from 'node:crypto';
export function appendAudit(db,{actor=null,event,entity_type='system',entity_id='',details={}}){
  const previous=db.prepare('SELECT hash FROM audit_events ORDER BY id DESC LIMIT 1').get()?.hash||'GENESIS';
  const created_at=new Date().toISOString(),payload=JSON.stringify({actor,event,entity_type,entity_id:String(entity_id),details,previous,created_at}),hash=crypto.createHash('sha256').update(payload).digest('hex');
  db.prepare('INSERT INTO audit_events(actor_id,event,entity_type,entity_id,details,previous_hash,hash,created_at) VALUES(?,?,?,?,?,?,?,?)').run(actor,event,entity_type,String(entity_id),JSON.stringify(details),previous,hash,created_at);return hash;
}
export function verifyAudit(db){
  let previous='GENESIS';
  for(const row of db.prepare('SELECT * FROM audit_events ORDER BY id').iterate()){
    if(row.previous_hash!==previous){
      return {valid:false, reason:'previous_hash_mismatch', message:`سجل التدقيق تالف: هاش السابق لا يطابق في السجل رقم ${row.id}`, recordId: row.id, expectedPrevious: previous, actualPrevious: row.previous_hash};
    }
    let details;
    try{details=JSON.parse(row.details);}catch{
      return {valid:false, reason:'details_parse_error', message:`تعذر تحليل تفاصيل السجل رقم ${row.id}`, recordId: row.id};
    }
    const payload=JSON.stringify({actor:row.actor_id,event:row.event,entity_type:row.entity_type,entity_id:row.entity_id,details,previous,created_at:row.created_at});
    const hash=crypto.createHash('sha256').update(payload).digest('hex');
    if(hash!==row.hash){
      return {valid:false, reason:'hash_mismatch', message:`هاش السجل رقم ${row.id} لا يطابق المحتوى`, recordId: row.id, expectedHash: hash, actualHash: row.hash};
    }
    previous=row.hash;
  }
  return {valid:true, tip: db.prepare('SELECT id,hash FROM audit_events ORDER BY id DESC LIMIT 1').get()||{id:0,hash:'GENESIS'}, checked_at: new Date().toISOString()};
}
