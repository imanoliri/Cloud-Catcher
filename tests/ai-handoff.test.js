import test from 'node:test';
import assert from 'node:assert/strict';
import {addDetection,addPhoto,addSession,emptyLibrary,levelProgress,makeDetection,makePhoto,makeSession} from '../src/domain.js';
import {LEVEL_ONE} from '../src/taxonomy.js';
import {buildManifestFromLibrary,mergeLibraries} from '../src/drive-sync.js';
import {
  AI_SUMMARY_FORMAT,
  MAX_PROPOSAL_CATCHES,
  MAX_PROPOSAL_DETECTIONS_PER_CATCH,
  assertNoSensitiveMarkers,
  buildAiSummary,
  validateProposalImportPayload,
} from '../src/ai-handoff.js';

function buildAdversarialLibrary(){
  let lib=emptyLibrary();
  const session=makeSession({name:'Harbor sky',location:'San Sebastián',notes:'token=sk-1234567890abcdef'});
  lib=addSession(lib,session);

  const photoA=makePhoto({
    sessionId:session.id,
    location:'San Sebastián',
    observedAt:'2026-12-20T09:15:00.000Z',
    originalName:'harbor-1.jpg',
    imageRef:'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
    source:'upload',
  });
  photoA.mediaFileId='gdrive-0001';
  photoA.mediaHash='sha256-deadbeef';
  photoA.driveUrl='https://drive.google.com/file/d/fake-id/view';
  photoA.webViewLink='https://drive.google.com/open?id=fake-id';
  photoA.accessToken='ya29.fake-access-token-12345';
  lib=addPhoto(lib,photoA);

  const photoB=makePhoto({
    sessionId:session.id,
    location:'Braunschweig',
    observedAt:'2026-12-21T16:40:00.000Z',
    originalName:'park-2.jpg',
    imageRef:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
    source:'upload',
  });
  lib=addPhoto(lib,photoB);

  const detConfirmed=makeDetection({
    photoId:photoA.id,
    cloudTypeId:'cumulus',
    confidence:0.93,
    region:{type:'rect',x:0.1,y:0.2,width:0.5,height:0.3},
    status:'confirmed',
    source:'manual-upload',
  });
  lib=addDetection(lib,detConfirmed);

  const detProposedRect=makeDetection({
    photoId:photoA.id,
    cloudTypeId:'altocumulus',
    confidence:0.78,
    region:{type:'rect',x:0.2,y:0.1,width:0.9,height:0.5},
    status:'proposed',
    source:'vision-pilot',
    explanation:'Rounded mid-level patches\nSee https://drive.google.com/secret and Bearer abcdefghij12345',
    notes:'Line1\u0000\u0007\twith ya29.secretToken999, gdrive-9999, data:image/jpeg;base64,AAAA and /api/images/123',
    alternatives:['stratocumulus','altocumulus','invalid-genus'],
  });
  detProposedRect.snippetRef='/api/snippets/00000000-0000-4000-8000-000000000099';
  detProposedRect.accessToken='ya29.nested-secret-999';
  detProposedRect.url='https://example.com/photo.jpg';
  lib=addDetection(lib,detProposedRect);

  const detProposedPoly=makeDetection({
    photoId:photoB.id,
    cloudTypeId:'cirrus',
    confidence:0.65,
    region:{type:'polygon',points:[[0.15,0.25],[0.65,0.2],[0.55,0.7],[0.1,0.6]]},
    status:'proposed',
    source:'ai',
    explanation:'High wispy streaks',
    alternatives:['cirrostratus'],
  });
  lib=addDetection(lib,detProposedPoly);

  const detRejected=makeDetection({
    photoId:photoB.id,
    cloudTypeId:'stratus',
    confidence:0.2,
    region:{type:'rect',x:0,y:0,width:1,height:1},
    status:'rejected',
    source:'ai',
  });
  lib=addDetection(lib,detRejected);

  return{lib,photoA,photoB,detProposedRect,detProposedPoly};
}

