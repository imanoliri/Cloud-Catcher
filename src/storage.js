import {emptyLibrary,validateLibrary} from './domain.js';
const KEY='cloud-catcher-library';
const SYNC_KEY='cloud-catcher-drive-sync';
const DB_NAME='cloud-catcher';
const STORE_NAME='libraries';

export const DRIVE_SCOPE='https://www.googleapis.com/auth/drive.file';
const FOLDER_ID_RE=/^[A-Za-z0-9_-]{4,128}$/;

export class DriveAuthError extends Error{
  constructor(message='Google Drive authorization expired or was revoked. Reconnect to resume syncing.',status=401){
    super(message);this.name='DriveAuthError';this.status=status;
  }
}

export class DriveConflictError extends Error{
  constructor(message='Remote Drive manifest changed since your last sync.',{remoteRevision=null,remoteManifest=null}={}){
    super(message);this.name='DriveConflictError';this.status=412;this.remoteRevision=remoteRevision;this.remoteManifest=remoteManifest;
  }
}

export class DriveNetworkError extends Error{
  constructor(message='Could not reach Google Drive. Your local atlas remains safe offline.'){
    super(message);this.name='DriveNetworkError';
  }
}

export function validateDriveFolderId(folderId){
  if(folderId==null||folderId==='')return null;
  const clean=String(folderId).trim();
  if(!FOLDER_ID_RE.test(clean))throw new Error('Invalid Google Drive folder ID format.');
  return clean;
}

