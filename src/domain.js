import {LEVEL_ONE,getCloudType} from './taxonomy.js';
export const FORMAT='cloud-catcher';
const now=()=>new Date().toISOString();
const uuid=()=>crypto.randomUUID();

function cleanAlternatives(alternatives=[],primaryId=''){
  if(!Array.isArray(alternatives))return[];
  const out=[];
  for(const id of alternatives){
    const clean=String(id||'').trim();
    if(!clean||clean===primaryId||!getCloudType(clean)||out.includes(clean))continue;
    out.push(clean);
    if(out.length>=5)break;
  }
  return out;
}

function assertDetectionTypeAndStatus(cloudTypeId,status){
  if(!['proposed','confirmed','rejected'].includes(status))throw new Error('Invalid detection status');
  if(cloudTypeId!=='unknown'&&!getCloudType(cloudTypeId))throw new Error(`Unknown cloud type: ${cloudTypeId}`);
  if(status==='confirmed'&&cloudTypeId==='unknown')throw new Error('Choose one of the ten cloud genera before confirming');
}

export function emptyLibrary(){const t=now();return{format:FORMAT,sessions:[],photos:[],detections:[],albums:[],createdAt:t,updatedAt:t}}
export function makeSession({name='Cloud session',location='Unknown',observedAt=now(),notes='',source='manual'}){const t=now();return{id:uuid(),name,location:location.trim()||'Unknown',observedAt,notes,source,photoIds:[],createdAt:t,updatedAt:t}}
export function makePhoto({sessionId=null,location='Unknown',observedAt=now(),imageRef=null,originalName=null,notes='',source='manual',width=null,height=null}){const t=now();return{id:uuid(),sessionId,location:location.trim()||'Unknown',observedAt,imageRef,originalName,notes,source,width,height,createdAt:t,updatedAt:t}}
export function normalizeRegion(region){if(!region)return{type:'rect',x:0,y:0,width:1,height:1};if(region.type==='rect'){const clamp=v=>Math.max(0,Math.min(1,Number(v)));const x=clamp(region.x),y=clamp(region.y),width=clamp(region.width),height=clamp(region.height);return{type:'rect',x,y,width:Math.min(width,1-x),height:Math.min(height,1-y)}}if(region.type==='polygon'&&Array.isArray(region.points)&&region.points.length>=3){return{type:'polygon',points:region.points.map(([x,y])=>[Math.max(0,Math.min(1,Number(x))),Math.max(0,Math.min(1,Number(y)))])}}throw new Error('Invalid detection region')}
export function makeDetection({photoId,cloudTypeId,confidence=null,region=null,status='proposed',notes='',source='manual',explanation='',alternatives=[],visionRequestId=null}){if(!photoId)throw new Error('photoId is required');assertDetectionTypeAndStatus(cloudTypeId,status);const det={id:uuid(),photoId,cloudTypeId,confidence:confidence==null?null:Math.max(0,Math.min(1,Number(confidence))),region:normalizeRegion(region),status,notes:String(notes||''),explanation:String(explanation||''),alternatives:cleanAlternatives(alternatives,cloudTypeId),source,createdAt:now(),updatedAt:now()};if(visionRequestId)det.visionRequestId=String(visionRequestId).slice(0,128);return det}
export function makeAlbum({name,location=null,level=1,automatic=false}){const t=now();return{id:uuid(),name,location,level,automatic,detectionIds:[],createdAt:t,updatedAt:t}}
export function addSession(library,session){const next=structuredClone(library);next.sessions.push(session);next.updatedAt=now();return next}
export function addPhoto(library,photo){const next=structuredClone(library);if(photo.sessionId){const session=next.sessions.find(s=>s.id===photo.sessionId);if(!session)throw new Error('Session not found');if(!session.photoIds.includes(photo.id))session.photoIds.push(photo.id)}next.photos.push(photo);next.updatedAt=now();return next}
export function updatePhoto(library,photoId,patch){const next=structuredClone(library);const photo=next.photos.find(p=>p.id===photoId);if(!photo)throw new Error('Photo not found');if(patch.location!==undefined)photo.location=String(patch.location||'').trim()||'Unknown';if(patch.observedAt!==undefined&&String(patch.observedAt).trim())photo.observedAt=String(patch.observedAt).trim();if(patch.notes!==undefined)photo.notes=String(patch.notes||'');const t=now();photo.updatedAt=t;next.updatedAt=t;return next}
function addDetection(library,detection){if(!library.photos.some(p=>p.id===detection.photoId))throw new Error('Photo not found');assertDetectionTypeAndStatus(detection.cloudTypeId,detection.status);const next=structuredClone(library);next.detections.push(detection);next.updatedAt=now();return next}
export function addCatch(library,{photo,detections=[]}){let next=addPhoto(library,photo);for(const detection of detections)next=addDetection(next,detection);return next}
export function updateDetection(library,detectionId,patch){const next=structuredClone(library);const detection=next.detections.find(d=>d.id===detectionId);if(!detection)throw new Error('Detection not found');const nextCloudTypeId=patch.cloudTypeId!==undefined?patch.cloudTypeId:detection.cloudTypeId;const nextStatus=patch.status!==undefined?patch.status:detection.status;assertDetectionTypeAndStatus(nextCloudTypeId,nextStatus);detection.cloudTypeId=nextCloudTypeId;detection.status=nextStatus;if(patch.confidence!==undefined)detection.confidence=patch.confidence==null?null:Math.max(0,Math.min(1,Number(patch.confidence)));if(patch.region!==undefined)detection.region=normalizeRegion(patch.region);if(patch.notes!==undefined)detection.notes=String(patch.notes||'');if(patch.explanation!==undefined)detection.explanation=String(patch.explanation||'');if(patch.alternatives!==undefined)detection.alternatives=cleanAlternatives(patch.alternatives,detection.cloudTypeId);detection.updatedAt=now();next.updatedAt=now();return next}
export function addDetectionToAlbum(library,albumId,detectionId){const next=structuredClone(library);const album=next.albums.find(a=>a.id===albumId);if(!album)throw new Error('Album not found');if(!next.detections.some(d=>d.id===detectionId))throw new Error('Detection not found');if(!album.detectionIds.includes(detectionId))album.detectionIds.push(detectionId);next.updatedAt=now();return next}
export function pendingProposals(library){const photos=new Set(library.photos.map(p=>p.id));return library.detections.filter(d=>d.status==='proposed'&&photos.has(d.photoId))}
export function confirmedDetections(library,location=null){const photos=new Map(library.photos.map(p=>[p.id,p]));return library.detections.filter(d=>d.status==='confirmed'&&getCloudType(d.cloudTypeId)).filter(d=>{const p=photos.get(d.photoId);return p&&(!location||p.location.toLocaleLowerCase()===location.toLocaleLowerCase())})}
export function levelProgress(library,level=1,location=null){const required=LEVEL_ONE.filter(c=>c.level===level);const caught=new Set(confirmedDetections(library,location).map(d=>d.cloudTypeId));const caughtIds=required.filter(c=>caught.has(c.id)).map(c=>c.id);return{level,location,caught:caughtIds.length,required:required.length,complete:caughtIds.length===required.length,caughtIds,missingIds:required.filter(c=>!caught.has(c.id)).map(c=>c.id)}}
export function locationCollections(library,level=1){return[...new Set(library.photos.map(p=>p.location))].sort().map(location=>levelProgress(library,level,location))}
export function validateLibrary(value){if(!value||value.format!==FORMAT)throw new Error('Not a Cloud Catcher archive');if(!Array.isArray(value.sessions)||!Array.isArray(value.photos)||!Array.isArray(value.detections)||!Array.isArray(value.albums))throw new Error('Invalid Cloud Catcher library');return value}

// Explicitly expose the browser-facing mutation used by app.js.
export {addDetection};