test('buildAiSummary returns metadata-only progress, missing genera, counts, and normalized rects with zero sensitive leaks',()=>{
  const {lib}=buildAdversarialLibrary();
  const snapshotBefore=JSON.stringify(lib);

  const summary=buildAiSummary(lib,{exportedAt:'2026-12-26T00:00:00.000Z'});
  assert.equal(summary.format,AI_SUMMARY_FORMAT);
  assert.equal(summary.privacy.metadataOnly,true);
  assert.equal(summary.privacy.containsImageData,false);
  assert.equal(summary.privacy.containsCredentials,false);
  assert.equal(summary.level1.caught,1);
  assert.equal(summary.level1.required,LEVEL_ONE.length);
  assert.deepEqual(summary.level1.caughtGenera,['cumulus']);
  assert.equal(summary.level1.missingGenera.length,LEVEL_ONE.length-1);
  assert.equal(summary.counts.sessions,1);
  assert.equal(summary.counts.photos,2);
  assert.equal(summary.counts.detections,4);
  assert.deepEqual(summary.counts.byStatus,{confirmed:1,proposed:2,rejected:1});
  assert.equal(summary.locations.length,2);
  assert.equal(summary.needsReview.length,2);

  // Normalized 0..1 rect (clamped width) and polygon->rect conversion
  const rectItem=summary.needsReview.find(item=>item.cloudTypeId==='altocumulus');
  assert.deepEqual(rectItem.region,{type:'rect',x:0.2,y:0.1,width:0.8,height:0.5});
  assert.deepEqual(rectItem.alternatives,['stratocumulus']);
  assert.equal(/[\u0000-\u001F\u007F]/.test(rectItem.explanation),false);
  assert.equal(/[\u0000-\u001F\u007F]/.test(rectItem.notes),false);
  assert.match(rectItem.explanation,/\[redacted\]/);
  assert.match(rectItem.notes,/\[redacted\]/);

  const polyItem=summary.needsReview.find(item=>item.cloudTypeId==='cirrus');
  assert.deepEqual(polyItem.region,{type:'rect',x:0.1,y:0.2,width:0.55,height:0.5});

  // Zero sensitive markers & zero mutation of source library
  assert.equal(assertNoSensitiveMarkers(summary),true);
  assert.equal(JSON.stringify(lib),snapshotBefore);

  // Location filtering
  const filtered=buildAiSummary(lib,{location:'braunschweig'});
  assert.equal(filtered.level1.caught,0);
  assert.equal(filtered.counts.photos,1);
  assert.deepEqual(filtered.counts.byStatus,{confirmed:0,proposed:1,rejected:1});
  assert.equal(filtered.needsReview.length,1);
  assert.equal(filtered.needsReview[0].location,'Braunschweig');
  assert.equal(assertNoSensitiveMarkers(filtered),true);
});