export function legacyMediaReferences(library){
  return [...library.photos.map(photo=>photo.imageRef),...library.detections.map(detection=>detection.snippetRef)]
    .filter(reference=>typeof reference==='string'&&/^\/api\/(images|snippets)\//.test(reference));
}

export function canonicalizeLibraryMedia(library){
  const next=structuredClone(library);
  const photos=new Map(next.photos.map(photo=>[photo.id,photo]));
  next.detections=next.detections.map(detection=>{
    if(!photos.get(detection.photoId)?.imageRef)return detection;
    const {snippetRef,...canonical}=detection;
    return canonical;
  });
  return next;
}

function parseImportArchiveText(text){
  const library=canonicalizeLibraryMedia(validateLibrary(JSON.parse(text)));
  const legacyReferences=legacyMediaReferences(library);
  if(legacyReferences.length)throw new Error(`This is a legacy Cloud Catcher export with ${legacyReferences.length} hosted image references. Repair the archive first so its images are embedded, then import the repaired JSON.`);
  return library;
}

function openDatabase(){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(DB_NAME,1);
    request.onupgradeneeded=()=>request.result.createObjectStore(STORE_NAME);
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}

async function databaseOperation(mode,operation){
  const database=await openDatabase();
  try{return await new Promise((resolve,reject)=>{
    const transaction=database.transaction(STORE_NAME,mode);
    const request=operation(transaction.objectStore(STORE_NAME));
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
    transaction.onerror=()=>reject(transaction.error);
  })}finally{database.close()}
}

export class BrowserStorageProvider{
  mode='browser';
  async loadLibrary(){const stored=await databaseOperation('readonly',store=>store.get(KEY));if(stored)return validateLibrary(stored);const legacy=localStorage.getItem(KEY);if(!legacy)return emptyLibrary();const library=validateLibrary(JSON.parse(legacy));await this.saveLibrary(library);localStorage.removeItem(KEY);return library}
  async saveLibrary(library){const saved={...canonicalizeLibraryMedia(validateLibrary(library)),updatedAt:new Date().toISOString()};await databaseOperation('readwrite',store=>store.put(saved,KEY));return saved}
  async exportArchive(library){return new Blob([JSON.stringify(canonicalizeLibraryMedia(validateLibrary(library)),null,2)],{type:'application/json'})}
  async importArchive(file){return parseImportArchiveText(await file.text())}
  async loadSyncState(){const stored=await databaseOperation('readonly',store=>store.get(SYNC_KEY));return stored&&typeof stored==='object'?stored:null}
  async saveSyncState(state){
    // Never persist OAuth access tokens to browser storage.
    const clean=state&&typeof state==='object'?structuredClone(state):{};
    delete clean.accessToken;
    delete clean.tokenProvider;
    await databaseOperation('readwrite',store=>store.put(clean,SYNC_KEY));
    return clean;
  }
  async clearSyncState(){await databaseOperation('readwrite',store=>store.delete(SYNC_KEY))}
}

export class LifeOsStorageProvider{
  mode='lifeos';
  constructor({baseUrl='/api/clouds'}={}){
    this.baseUrl=String(baseUrl||'/api/clouds').replace(/\/+$/,'');
  }
  async loadLibrary(){
    const r=await fetch(`${this.baseUrl}/library`,{credentials:'same-origin'});
    if(!r.ok)throw new Error(`LifeOS atlas load failed (${r.status})`);
    const data=await r.json();
    return validateLibrary(data.library||data);
  }
  async saveLibrary(library){
    const clean=canonicalizeLibraryMedia(validateLibrary(library));
    const r=await fetch(`${this.baseUrl}/library`,{
      method:'PUT',
      credentials:'same-origin',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify(clean),
    });
    if(!r.ok)throw new Error(`LifeOS atlas save failed (${r.status})`);
    const data=await r.json();
    return validateLibrary(data.library||clean);
  }
  async exportArchive(library){
    try{
      const r=await fetch(`${this.baseUrl}/library?embed_images=1`,{credentials:'same-origin'});
      if(r.ok){
        const data=await r.json();
        const lib=canonicalizeLibraryMedia(validateLibrary(data.library||data));
        return new Blob([JSON.stringify(lib,null,2)],{type:'application/json'});
      }
    }catch(_){/* fallback below */}
    return new Blob([JSON.stringify(canonicalizeLibraryMedia(validateLibrary(library)),null,2)],{type:'application/json'});
  }
  async importArchive(file){return parseImportArchiveText(await file.text())}
}

export function detectLifeOsMode(locationLike=globalThis.location){
  const pathname=String(locationLike?.pathname||'');
  if(pathname==='/cloud-catcher'||pathname.startsWith('/cloud-catcher/'))return true;
  const search=String(locationLike?.search||'');
  try{
    return new URLSearchParams(search).get('storage')==='lifeos';
  }catch(_){
    return false;
  }
}

export function createDefaultStorageProvider(locationLike=globalThis.location){
  return detectLifeOsMode(locationLike)?new LifeOsStorageProvider():new BrowserStorageProvider();
}

function escapeQueryLiteral(value){
  return String(value).replace(/\\/g,'\\\\').replace(/'/g,"\\'");
}

function parseDataUrl(dataUrl){
  if(typeof dataUrl!=='string'||!dataUrl.startsWith('data:'))return null;
  const comma=dataUrl.indexOf(',');
  if(comma===-1)return null;
  const meta=dataUrl.slice(5,comma);
  const body=dataUrl.slice(comma+1);
  const isBase64=meta.endsWith(';base64');
  const mimeType=(isBase64?meta.slice(0,-7):meta)||'application/octet-stream';
  let bytes;
  if(isBase64){
    const bin=atob(body);
    bytes=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);
  }else{
    bytes=new TextEncoder().encode(decodeURIComponent(body));
  }
  return{mimeType,bytes,byteSize:bytes.byteLength};
}

function bytesToDataUrl(bytes,mimeType='application/octet-stream'){
  const arr=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
  let bin='';
  const chunk=0x8000;
  for(let i=0;i<arr.byteLength;i+=chunk){
    bin+=String.fromCharCode(...arr.subarray(i,i+chunk));
  }
  return`data:${mimeType};base64,${btoa(bin)}`;
}

function extForMime(mimeType){
  if(mimeType==='image/jpeg')return'.jpg';
  if(mimeType==='image/png')return'.png';
  if(mimeType==='image/webp')return'.webp';
  if(mimeType==='image/svg+xml')return'.svg';
  return'.bin';
}

function safeIdForFilename(id){
  return String(id||'photo').replace(/[^A-Za-z0-9_-]/g,'').slice(0,64)||'photo';
}

export class GoogleDriveStorageProvider{
  mode='google-drive';
  constructor({
    accessToken=null,
    tokenProvider=null,
    folderId=null,
    fetchImpl=globalThis.fetch,
    apiBase='https://www.googleapis.com',
    manifestFilename='cloud-catcher-manifest.json',
    snapshotFilename='cloud-catcher-library.json',
  }={}){
    this.accessToken=accessToken;
    this.tokenProvider=tokenProvider;
    this.folderId=validateDriveFolderId(folderId);
    this.fetchImpl=fetchImpl===globalThis.fetch?((...args)=>globalThis.fetch(...args)):fetchImpl;
    this.apiBase=String(apiBase||'https://www.googleapis.com').replace(/\/+$/,'');
    this.manifestFilename=manifestFilename;
    this.filename=snapshotFilename;
  }

  async resolveToken(){
    if(this.accessToken)return this.accessToken;
    if(typeof this.tokenProvider==='function'){
      const token=await this.tokenProvider();
      if(token){this.accessToken=token;return token}
    }
    throw new DriveAuthError('Not signed in to Google Drive. Connect to continue.');
  }

  async request(url,init={}){
    const token=await this.resolveToken();
    const headers={...(init.headers||{}),Authorization:`Bearer ${token}`};
    let res;
    try{
      res=await this.fetchImpl(url,{...init,headers});
    }catch(_){
      throw new DriveNetworkError();
    }
    if(res.status===401||res.status===403){
      throw new DriveAuthError('Google Drive access was revoked or expired. Reconnect to continue.',res.status);
    }
    return res;
  }

  async ensureFolder({name='Cloud Catcher Atlas'}={}){
    if(this.folderId){
      const existing=await this.getFolderInfo(this.folderId);
      if(existing)return existing;
    }
    const q=[
      `name='${escapeQueryLiteral(name)}'`,
      `mimeType='application/vnd.google-apps.folder'`,
      `trashed=false`,
    ].join(' and ');
    const r=await this.request(`${this.apiBase}/drive/v3/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=files(id,name)`);
    if(!r.ok)throw new Error(`Drive folder lookup failed: ${r.status}`);
    const found=(await r.json()).files?.[0]||null;
    if(found){this.folderId=validateDriveFolderId(found.id);return found}

    const createRes=await this.request(`${this.apiBase}/drive/v3/files?fields=id,name`,{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name,mimeType:'application/vnd.google-apps.folder'}),
    });
    if(!createRes.ok)throw new Error(`Drive folder creation failed: ${createRes.status}`);
    const created=await createRes.json();
    this.folderId=validateDriveFolderId(created.id);
    return created;
  }

  async getFolderInfo(folderId=this.folderId){
    const safeId=validateDriveFolderId(folderId);
    if(!safeId)return null;
    const r=await this.request(`${this.apiBase}/drive/v3/files/${encodeURIComponent(safeId)}?fields=id,name,mimeType,trashed`);
    if(r.status===404)return null;
    if(!r.ok)throw new Error(`Drive folder check failed: ${r.status}`);
    const info=await r.json();
    if(info.trashed||info.mimeType!=='application/vnd.google-apps.folder')return null;
    return{id:info.id,name:info.name};
  }

  async findFileByName(filename){
    const q=[
      `name='${escapeQueryLiteral(filename)}'`,
      `trashed=false`,
      this.folderId?`'${escapeQueryLiteral(this.folderId)}' in parents`:null,
    ].filter(Boolean).join(' and ');
    const r=await this.request(`${this.apiBase}/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime,size,appProperties)`);
    if(!r.ok)throw new Error(`Drive lookup failed: ${r.status}`);
    return(await r.json()).files?.[0]??null;
  }

  async findLibraryFile(){
    return this.findFileByName(this.filename);
  }

  async listOriginalFiles(){
    const q=[
      `appProperties has { key='cloudCatcherKind' and value='original' }`,
      `trashed=false`,
      this.folderId?`'${escapeQueryLiteral(this.folderId)}' in parents`:null,
    ].filter(Boolean).join(' and ');
    const r=await this.request(`${this.apiBase}/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=1000&fields=files(id,name,mimeType,size,appProperties)`);
    if(!r.ok)throw new Error(`Drive original listing failed: ${r.status}`);
    const files=(await r.json()).files||[];
    const map=new Map();
    for(const f of files){
      const photoId=f.appProperties?.cloudCatcherPhotoId;
      if(!photoId)continue;
      map.set(photoId,{
        fileId:f.id,
        mediaHash:f.appProperties?.cloudCatcherMediaHash||null,
        mimeType:f.mimeType||'application/octet-stream',
        size:Number(f.size||0),
      });
    }
    return map;
  }

  async uploadOriginalPhoto(photo,{mediaHash,existingFiles=null}={}){
    if(!photo?.id||!photo?.imageRef)return null;
    const known=existingFiles||await this.listOriginalFiles();
    const existing=known.get(photo.id);
    if(existing&&(!mediaHash||!existing.mediaHash||existing.mediaHash===mediaHash)){
      return{fileId:existing.fileId,mediaHash:existing.mediaHash||mediaHash||null,byteSize:existing.size||0,mimeType:existing.mimeType,skipped:true};
    }

    const parsed=parseDataUrl(photo.imageRef);
    const mimeType=parsed?.mimeType||'application/octet-stream';
    const rawBytes=parsed?.bytes||new TextEncoder().encode(String(photo.imageRef));
    const filename=`cloud-catcher-photo-${safeIdForFilename(photo.id)}${extForMime(mimeType)}`;
    const metadata={
      name:filename,
      mimeType,
      ...(this.folderId?{parents:[this.folderId]}:{}),
      appProperties:{
        cloudCatcherKind:'original',
        cloudCatcherPhotoId:photo.id,
        ...(mediaHash?{cloudCatcherMediaHash:String(mediaHash).slice(0,100)}:{}),
      },
    };

    const boundary='cloud-catcher-orig-boundary';
    const head=new TextEncoder().encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`);
    const tail=new TextEncoder().encode(`\r\n--${boundary}--`);
    const combined=new Uint8Array(head.byteLength+rawBytes.byteLength+tail.byteLength);
    combined.set(head,0);
    combined.set(rawBytes,head.byteLength);
    combined.set(tail,head.byteLength+rawBytes.byteLength);

    const url=`${this.apiBase}/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,appProperties`;
    const r=await this.request(url,{
      method:'POST',
      headers:{'Content-Type':`multipart/related; boundary=${boundary}`},
      body:combined,
    });
    if(!r.ok)throw new Error(`Drive original upload failed: ${r.status}`);
    const saved=await r.json();
    const record={fileId:saved.id,mediaHash:mediaHash||null,byteSize:rawBytes.byteLength,mimeType,skipped:false};
    known.set(photo.id,{fileId:saved.id,mediaHash:record.mediaHash,mimeType,size:rawBytes.byteLength});
    return record;
  }

  async downloadOriginalPhoto(fileId,{fallbackMimeType=null}={}){
    const r=await this.request(`${this.apiBase}/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
    if(!r.ok)throw new Error(`Drive original download failed: ${r.status}`);
    const headerMime=(r.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    const fallback=String(fallbackMimeType||'').split(';')[0].trim().toLowerCase();
    const mimeType=headerMime.startsWith('image/')
      ?headerMime
      :(fallback.startsWith('image/')?fallback:(headerMime||'application/octet-stream'));
    const buf=new Uint8Array(await r.arrayBuffer());
    return bytesToDataUrl(buf,mimeType);
  }

  async loadManifest(){
    const f=await this.findFileByName(this.manifestFilename);
    if(!f)return null;
    const r=await this.request(`${this.apiBase}/drive/v3/files/${encodeURIComponent(f.id)}?alt=media`);
    if(!r.ok)throw new Error(`Drive manifest download failed: ${r.status}`);
    const data=await r.json();
    return{fileId:f.id,modifiedTime:f.modifiedTime||null,manifest:data};
  }

  async saveManifest(manifest,{expectedRevision=null,expectedFileId=null}={}){
    const current=await this.loadManifest();
    const currentRev=current?.manifest?.revision??0;
    if(expectedRevision!=null&&current&&currentRev!==expectedRevision){
      throw new DriveConflictError('Another device updated this Drive atlas first.',{remoteRevision:currentRev,remoteManifest:current.manifest});
    }
    const nextRevision=Math.max(Number(manifest.revision||0),currentRev+1);
    const bodyManifest={...manifest,revision:nextRevision,updatedAt:new Date().toISOString()};
    const serialized=JSON.stringify(bodyManifest);
    const targetFileId=current?.fileId||expectedFileId||null;
    const metadata={
      name:this.manifestFilename,
      mimeType:'application/json',
      ...(this.folderId&&!targetFileId?{parents:[this.folderId]}:{}),
      appProperties:{
        cloudCatcherKind:'manifest',
        cloudCatcherRevision:String(nextRevision),
      },
    };
    const boundary='cloud-catcher-manifest-boundary';
    const multipart=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${serialized}\r\n--${boundary}--`;
    const url=targetFileId
      ?`${this.apiBase}/upload/drive/v3/files/${encodeURIComponent(targetFileId)}?uploadType=multipart&fields=id,name,modifiedTime,size,appProperties`
      :`${this.apiBase}/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,size,appProperties`;
    const r=await this.request(url,{
      method:targetFileId?'PATCH':'POST',
      headers:{'Content-Type':`multipart/related; boundary=${boundary}`},
      body:multipart,
    });
    if(r.status===412)throw new DriveConflictError('Manifest revision conflict.');
    if(!r.ok)throw new Error(`Drive manifest save failed: ${r.status}`);
    const saved=await r.json();
    return{
      fileId:saved.id,
      modifiedTime:saved.modifiedTime||null,
      revision:nextRevision,
      manifestBytes:new TextEncoder().encode(serialized).byteLength,
      manifest:bodyManifest,
    };
  }

  async saveSnapshot(library){
    const clean=canonicalizeLibraryMedia(validateLibrary(library));
    const existing=await this.findLibraryFile();
    const metadata={name:this.filename,mimeType:'application/json',...(this.folderId&&!existing?{parents:[this.folderId]}:{})};
    const boundary='cloud-catcher-boundary';
    const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(clean)}\r\n--${boundary}--`;
    const url=existing?`${this.apiBase}/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=multipart`:`${this.apiBase}/upload/drive/v3/files?uploadType=multipart`;
    const r=await this.request(url,{method:existing?'PATCH':'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
    if(!r.ok)throw new Error(`Drive save failed: ${r.status}`);
    return r.json();
  }

  async loadLibrary({localPhotosById=null}={}){
    const manifestEntry=await this.loadManifest();
    if(manifestEntry?.manifest){
      const m=manifestEntry.manifest;
      const lib=validateLibrary({
        format:m.format||'cloud-catcher',
        sessions:m.sessions||[],
        photos:(m.photos||[]).map(p=>({...p})),
        detections:m.detections||[],
        albums:m.albums||[],
        createdAt:m.createdAt||new Date().toISOString(),
        updatedAt:m.updatedAt||new Date().toISOString(),
      });
      for(const photo of lib.photos){
        if(photo.imageRef)continue;
        const local=localPhotosById?.get?.(photo.id);
        if(local?.imageRef){
          photo.imageRef=local.imageRef;
          continue;
        }
        if(photo.mediaFileId){
          photo.imageRef=await this.downloadOriginalPhoto(photo.mediaFileId,{fallbackMimeType:photo.mediaMimeType});
        }
      }
      return lib;
    }
    const f=await this.findLibraryFile();
    if(!f)return emptyLibrary();
    const r=await this.request(`${this.apiBase}/drive/v3/files/${encodeURIComponent(f.id)}?alt=media`);
    if(!r.ok)throw new Error(`Drive download failed: ${r.status}`);
    return validateLibrary(await r.json());
  }

  async saveLibrary(library,{expectedRevision=null}={}){
    const clean=canonicalizeLibraryMedia(validateLibrary(library));
    const existingFiles=await this.listOriginalFiles();
    const manifestPhotos=[];
    for(const photo of clean.photos){
      const {imageRef,...meta}=photo;
      if(imageRef){
        const uploaded=await this.uploadOriginalPhoto(photo,{existingFiles});
        manifestPhotos.push({...meta,mediaFileId:uploaded.fileId,mediaHash:uploaded.mediaHash,mediaByteSize:uploaded.byteSize,mediaMimeType:uploaded.mimeType});
      }else{
        manifestPhotos.push({...meta});
      }
    }
    const saved=await this.saveManifest({
      format:clean.format,
      schemaVersion:'2',
      sessions:clean.sessions,
      photos:manifestPhotos,
      detections:clean.detections,
      albums:clean.albums,
      createdAt:clean.createdAt,
      updatedAt:new Date().toISOString(),
    },{expectedRevision});
    return saved;
  }

  async exportArchive(library){return new Blob([JSON.stringify(canonicalizeLibraryMedia(validateLibrary(library)),null,2)],{type:'application/json'})}
  async importArchive(file){return parseImportArchiveText(await file.text())}

  async ensureChildFolder(parentFolderId,name){
    const safeParent=validateDriveFolderId(parentFolderId);
    const cleanName=String(name||'').trim().slice(0,80);
    if(!cleanName)throw new Error('Album name is required.');
    const q=[
      `name='${escapeQueryLiteral(cleanName)}'`,
      `mimeType='application/vnd.google-apps.folder'`,
      `trashed=false`,
      safeParent?`'${escapeQueryLiteral(safeParent)}' in parents`:null,
    ].filter(Boolean).join(' and ');
    const r=await this.request(`${this.apiBase}/drive/v3/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=files(id,name)`);
    if(!r.ok)throw new Error(`Drive album folder lookup failed: ${r.status}`);
    const found=(await r.json()).files?.[0]||null;
    if(found)return{id:found.id,name:found.name||cleanName};

    const createRes=await this.request(`${this.apiBase}/drive/v3/files?fields=id,name`,{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        name:cleanName,
        mimeType:'application/vnd.google-apps.folder',
        ...(safeParent?{parents:[safeParent]}:{}),
        appProperties:{cloudCatcherKind:'album-folder'},
      }),
    });
    if(!createRes.ok)throw new Error(`Drive album folder creation failed: ${createRes.status}`);
    const created=await createRes.json();
    return{id:created.id,name:created.name||cleanName};
  }

  async exportDriveAlbum({albumName,library,detectionIds=[]}={}){
    const cleanName=String(albumName||'').trim().slice(0,80);
    if(!cleanName)throw new Error('Enter an album name before exporting.');
    const cleanLib=canonicalizeLibraryMedia(validateLibrary(library));
    const wanted=new Set((Array.isArray(detectionIds)?detectionIds:[]).map(id=>String(id||'').trim()).filter(Boolean));
    if(!wanted.size)throw new Error('Select at least one confirmed catch for the Drive album.');

    const selectedDetections=cleanLib.detections.filter(d=>wanted.has(d.id)&&d.status==='confirmed');
    if(!selectedDetections.length)throw new Error('Only confirmed catches can be exported to a Drive album.');

    const photoById=new Map(cleanLib.photos.map(p=>[p.id,p]));
    const selectedPhotos=[];
    const seenPhotoIds=new Set();
    for(const det of selectedDetections){
      if(seenPhotoIds.has(det.photoId))continue;
      const photo=photoById.get(det.photoId);
      if(!photo)continue;
      seenPhotoIds.add(photo.id);
      selectedPhotos.push(photo);
    }

    const rootFolder=await this.ensureFolder();
    const albumFolder=await this.ensureChildFolder(rootFolder.id,cleanName);

    // Check already-exported album originals inside this album subfolder only.
    const existingQ=[
      `appProperties has { key='cloudCatcherKind' and value='album-original' }`,
      `trashed=false`,
      `'${escapeQueryLiteral(albumFolder.id)}' in parents`,
    ].join(' and ');
    const listRes=await this.request(`${this.apiBase}/drive/v3/files?q=${encodeURIComponent(existingQ)}&pageSize=1000&fields=files(id,name,mimeType,size,appProperties)`);
    if(!listRes.ok)throw new Error(`Drive album listing failed: ${listRes.status}`);
    const existingByPhotoId=new Map();
    for(const f of (await listRes.json()).files||[]){
      const pid=f.appProperties?.cloudCatcherPhotoId;
      if(pid)existingByPhotoId.set(pid,f.id);
    }

    let uploadedCount=0;
    let skippedCount=0;
    const albumPhotos=[];
    for(const photo of selectedPhotos){
      let albumMediaFileId=existingByPhotoId.get(photo.id)||null;
      if(albumMediaFileId){
        skippedCount++;
      }else if(photo.imageRef){
        const parsed=parseDataUrl(photo.imageRef);
        const mimeType=parsed?.mimeType||'application/octet-stream';
        const rawBytes=parsed?.bytes||new TextEncoder().encode(String(photo.imageRef));
        const filename=`cloud-catcher-photo-${safeIdForFilename(photo.id)}${extForMime(mimeType)}`;
        const meta={
          name:filename,
          mimeType,
          parents:[albumFolder.id],
          appProperties:{
            cloudCatcherKind:'album-original',
            cloudCatcherPhotoId:photo.id,
            cloudCatcherAlbumName:cleanName,
          },
        };
        const boundary='cloud-catcher-album-orig-boundary';
        const head=new TextEncoder().encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`);
        const tail=new TextEncoder().encode(`\r\n--${boundary}--`);
        const combined=new Uint8Array(head.byteLength+rawBytes.byteLength+tail.byteLength);
        combined.set(head,0);
        combined.set(rawBytes,head.byteLength);
        combined.set(tail,head.byteLength+rawBytes.byteLength);
        const upRes=await this.request(`${this.apiBase}/upload/drive/v3/files?uploadType=multipart&fields=id,name`,{
          method:'POST',
          headers:{'Content-Type':`multipart/related; boundary=${boundary}`},
          body:combined,
        });
        if(!upRes.ok)throw new Error(`Drive album original upload failed: ${upRes.status}`);
        albumMediaFileId=(await upRes.json()).id;
        existingByPhotoId.set(photo.id,albumMediaFileId);
        uploadedCount++;
      }
      albumPhotos.push({
        id:photo.id,
        location:photo.location,
        observedAt:photo.observedAt,
        originalName:photo.originalName,
        width:photo.width,
        height:photo.height,
        albumMediaFileId,
      });
    }

    const albumManifest={
      format:'cloud-catcher-drive-album',
      schemaVersion:'1',
      albumName:cleanName,
      createdAt:new Date().toISOString(),
      canonicalFolderId:rootFolder.id,
      note:'Exported album snapshot derived from the canonical Cloud Catcher Atlas. Editing or deleting this folder does not modify your canonical atlas.',
      photos:albumPhotos,
      detections:selectedDetections.map(d=>({
        id:d.id,
        photoId:d.photoId,
        cloudTypeId:d.cloudTypeId,
        confidence:d.confidence,
        region:d.region,
        status:d.status,
        notes:d.notes||'',
        source:d.source||'',
      })),
    };

    const mQ=[
      `name='cloud-catcher-album.json'`,
      `trashed=false`,
      `'${escapeQueryLiteral(albumFolder.id)}' in parents`,
    ].join(' and ');
    const mFindRes=await this.request(`${this.apiBase}/drive/v3/files?q=${encodeURIComponent(mQ)}&fields=files(id,name)`);
    if(!mFindRes.ok)throw new Error(`Drive album manifest lookup failed: ${mFindRes.status}`);
    const existingManifestId=(await mFindRes.json()).files?.[0]?.id||null;

    const mMeta={
      name:'cloud-catcher-album.json',
      mimeType:'application/json',
      ...(!existingManifestId?{parents:[albumFolder.id]}:{}),
      appProperties:{cloudCatcherKind:'album-manifest',cloudCatcherAlbumName:cleanName},
    };
    const mBoundary='cloud-catcher-album-manifest-boundary';
    const mBody=`--${mBoundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(mMeta)}\r\n--${mBoundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(albumManifest,null,2)}\r\n--${mBoundary}--`;
    const mUrl=existingManifestId
      ?`${this.apiBase}/upload/drive/v3/files/${encodeURIComponent(existingManifestId)}?uploadType=multipart&fields=id,name`
      :`${this.apiBase}/upload/drive/v3/files?uploadType=multipart&fields=id,name`;
    const mSaveRes=await this.request(mUrl,{
      method:existingManifestId?'PATCH':'POST',
      headers:{'Content-Type':`multipart/related; boundary=${mBoundary}`},
      body:mBody,
    });
    if(!mSaveRes.ok)throw new Error(`Drive album manifest save failed: ${mSaveRes.status}`);
    const savedManifest=await mSaveRes.json();

    return{
      albumFolderId:albumFolder.id,
      albumName:cleanName,
      manifestFileId:savedManifest.id,
      photoCount:albumPhotos.length,
      detectionCount:selectedDetections.length,
      uploadedCount,
      skippedCount,
    };
  }
}

export function downloadBlob(blob,filename){const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),500)}
