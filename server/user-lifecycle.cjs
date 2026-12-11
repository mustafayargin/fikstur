'use strict';
const {randomUUID} = require('node:crypto');
const p = require('./policy.cjs');
const read = async (db,path) => (await db.ref(path).get()).val();
const owns = (row,id) => String(row?.playerId || row?.kullaniciId || row?.userId || row?.kisiId || row?.player_id || '') === String(id);
function assertTarget(root,id,actor) {
 const user=root?.users?.[id];
 if(!user?.authUid)throw new p.Fault(404,'Kullanıcı bulunamadı veya giriş hesabı eşleştirilmemiş.');
 const access=root.authAccess?.[user.authUid];
 if(id===actor.playerId || user.rol==='admin' || user.panelAdmin===true || access?.role==='admin')throw new p.Fault(403,'Yönetici hesabı kalıcı silinemez.');
 if(user.aktif!==false)throw new p.Fault(409,'Kalıcı silmeden önce hesabı pasifleştirin.');
 return user;
}
async function transaction(db,change) {
 let failure;
 const result=await db.ref().transaction(root=>{
  // The SDK can retry after concurrent changes; never retain an earlier failure.
  failure=null;
  if(root===null)return root;
  try{return change(root);}catch(error){failure=error;return undefined;}
 },undefined,false);
 if(failure)throw failure;
 if(!result.committed || !result.snapshot.val())throw new p.Fault(409,'Veriler değişti. Yenileyip tekrar deneyin.');
 return result.snapshot.val();
}
async function deletionSummary(db,actor,payload) {
 if(!actor.admin)throw new p.Fault(403,'Admin yetkisi gerekiyor.');
 const id=p.key(payload.id),root={users:{[id]:await read(db,`users/${id}`)},authAccess:{}};
 const uid=root.users[id]?.authUid;
 if(uid)root.authAccess[uid]=await read(db,`authAccess/${uid}`);
 const user=assertTarget(root,id,actor),preds=await read(db,'predictions');
 return {success:true,id,name:user.adSoyad||user.kullaniciAdi,username:user.kullaniciAdi,predictionCount:Object.values(preds||{}).filter(row=>owns(row,id)).length};
}
async function permanentDelete({auth,db},actor,payload) {
 if(!actor.admin)throw new p.Fault(403,'Admin yetkisi gerekiyor.');
 const id=p.key(payload.id);
 const prepared=await transaction(db,root=>{
  const completed=root.serverPrivate?.deletedUsers?.[id];
  if(completed && !root.users?.[id]) {
   if(p.normalizeName(payload.confirmUsername)!==completed.username)throw new p.Fault(400,'Onay için giriş adını doğru yazın.');
   return root;
  }
  const pending=root.serverPrivate?.deletingUsers?.[id];
  if(pending && !root.users?.[id]) {
   if(p.normalizeName(payload.confirmUsername)!==pending.username)throw new p.Fault(400,'Onay için giriş adını doğru yazın.');
   return root;
  }
  const user=assertTarget(root,id,actor);
  if(p.normalizeName(payload.confirmUsername)!==p.normalizeName(user.kullaniciAdi))throw new p.Fault(400,'Onay için giriş adını doğru yazın.');
  root.serverPrivate ||= {};root.serverPrivate.deletingUsers ||= {};
  const job=root.serverPrivate.deletingUsers[id];
  if(job && job.authUid!==user.authUid)throw new p.Fault(409,'Hesap kimliği değişti.');
  root.serverPrivate.deletingUsers[id]=job||{id,authUid:user.authUid,username:p.normalizeName(user.kullaniciAdi),name:user.adSoyad||'',startedAt:new Date().toISOString(),actorId:actor.playerId};
  user.deletionPending=true;
  root.authAccess ||= {};root.authAccess[user.authUid] ||= {playerId:id,role:'user'};
  root.authAccess[user.authUid].active=false;
  return root;
 });
 if(prepared.serverPrivate?.deletedUsers?.[id] && !prepared.users?.[id])return {success:true,id,alreadyDeleted:true};
 const job=prepared.serverPrivate.deletingUsers[id];
 // Auth and RTDB cannot be one distributed transaction. A durable pending job
 // keeps the account disabled and makes retries safe after either step fails.
 try{await auth.updateUser(job.authUid,{disabled:true});}catch(e){if(e.code!=='auth/user-not-found')throw e;}
 try{await auth.revokeRefreshTokens(job.authUid);}catch(e){if(e.code!=='auth/user-not-found')throw e;}
 try{await auth.deleteUser(job.authUid);}catch(e){if(e.code!=='auth/user-not-found')throw e;}
 const committed=await transaction(db,root=>{
  const currentJob=root.serverPrivate?.deletingUsers?.[id];
  if(!currentJob && root.serverPrivate?.deletedUsers?.[id])return root;
  if(currentJob?.authUid!==job.authUid || (root.users?.[id] && root.users[id].authUid!==job.authUid))throw new p.Fault(409,'Hesap kimliği değişti; silme durduruldu.');
  let count=0;
  for(const [key,row]of Object.entries(root.predictions||{}))if(owns(row,id)){delete root.predictions[key];count++;}
  // Prevent an old trash bundle from restoring this user's profile/predictions.
  const trash=root.settings?.dataManagementTrash||{};
  for(const [key,bundle]of Object.entries(trash)){
   if(!Array.isArray(bundle?.records))continue;
   const records=bundle.records.filter(record=>record.path!==`users/${id}` && !(String(record.path||'').startsWith('predictions/') && owns(record.value,id)));
   if(records.length===bundle.records.length)continue;
   if(!records.length)delete trash[key];else trash[key]={...bundle,records,recordCount:records.length};
  }
  for(const map of [root.predictionLogs,root.settings?.auditLogs])for(const log of Object.values(map||{})) {
   if(String(log.targetPlayerId||log.playerId||'')===id && !log.targetPlayerName)log.targetPlayerName=job.name;
   if(String(log.actorId||'')===id && !log.actorName)log.actorName=job.name;
  }
  for(const [key,token]of Object.entries(root.fcmTokens||{}))if(token.authUid===job.authUid || String(token.playerId||token.userId||'')===id)delete root.fcmTokens[key];
  if(root.presence){delete root.presence[id];delete root.presence[job.authUid];}
  if(root.users)delete root.users[id];if(root.authAccess)delete root.authAccess[job.authUid];
  root.serverPrivate.deletedUsers ||= {};
  root.serverPrivate.deletedUsers[id]={id,username:job.username,name:job.name,deletedAt:new Date().toISOString(),deletedBy:actor.playerId,predictionCount:count};
  delete root.serverPrivate.deletingUsers[id];
  root.settings ||= {};root.settings.auditLogs ||= {};
  root.settings.auditLogs[`user_deleted_${id}`]={id:`user_deleted_${id}`,type:'user',actionType:'user_permanent_delete',actionLabel:'Kişi kalıcı silindi',targetPlayerId:id,targetPlayerName:job.name,actorId:actor.playerId,actorName:actor.profile?.adSoyad||'',actorRole:'admin',createdAt:new Date().toISOString(),detail:`${job.name}: hesap ve ${count} tahmin silindi.`};
  return root;
 });
 return {success:true,id,predictionCount:committed.serverPrivate.deletedUsers[id].predictionCount};
}
function newPlayerId(){return `player-${randomUUID()}`;}
// Recheck at commit time, not only at the start of a slow request.
async function commitPrediction(db,playerId,updates) {
 await transaction(db,root=>{
  const user=root.users?.[playerId];
  if(!user || user.aktif===false || user.deletionPending || root.serverPrivate?.deletingUsers?.[playerId] || root.serverPrivate?.deletedUsers?.[playerId])throw new p.Fault(409,'Tahmin sahibi pasif veya silinmiş.');
  for(const [path,value]of Object.entries(updates)){
   const keys=path.split('/');let at=root;
   for(const key of keys.slice(0,-1)){at[key] ||= {};at=at[key];}
   if(value===null)delete at[keys.at(-1)];else at[keys.at(-1)]=value;
  }
  return root;
 });
}
async function commitUser(db,id,authUid,updates) {
 await transaction(db,root=>{
  if(root.users?.[id]?.authUid!==authUid || root.users?.[id]?.deletionPending || root.serverPrivate?.deletingUsers?.[id] || root.serverPrivate?.deletedUsers?.[id])throw new p.Fault(409,'Silme işlemi sürüyor; hesap değiştirilemez.');
  for(const [path,value]of Object.entries(updates)){
   const keys=path.split('/');let at=root;
   for(const key of keys.slice(0,-1)){at[key] ||= {};at=at[key];}
   if(value===null)delete at[keys.at(-1)];else at[keys.at(-1)]=value;
  }
  return root;
 });
}
module.exports={newPlayerId,deletionSummary,permanentDelete,commitPrediction,commitUser};