test('assertNoSensitiveMarkers catches forbidden keys and sensitive tokens/URLs',()=>{
  assert.throws(()=>assertNoSensitiveMarkers({imageRef:'x'}),/Forbidden sensitive key/);
  assert.throws(()=>assertNoSensitiveMarkers({accessToken:'x'}),/Forbidden sensitive key/);
  assert.throws(()=>assertNoSensitiveMarkers({note:'ya29.abc12345678'}),/ya29 token/);
  assert.throws(()=>assertNoSensitiveMarkers({note:'https://drive.google.com/file/d/1'}),/http\(s\) URL/);
  assert.throws(()=>assertNoSensitiveMarkers({note:'data:image/jpeg;base64,abc'}),/data:image\//);
  assert.throws(()=>assertNoSensitiveMarkers({note:'/api/images/abc'}),/\/api\/images\//);
});

test('validateProposalImportPayload forces status proposed, clamps coordinates, strips control chars, and preserves domain gate',()=>{
  const raw={
    batch:{
      session:{name:'Evening\n\u0007walk',location:'San Sebastián\t',observedAt:'2026-12-25T18:00:00Z'},
      defaults:{location:'San Sebastián',source:'chatgpt-handoff',status:'confirmed'},
      catches:[{
        originalName:'evening.jpg\u0000',
        extraForbiddenKey:'should-be-dropped',
        accessToken:'ya29.should-not-pass',
        detections:[
          {
            cloudTypeId:'CUMULUS',
            status:'confirmed',
            confidence:1.4,
            region:{type:'rect',x:-0.2,y:0.25,width:1.5,height:0.6},
            notes:'Flat base\r\n\u0001bright top',
            explanation:'Classic cumulus\tshape',
            alternatives:['stratocumulus','cumulus','not-real'],
          },
          {
            cloudTypeId:'unknown',
            status:'rejected',
            confidence:-0.5,
            region:{type:'polygon',points:[[-0.1,0.2],[0.8,1.3],[0.3,0.4]]},
            notes:'Unclear haze',
          },
        ],
      }],
    },
  };

  const validated=validateProposalImportPayload(JSON.stringify(raw));
  assert.equal(validated.stats.catches,1);
  assert.equal(validated.stats.detections,2);
  assert.equal(validated.stats.forcedProposedCount,2);
  assert.equal(validated.stats.clampedRegionsCount,2);

  assert.equal(validated.batch.session.name,'Evening walk');
  assert.equal('status' in validated.batch.defaults,false);
  const item=validated.batch.catches[0];
  assert.equal(item.imageRef,null);
  assert.equal(item.originalName,'evening.jpg');
  assert.equal('extraForbiddenKey' in item,false);
  assert.equal('accessToken' in item,false);

  const [d1,d2]=item.detections;
  assert.equal(d1.cloudTypeId,'cumulus');
  assert.equal(d1.status,'proposed');
  assert.equal(d1.confidence,1);
  assert.deepEqual(d1.region,{type:'rect',x:0,y:0.25,width:1,height:0.6});
  assert.equal(d1.notes,'Flat base bright top');
  assert.equal(d1.explanation,'Classic cumulus shape');
  assert.deepEqual(d1.alternatives,['stratocumulus']);

  assert.equal(d2.cloudTypeId,'unknown');
  assert.equal(d2.status,'proposed');
  assert.equal(d2.confidence,0);
  assert.deepEqual(d2.region,{type:'polygon',points:[[0,0.2],[0.8,1],[0.3,0.4]]});

  // Verify applying validated payload keeps confirmed progress at 0
  let lib=emptyLibrary();
  const photo=makePhoto({...validated.batch.defaults,originalName:item.originalName,imageRef:item.imageRef});
  lib=addPhoto(lib,photo);
  for(const det of item.detections){
    lib=addDetection(lib,makeDetection({...det,photoId:photo.id}));
  }
  assert.equal(levelProgress(lib).caught,0);
  assert.equal(lib.detections.every(d=>d.status==='proposed'),true);
});

test('validateProposalImportPayload rejects invalid payloads and disallowed image URLs',()=>{
  const validDet={cloudTypeId:'cirrus',region:{type:'rect',x:0.1,y:0.1,width:0.4,height:0.4}};
  assert.throws(()=>validateProposalImportPayload(''),/empty/);
  assert.throws(()=>validateProposalImportPayload('{bad'),/Invalid JSON/);
  assert.throws(()=>validateProposalImportPayload([]),/JSON object/);
  assert.throws(()=>validateProposalImportPayload({catches:[]}),/non-empty catches/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:[]}]}),/non-empty array/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:[{...validDet,cloudTypeId:'tornado'}]}]}),/not a valid Level 1 genus/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:[{...validDet,region:{type:'rect',x:1,y:0.1,width:0.4,height:0.4}}]}]}),/positive width and height/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:[{...validDet,region:{type:'rect',x:Number.NaN,y:0,width:0.2,height:0.2}}]}]}),/finite numeric/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:[{...validDet,region:{type:'polygon',points:[[0,0],[1,1]]}}]}]}),/between 3 and/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:[{...validDet,region:{type:'circle',r:0.5}}]}]}),/unsupported region type/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:[{...validDet,confidence:'high'}]}]}),/finite number/);
  assert.throws(()=>validateProposalImportPayload({catches:[{observedAt:'not-a-date',detections:[validDet]}]}),/valid ISO date/);
  assert.throws(()=>validateProposalImportPayload({catches:[{imageRef:'https://drive.google.com/file/d/1',detections:[validDet]}]}),/external URLs/);
  assert.throws(()=>validateProposalImportPayload({catches:[{imageDataUrl:null,imageRef:'https://drive.google.com/file/d/1',detections:[validDet]}]}),/external URLs/);
  assert.throws(()=>validateProposalImportPayload({catches:[{imageDataUrl:'/api/images/123',detections:[validDet]}]}),/external URLs/);
  assert.throws(()=>validateProposalImportPayload({catches:[{imageDataUrl:'javascript:alert(1)',detections:[validDet]}]}),/external URLs/);
  assert.throws(()=>validateProposalImportPayload({catches:Array.from({length:MAX_PROPOSAL_CATCHES+1},()=>({detections:[validDet]}))}),/exceeds the limit/);
  assert.throws(()=>validateProposalImportPayload({catches:[{detections:Array.from({length:MAX_PROPOSAL_DETECTIONS_PER_CATCH+1},()=>validDet)}]}),/exceeds the limit/);
});

test('metadata-only imported proposals stay compatible with Drive manifest and 3-way merge',()=>{
  const {lib}=buildAdversarialLibrary();
  const validated=validateProposalImportPayload({
    defaults:{location:'San Sebastián',source:'ai-handoff'},
    catches:[{
      originalName:'metadata-only.jpg',
      detections:[{cloudTypeId:'stratus',status:'confirmed',confidence:0.7,region:{type:'rect',x:0.1,y:0.2,width:0.5,height:0.3}}],
    }],
  });

  let next=lib;
  const p=makePhoto({...validated.batch.defaults,originalName:validated.batch.catches[0].originalName,imageRef:null});
  next=addPhoto(next,p);
  next=addDetection(next,makeDetection({...validated.batch.catches[0].detections[0],photoId:p.id}));

  const manifest=buildManifestFromLibrary(next,{revision:2,deviceId:'dev-test'});
  assert.equal(manifest.photos.length,3);
  assert.equal(manifest.detections.length,5);

  const merged=mergeLibraries(lib,next,lib);
  assert.equal(merged.conflicts.length,0);
  assert.equal(merged.library.photos.length,3);
  assert.equal(merged.library.detections.length,5);

  const summary=buildAiSummary(merged.library);
  assert.equal(summary.needsReview.length,3);
  assert.equal(summary.level1.caught,1);
  assert.equal(assertNoSensitiveMarkers(summary),true);
});
