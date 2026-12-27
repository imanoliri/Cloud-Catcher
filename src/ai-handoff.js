import {LEVEL_ONE,getCloudType} from './taxonomy.js';
import {levelProgress,locationCollections,pendingProposals,validateLibrary} from './domain.js';

export const AI_SUMMARY_FORMAT='cloud-catcher-ai-summary';
export const AI_SUMMARY_SCHEMA_VERSION='1';
export const MAX_PROPOSAL_CATCHES=50;
export const MAX_PROPOSAL_DETECTIONS_PER_CATCH=25;
export const MAX_TEXT_LENGTH=500;
export const MAX_LOCATION_LENGTH=120;
export const MAX_NAME_LENGTH=160;
export const MIN_RECT_SPAN=0.01;
const MAX_DIMENSION=20000;
const MAX_POLYGON_POINTS=100;

const CONTROL_CHARS_RE=/[\u0000-\u001F\u007F-\u009F]/g;
const DATA_URL_TEXT_RE=/data:[a-z0-9.+-]+\/[a-z0-9.+-]+[^,\s]*,[^\s"']*/gi;
const HTTP_URL_RE=/https?:\/\/[^\s"'<>]+/gi;
const LEGACY_API_MEDIA_RE=/\/api\/(?:images|snippets|clouds\/photos)\/[^\s"'<>]*/gi;
const BEARER_RE=/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const TOKEN_RE=/\b(?:ya29\.[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|gh[opsu]_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,})/g;
const DRIVE_ID_RE=/\bgdrive-[A-Za-z0-9_-]+/gi;
const KV_SECRET_RE=/\b(?:access_token|refresh_token|client_secret|api_key|secret)\s*[:=]\s*[^\s,;"']+/gi;
const DRIVE_HOST_RE=/\bdrive\.google\.com[^\s"'<>]*/gi;
const SAFE_IMAGE_DATA_URL_RE=/^data:image\/(?:jpeg|jpg|png|webp|svg\+xml)(?:;[a-z0-9.+-]+=[^;,]+)*(?:;base64)?,/i;

const FORBIDDEN_SUMMARY_KEYS=new Set([
  'imageRef',
  'snippetRef',
  'imageDataUrl',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'token',
  'tokenProvider',
  'clientId',
  'client_id',
  'authorization',
  'cookie',
  'apiKey',
  'api_key',
  'secret',
  'mediaFileId',
  'mediaHash',
  'folderId',
  'webViewLink',
  'downloadUrl',
  'driveUrl',
  'url',
]);

const SENSITIVE_VALUE_PATTERNS=[
  {label:'data:image/',re:/data:image\//i},
  {label:'data:application/',re:/data:application\//i},
  {label:'http(s) URL',re:/https?:\/\//i},
  {label:'/api/images/',re:/\/api\/images\//i},
  {label:'/api/snippets/',re:/\/api\/snippets\//i},
  {label:'/api/clouds/photos/',re:/\/api\/clouds\/photos\//i},
  {label:'Bearer token',re:/\bBearer\s+[A-Za-z0-9._~+/=-]+/i},
  {label:'ya29 token',re:/\bya29\.[A-Za-z0-9._-]+/},
  {label:'sk- token',re:/\bsk-[A-Za-z0-9_-]{8,}/},
  {label:'gho_/ghp_ token',re:/\bgh[op]_[A-Za-z0-9_]{8,}/},
  {label:'gdrive- ID',re:/\bgdrive-[A-Za-z0-9_-]+/i},
  {label:'drive.google.com',re:/drive\.google\.com/i},
  {label:'refresh_token',re:/refresh_token/i},
  {label:'access_token',re:/access_token/i},
];

function isPlainObject(value){
  if(value===null||typeof value!=='object'||Array.isArray(value))return false;
  const proto=Object.getPrototypeOf(value);
  return proto===Object.prototype||proto===null;
}

function round4(value){
  return Math.round(value*10000)/10000;
}

function clamp01(value){
  return Math.max(0,Math.min(1,value));
}

export function stripControlChars(value,maxLength=MAX_TEXT_LENGTH){
  if(value==null)return '';
  return String(value)
    .replace(/[\r\n\t]+/g,' ')
    .replace(CONTROL_CHARS_RE,'')
    .replace(/\s{2,}/g,' ')
    .trim()
    .slice(0,maxLength);
}

export function redactSensitiveText(value,maxLength=MAX_TEXT_LENGTH){
  const cleaned=stripControlChars(value,maxLength*2);
  if(!cleaned)return '';
  return cleaned
    .replace(DATA_URL_TEXT_RE,'[redacted]')
    .replace(HTTP_URL_RE,'[redacted]')
    .replace(DRIVE_HOST_RE,'[redacted]')
    .replace(LEGACY_API_MEDIA_RE,'[redacted]')
    .replace(BEARER_RE,'[redacted]')
    .replace(TOKEN_RE,'[redacted]')
    .replace(DRIVE_ID_RE,'[redacted]')
    .replace(KV_SECRET_RE,'[redacted]')
    .replace(/\s{2,}/g,' ')
    .trim()
    .slice(0,maxLength);
}

export function normalizeRegionToRect(region){
  if(!isPlainObject(region))return{type:'rect',x:0,y:0,width:1,height:1};
  if(region.type==='polygon'&&Array.isArray(region.points)&&region.points.length>=3){
    const valid=region.points
      .filter(p=>Array.isArray(p)&&p.length>=2&&Number.isFinite(Number(p[0]))&&Number.isFinite(Number(p[1])))
      .map(p=>[clamp01(Number(p[0])),clamp01(Number(p[1]))]);
    if(valid.length>=3){
      const xs=valid.map(p=>p[0]);
      const ys=valid.map(p=>p[1]);
      const x=round4(Math.min(...xs));
      const y=round4(Math.min(...ys));
      const width=round4(Math.min(Math.max(...xs)-x,1-x));
      const height=round4(Math.min(Math.max(...ys)-y,1-y));
      if(width>0&&height>0)return{type:'rect',x,y,width,height};
    }
    return{type:'rect',x:0,y:0,width:1,height:1};
  }
  const rx=Number(region.x);
  const ry=Number(region.y);
  const rw=Number(region.width);
  const rh=Number(region.height);
  if(![rx,ry,rw,rh].every(Number.isFinite)){
    return{type:'rect',x:0,y:0,width:1,height:1};
  }
  const x=round4(clamp01(rx));
  const y=round4(clamp01(ry));
  const width=round4(Math.min(clamp01(rw),1-x));
  const height=round4(Math.min(clamp01(rh),1-y));
  if(width<=0||height<=0)return{type:'rect',x:0,y:0,width:1,height:1};
  return{type:'rect',x,y,width,height};
}

export function cleanAlternatives(alternatives,primaryId){
  if(!Array.isArray(alternatives))return[];
  const out=[];
  for(const raw of alternatives){
    if(typeof raw!=='string')continue;
    const id=stripControlChars(raw,64).toLowerCase();
    if(!id||id===primaryId||!getCloudType(id)||out.includes(id))continue;
    out.push(id);
    if(out.length>=5)break;
  }
  return out;
}

export function buildAiSummary(library,{location=null,exportedAt=new Date().toISOString()}={}){
  validateLibrary(library);
  const cleanLocation=typeof location==='string'&&stripControlChars(location,MAX_LOCATION_LENGTH)
    ?stripControlChars(location,MAX_LOCATION_LENGTH)
    :null;
  const locationLower=cleanLocation?cleanLocation.toLocaleLowerCase():null;
  const photoMap=new Map(library.photos.map(p=>[p.id,p]));
  const scopedPhotos=locationLower
    ?library.photos.filter(p=>String(p.location||'').toLocaleLowerCase()===locationLower)
    :library.photos;
  const scopedPhotoIds=new Set(scopedPhotos.map(p=>p.id));
  const scopedDetections=library.detections.filter(d=>scopedPhotoIds.has(d.photoId));

  let confirmed=0;
  let proposed=0;
  let rejected=0;
  for(const det of scopedDetections){
    if(det.status==='confirmed')confirmed++;
    else if(det.status==='proposed')proposed++;
    else if(det.status==='rejected')rejected++;
  }

  const progress=levelProgress(library,1,cleanLocation);
  const locations=locationCollections(library,1)
    .filter(entry=>!locationLower||String(entry.location||'').toLocaleLowerCase()===locationLower)
    .map(entry=>({
      location:redactSensitiveText(entry.location||'Unknown',MAX_LOCATION_LENGTH)||'Unknown',
      caught:entry.caught,
      required:entry.required,
      complete:entry.complete,
      caughtGenera:[...entry.caughtIds],
      missingGenera:[...entry.missingIds],
    }));

  const needsReview=pendingProposals(library)
    .filter(d=>scopedPhotoIds.has(d.photoId))
    .map(d=>{
      const photo=photoMap.get(d.photoId);
      const cloudTypeId=d.cloudTypeId==='unknown'||getCloudType(d.cloudTypeId)?d.cloudTypeId:'unknown';
      const rawConf=d.confidence==null?null:Number(d.confidence);
      const confidence=rawConf!=null&&Number.isFinite(rawConf)?round4(clamp01(rawConf)):null;
      return{
        detectionId:stripControlChars(d.id,128),
        photoId:stripControlChars(d.photoId,128),
        originalName:photo?.originalName?redactSensitiveText(photo.originalName,MAX_NAME_LENGTH):null,
        location:redactSensitiveText(photo?.location||'Unknown',MAX_LOCATION_LENGTH)||'Unknown',
        observedAt:photo?.observedAt?stripControlChars(photo.observedAt,40):null,
        cloudTypeId,
        confidence,
        status:'proposed',
        source:redactSensitiveText(d.source||'manual',64)||'manual',
        explanation:redactSensitiveText(d.explanation||'',MAX_TEXT_LENGTH),
        alternatives:cleanAlternatives(d.alternatives,cloudTypeId),
        notes:redactSensitiveText(d.notes||'',MAX_TEXT_LENGTH),
        region:normalizeRegionToRect(d.region),
      };
    });

  const summary={
    format:AI_SUMMARY_FORMAT,
    schemaVersion:AI_SUMMARY_SCHEMA_VERSION,
    exportedAt:stripControlChars(exportedAt,40),
    atlasUpdatedAt:library.updatedAt?stripControlChars(library.updatedAt,40):null,
    privacy:{
      metadataOnly:true,
      containsImageData:false,
      containsCredentials:false,
      photoTransfer:'none',
    },
    level1:{
      level:1,
      location:cleanLocation?redactSensitiveText(cleanLocation,MAX_LOCATION_LENGTH):null,
      caught:progress.caught,
      required:progress.required,
      complete:progress.complete,
      caughtGenera:[...progress.caughtIds],
      missingGenera:[...progress.missingIds],
    },
    counts:{
      sessions:library.sessions.length,
      photos:scopedPhotos.length,
      detections:scopedDetections.length,
      byStatus:{confirmed,proposed,rejected},
    },
    locations,
    needsReview,
    proposalContract:{
      targetMethod:'window.cloudCatcher.importCloudPhotos',
      forcedStatus:'proposed',
      validGenera:[...LEVEL_ONE.map(c=>c.id),'unknown'],
    },
  };
  assertNoSensitiveMarkers(summary);
  return summary;
}

export function buildAiSummaryBlob(library,options={}){
  return new Blob([JSON.stringify(buildAiSummary(library,options),null,2)],{type:'application/json'});
}

function inspectForbiddenKeys(value,path='$'){
  if(Array.isArray(value)){
    value.forEach((item,idx)=>inspectForbiddenKeys(item,`${path}[${idx}]`));
    return;
  }
  if(!isPlainObject(value))return;
  for(const [key,val] of Object.entries(value)){
    if(FORBIDDEN_SUMMARY_KEYS.has(key)){
      throw new Error(`Forbidden sensitive key "${key}" found at ${path}.${key}`);
    }
    inspectForbiddenKeys(val,`${path}.${key}`);
  }
}

export function assertNoSensitiveMarkers(payload){
  let serialized;
  if(typeof payload==='string'){
    serialized=payload;
    try{
      inspectForbiddenKeys(JSON.parse(payload));
    }catch(error){
      if(error instanceof Error&&error.message.startsWith('Forbidden sensitive key'))throw error;
    }
  }else{
    inspectForbiddenKeys(payload);
    serialized=JSON.stringify(payload);
  }
  for(const marker of SENSITIVE_VALUE_PATTERNS){
    if(marker.re.test(serialized)){
      throw new Error(`Sensitive marker (${marker.label}) detected in AI summary export.`);
    }
  }
  return true;
}

function validateOptionalString(value,label,maxLength=MAX_TEXT_LENGTH){
  if(value===undefined||value===null)return undefined;
  if(typeof value!=='string')throw new Error(`${label} must be a string.`);
  return stripControlChars(value,maxLength);
}

function validateOptionalDate(value,label){
  if(value===undefined||value===null||value==='')return undefined;
  if(typeof value!=='string')throw new Error(`${label} must be a date string.`);
  const clean=stripControlChars(value,64);
  if(!clean||Number.isNaN(Date.parse(clean))){
    throw new Error(`${label} must be a valid ISO date string.`);
  }
  return clean;
}

function validateOptionalDimension(value,label){
  if(value===undefined||value===null)return undefined;
  if(typeof value!=='number'||!Number.isFinite(value)||!Number.isInteger(value)||value<=0||value>MAX_DIMENSION){
    throw new Error(`${label} must be a positive integer up to ${MAX_DIMENSION}.`);
  }
  return value;
}

function validateProposalRegion(region,label){
  if(region===undefined||region===null){
    return{region:{type:'rect',x:0,y:0,width:1,height:1},clamped:false};
  }
  if(!isPlainObject(region)){
    throw new Error(`${label} must be an object.`);
  }
  const type=region.type??(
    region.x!==undefined||region.y!==undefined||region.width!==undefined||region.height!==undefined
      ?'rect'
      :undefined
  );
  if(type==='rect'){
    const rawX=region.x;
    const rawY=region.y;
    const rawW=region.width;
    const rawH=region.height;
    if(![rawX,rawY,rawW,rawH].every(v=>typeof v==='number'&&Number.isFinite(v))){
      throw new Error(`${label} rect must include finite numeric x, y, width, and height.`);
    }
    const cx=clamp01(rawX);
    const cy=clamp01(rawY);
    const cw=Math.min(clamp01(rawW),1-cx);
    const ch=Math.min(clamp01(rawH),1-cy);
    const clamped=cx!==rawX||cy!==rawY||cw!==rawW||ch!==rawH;
    const x=round4(cx);
    const y=round4(cy);
    const width=round4(Math.min(cw,1-x));
    const height=round4(Math.min(ch,1-y));
    if(width<=0||height<=0){
      throw new Error(`${label} rect must have positive width and height inside 0..1.`);
    }
    return{region:{type:'rect',x,y,width,height},clamped};
  }
  if(type==='polygon'){
    if(!Array.isArray(region.points)||region.points.length<3||region.points.length>MAX_POLYGON_POINTS){
      throw new Error(`${label} polygon must contain between 3 and ${MAX_POLYGON_POINTS} points.`);
    }
    let clamped=false;
    const points=region.points.map((pt,idx)=>{
      if(!Array.isArray(pt)||pt.length!==2||typeof pt[0]!=='number'||typeof pt[1]!=='number'||!Number.isFinite(pt[0])||!Number.isFinite(pt[1])){
        throw new Error(`${label} polygon point ${idx+1} must be a [x, y] pair of finite numbers.`);
      }
      const cx=clamp01(pt[0]);
      const cy=clamp01(pt[1]);
      if(cx!==pt[0]||cy!==pt[1])clamped=true;
      return[round4(cx),round4(cy)];
    });
    return{region:{type:'polygon',points},clamped};
  }
  throw new Error(`${label} has unsupported region type.`);
}

function validateProposalImageField(value,label){
  if(value===undefined||value===null||value==='')return null;
  if(typeof value!=='string'){
    throw new Error(`${label} must be a local image data URL or null.`);
  }
  const trimmed=value.trim();
  if(!SAFE_IMAGE_DATA_URL_RE.test(trimmed)){
    throw new Error(`${label} must be a local data:image/(jpeg|png|webp|svg+xml) URL (external URLs and /api/ references are rejected).`);
  }
  return trimmed;
}

export function validateProposalImportPayload(input){
  let parsed=input;
  if(typeof input==='string'){
    const text=input.trim();
    if(!text)throw new Error('Proposal JSON is empty.');
    try{
      parsed=JSON.parse(text);
    }catch(_){
      throw new Error('Invalid JSON syntax in proposal payload.');
    }
  }
  if(!isPlainObject(parsed)){
    throw new Error('Proposal payload must be a JSON object.');
  }
  const root=parsed.catches===undefined&&isPlainObject(parsed.batch)?parsed.batch:parsed;
  if(!Array.isArray(root.catches)||root.catches.length===0){
    throw new Error('Proposal payload must include a non-empty catches array.');
  }
  if(root.catches.length>MAX_PROPOSAL_CATCHES){
    throw new Error(`Proposal payload exceeds the limit of ${MAX_PROPOSAL_CATCHES} catches per import.`);
  }

  let session=null;
  if(root.session!==undefined&&root.session!==null){
    if(!isPlainObject(root.session))throw new Error('session must be an object.');
    session={};
    const name=validateOptionalString(root.session.name,'session.name',MAX_NAME_LENGTH);
    const location=validateOptionalString(root.session.location,'session.location',MAX_LOCATION_LENGTH);
    const notes=validateOptionalString(root.session.notes,'session.notes',MAX_TEXT_LENGTH);
    const source=validateOptionalString(root.session.source,'session.source',64);
    const observedAt=validateOptionalDate(root.session.observedAt,'session.observedAt');
    if(name!==undefined)session.name=name;
    if(location!==undefined)session.location=location;
    if(notes!==undefined)session.notes=notes;
    if(source!==undefined)session.source=source;
    if(observedAt!==undefined)session.observedAt=observedAt;
  }

  const defaults={};
  if(root.defaults!==undefined&&root.defaults!==null){
    if(!isPlainObject(root.defaults))throw new Error('defaults must be an object.');
    const location=validateOptionalString(root.defaults.location,'defaults.location',MAX_LOCATION_LENGTH);
    const source=validateOptionalString(root.defaults.source,'defaults.source',64);
    const notes=validateOptionalString(root.defaults.notes,'defaults.notes',MAX_TEXT_LENGTH);
    const observedAt=validateOptionalDate(root.defaults.observedAt,'defaults.observedAt');
    if(location!==undefined)defaults.location=location;
    if(source!==undefined)defaults.source=source;
    if(notes!==undefined)defaults.notes=notes;
    if(observedAt!==undefined)defaults.observedAt=observedAt;
  }

  let forcedProposedCount=0;
  let clampedRegionsCount=0;
  let totalDetections=0;

  const catches=root.catches.map((item,cIdx)=>{
    const cLabel=`catches[${cIdx}]`;
    if(!isPlainObject(item))throw new Error(`${cLabel} must be an object.`);
    if(!Array.isArray(item.detections)||item.detections.length===0){
      throw new Error(`${cLabel}.detections must be a non-empty array.`);
    }
    if(item.detections.length>MAX_PROPOSAL_DETECTIONS_PER_CATCH){
      throw new Error(`${cLabel}.detections exceeds the limit of ${MAX_PROPOSAL_DETECTIONS_PER_CATCH} detections per catch.`);
    }

    const validatedDataUrl=item.imageDataUrl!==undefined
      ?validateProposalImageField(item.imageDataUrl,`${cLabel}.imageDataUrl`)
      :null;
    const validatedImageRef=item.imageRef!==undefined
      ?validateProposalImageField(item.imageRef,`${cLabel}.imageRef`)
      :null;
    const imageRef=validatedDataUrl??validatedImageRef??null;

    const cleanCatch={imageRef,detections:[]};
    const originalName=validateOptionalString(item.originalName,`${cLabel}.originalName`,MAX_NAME_LENGTH);
    const location=validateOptionalString(item.location,`${cLabel}.location`,MAX_LOCATION_LENGTH);
    const notes=validateOptionalString(item.notes,`${cLabel}.notes`,MAX_TEXT_LENGTH);
    const source=validateOptionalString(item.source,`${cLabel}.source`,64);
    const observedAt=validateOptionalDate(item.observedAt,`${cLabel}.observedAt`);
    const width=validateOptionalDimension(item.width,`${cLabel}.width`);
    const height=validateOptionalDimension(item.height,`${cLabel}.height`);
    if(originalName!==undefined)cleanCatch.originalName=originalName;
    if(location!==undefined)cleanCatch.location=location;
    if(notes!==undefined)cleanCatch.notes=notes;
    if(source!==undefined)cleanCatch.source=source;
    if(observedAt!==undefined)cleanCatch.observedAt=observedAt;
    if(width!==undefined)cleanCatch.width=width;
    if(height!==undefined)cleanCatch.height=height;

    cleanCatch.detections=item.detections.map((det,dIdx)=>{
      const dLabel=`${cLabel}.detections[${dIdx}]`;
      if(!isPlainObject(det))throw new Error(`${dLabel} must be an object.`);
      if(typeof det.cloudTypeId!=='string'){
        throw new Error(`${dLabel}.cloudTypeId is required and must be a string.`);
      }
      const cloudTypeId=stripControlChars(det.cloudTypeId,64).toLowerCase();
      if(cloudTypeId!=='unknown'&&!getCloudType(cloudTypeId)){
        throw new Error(`${dLabel}.cloudTypeId "${cloudTypeId}" is not a valid Level 1 genus or "unknown".`);
      }

      if(det.status!==undefined&&det.status!==null){
        if(typeof det.status!=='string'){
          throw new Error(`${dLabel}.status must be a string when provided.`);
        }
        const normalizedStatus=stripControlChars(det.status,32).toLowerCase();
        if(normalizedStatus&&normalizedStatus!=='proposed'){
          forcedProposedCount++;
        }
      }

      let confidence=null;
      if(det.confidence!==undefined&&det.confidence!==null){
        if(typeof det.confidence!=='number'||!Number.isFinite(det.confidence)){
          throw new Error(`${dLabel}.confidence must be a finite number between 0 and 1.`);
        }
        confidence=round4(clamp01(det.confidence));
      }

      const {region,clamped}=validateProposalRegion(det.region,`${dLabel}.region`);
      if(clamped)clampedRegionsCount++;

      let alternatives=[];
      if(det.alternatives!==undefined&&det.alternatives!==null){
        if(!Array.isArray(det.alternatives)){
          throw new Error(`${dLabel}.alternatives must be an array of genus IDs.`);
        }
        for(const alt of det.alternatives){
          if(typeof alt!=='string')throw new Error(`${dLabel}.alternatives entries must be strings.`);
        }
        alternatives=cleanAlternatives(det.alternatives,cloudTypeId);
      }

      const notes=validateOptionalString(det.notes,`${dLabel}.notes`,MAX_TEXT_LENGTH)??'';
      const explanation=validateOptionalString(det.explanation,`${dLabel}.explanation`,MAX_TEXT_LENGTH)??'';
      const source=validateOptionalString(det.source,`${dLabel}.source`,64);

      const cleanDet={
        cloudTypeId,
        confidence,
        region,
        status:'proposed',
        notes,
        explanation,
        alternatives,
      };
      if(source!==undefined)cleanDet.source=source;
      totalDetections++;
      return cleanDet;
    });

    return cleanCatch;
  });

  return{
    batch:{session,defaults,catches},
    stats:{
      catches:catches.length,
      detections:totalDetections,
      forcedProposedCount,
      clampedRegionsCount,
    },
  };
}
