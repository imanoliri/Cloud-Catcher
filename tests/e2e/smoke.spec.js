import {test,expect} from '@playwright/test';

const tinySvg='<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"><rect width="120" height="90" fill="#dcecf7"/></svg>';

test.beforeEach(async({page})=>{
  await page.addInitScript(()=>{
    const values=[0.05,0.15,0.25,0.35,0.45,0.55,0.65,0.75,0.85,0.95];
    let index=0;
    Math.random=()=>values[index++%values.length];
  });
  await page.route('https://**/*',route=>{
    if(route.request().resourceType()==='image'){
      return route.fulfill({status:200,contentType:'image/svg+xml',body:tinySvg});
    }
    return route.abort();
  });
  await page.goto('/');
});

test('mobile learn and quiz flows are stable',async({page})=>{
  await expect(page.locator('nav button')).toHaveText(['Learn','Quiz','Catch','Atlas','Data']);
  await expect(page.getByRole('heading',{name:'How clouds form & how their names work'})).toBeVisible();

  const sight=page.locator('details.guide-sight');
  await expect(sight).not.toHaveAttribute('open','');
  const summary=page.locator('.guide-sight>summary');
  const combinations=page.getByRole('heading',{name:'The main combinations'});
  const sizes=await Promise.all([
    summary.evaluate(el=>parseFloat(getComputedStyle(el).fontSize)),
    combinations.evaluate(el=>parseFloat(getComputedStyle(el).fontSize))
  ]);
  expect(Math.abs(sizes[0]-sizes[1])).toBeLessThan(0.6);
  await summary.click();
  await expect(sight).toHaveAttribute('open','');

  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  await page.getByRole('button',{name:'Quiz'}).click();
  await expect(page.getByRole('heading',{name:'Which cloud is this?'})).toBeVisible();
  await expect(page.locator('#image-quiz [data-image-choice]')).toHaveCount(4);

  const help=page.locator('#image-quiz .quiz-help');
  await help.click();
  const tooltip=page.locator('.quiz-tooltip-floating');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('Choose the cloud genus');
  await page.locator('#image-quiz .quiz-question').click({position:{x:4,y:4}});
  await expect(tooltip).toBeHidden();

  const image=page.locator('#image-quiz .learn-photo');
  const before=await image.boundingBox();
  await page.locator('#image-quiz [data-image-choice]').first().click();
  await expect(page.locator('#image-feedback .feedback')).toBeVisible();
  await expect(page.locator('#image-next')).toBeVisible();
  const after=await image.boundingBox();
  expect(Math.abs((after?.y??0)-(before?.y??0))).toBeLessThan(1);

  const definitionQuestion=page.locator('#definition-quiz .quiz-question');
  await expect(definitionQuestion).toHaveText(/^What does ".+" mean\? ℹ️$/);
  const choices=page.locator('#definition-quiz [data-definition-choice]');
  await expect(choices).toHaveCount(4);
  const first=await choices.nth(0).boundingBox();
  const second=await choices.nth(1).boundingBox();
  const sideBySide=Math.abs((second?.y??0)-(first?.y??0))<8;
  const answerGap=sideBySide
    ?(second?.x??0)-((first?.x??0)+(first?.width??0))
    :(second?.y??0)-((first?.y??0)+(first?.height??0));
  expect(answerGap).toBeGreaterThan(8);

  await choices.first().click();
  await expect(page.locator('#definition-feedback .feedback')).toBeVisible();
  await expect(page.locator('#definition-next')).toBeVisible();
});

test('mobile catch to atlas and data loop works',async({page})=>{
  await page.getByRole('button',{name:'Catch'}).click();
  await expect(page.getByRole('heading',{name:'Catch clouds from a photo'})).toBeVisible();

  await page.locator('#photo-file').setInputFiles({name:'cloud.svg',mimeType:'image/svg+xml',buffer:Buffer.from(tinySvg)});
  const selector=page.locator('.region-selector');
  await expect(selector).toBeVisible();
  await expect(page.locator('#save-detection')).toBeDisabled();

  const box=await selector.boundingBox();
  if(!box)throw new Error('Region selector did not get layout bounds');
  await page.mouse.move(box.x+box.width*0.2,box.y+box.height*0.2);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.75,box.y+box.height*0.7,{steps:5});
  await page.mouse.up();

  await expect(page.locator('#save-detection')).toBeDisabled();
  await expect(page.locator('#save-detection')).toHaveText('Choose its cloud type');
  await page.locator('#det-type').selectOption('cumulus');
  await expect(page.locator('#save-detection')).toBeEnabled();
  await expect(page.locator('#save-detection')).toHaveText('Save cloud');

  const immediateFeedback=await page.evaluate(()=>{
    document.querySelector('#save-detection').click();
    return {button:document.querySelector('#save-detection').textContent,status:document.querySelector('#upload-feedback').textContent};
  });
  expect(immediateFeedback).toEqual({button:'Select a cloud region first',status:'Caught! Cumulus added. Drag another region on this photo to add another cloud.'});
  await expect(page.locator('#upload-feedback')).toContainText('Caught!');
  await expect.poll(()=>page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(1);

  await page.mouse.move(box.x+box.width*0.05,box.y+box.height*0.1);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.4,box.y+box.height*0.45,{steps:5});
  await page.mouse.up();
  await expect(page.locator('#save-detection')).toBeEnabled();
  await page.locator('#det-type').selectOption('cirrus');
  await page.locator('#save-detection').click();
  await expect(page.locator('#upload-feedback')).toContainText('Caught! Cirrus added');
  await expect.poll(()=>page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(2);

  await page.getByRole('button',{name:'Atlas'}).click();
  await expect(page.getByRole('heading',{name:'Level 1 collection'})).toBeVisible();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('2/10');
  await expect(page.getByRole('heading',{name:'Photo journal'})).toBeVisible();
  await expect(page.locator('.cloud-card:not(.reference-card) .crop-frame')).toHaveCount(2);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections[0].snippetRef)).toBeUndefined();

  await page.getByRole('button',{name:'Data'}).click();
  await expect(page.getByRole('heading',{name:'Stored privately in this browser'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Export / save backup'})).toBeVisible();
  await expect(page.getByText(/1 photos · 2 detections/)).toBeVisible();

  await page.reload();
  await page.getByRole('button',{name:'Atlas'}).click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('2/10');
  await expect(page.getByText('cloud.svg',{exact:true})).toBeVisible();
});

test('local batch ingestion uses the same persistent atlas',async({page})=>{
  const summary=await page.evaluate(async imageDataUrl=>{
    const result=await window.cloudCatcher.importCloudPhotos({
      session:{name:'Test outing',location:'San Sebastián'},
      defaults:{location:'San Sebastián',source:'playwright'},
      catches:[{originalName:'batch-cloud.svg',imageDataUrl,detections:[{cloudTypeId:'altocumulus',confidence:.88,status:'confirmed',region:{type:'rect',x:.1,y:.1,width:.7,height:.5}}]}]
    });
    return result.summary;
  },`data:image/svg+xml,${encodeURIComponent(tinySvg)}`);
  expect(summary).toEqual({photos:1,detections:1});

  await page.getByRole('button',{name:'Atlas'}).click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('1/10');
  await expect(page.getByText('batch-cloud.svg',{exact:true})).toBeVisible();
  await expect(page.locator('.cloud-card:not(.reference-card) .crop-frame')).toBeVisible();
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections[0].snippetRef)).toBeUndefined();
  await page.reload();
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().sessions.length)).toBe(1);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
});

test('legacy localStorage atlas migrates to IndexedDB',async({page})=>{
  await page.evaluate(()=>{
    localStorage.setItem('cloud-catcher-library',JSON.stringify({
      format:'cloud-catcher',sessions:[],photos:[{id:'legacy-photo',sessionId:null,location:'Legacy',observedAt:'2026-08-01T00:00:00.000Z',imageRef:null,originalName:'legacy.jpg',notes:'',source:'legacy',width:null,height:null,createdAt:'2026-08-01T00:00:00.000Z'}],detections:[],albums:[],createdAt:'2026-08-01T00:00:00.000Z',updatedAt:'2026-08-01T00:00:00.000Z'
    }));
  });
  await page.reload();
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos[0].originalName)).toBe('legacy.jpg');
  expect(await page.evaluate(()=>localStorage.getItem('cloud-catcher-library'))).toBeNull();
  await page.reload();
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos[0].originalName)).toBe('legacy.jpg');
});

test('legacy hosted-image archive is rejected with recovery guidance',async({page})=>{
  const now='2026-08-28T00:00:00.000Z';
  const archive={
    format:'cloud-catcher',sessions:[],albums:[],createdAt:now,updatedAt:now,
    photos:[{id:'legacy-photo',sessionId:null,location:'San Sebastián',observedAt:now,imageRef:'/api/images/00000000-0000-4000-8000-000000000001',originalName:'legacy.jpg',notes:'',source:'legacy',width:100,height:100,createdAt:now}],
    detections:[],
  };
  await page.getByRole('button',{name:'Data'}).click();
  await page.locator('#import').setInputFiles({name:'legacy.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(archive))});
  await expect(page.locator('#import-status')).toContainText('Repair the archive first');
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(0);
});

test('export uses native file sharing with download fallback',async({page})=>{
  const expectedName=`cloud-catcher-${new Date().toISOString().slice(0,10)}.json`;
  await page.getByRole('button',{name:'Data'}).click();
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'canShare',{configurable:true,value:()=>true});
    Object.defineProperty(navigator,'share',{configurable:true,value:async data=>{window.__sharedBackup={name:data.files[0].name,type:data.files[0].type,title:data.title}}});
  });
  await page.getByRole('button',{name:'Export / save backup'}).click();
  await expect.poll(()=>page.evaluate(()=>window.__sharedBackup)).toEqual({name:expectedName,type:'application/json',title:'Cloud Catcher atlas'});

  await page.evaluate(()=>Object.defineProperty(navigator,'canShare',{configurable:true,value:()=>false}));
  const downloadPromise=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export / save backup'}).click();
  expect((await downloadPromise).suggestedFilename()).toBe(expectedName);
});

test('camera input, proposal review, observation detail modal, and saved region redraw work',async({page})=>{
  await page.getByRole('button',{name:'Catch'}).click();
  await expect(page.locator('#photo-camera')).toHaveAttribute('capture','environment');

  await page.evaluate(async imageDataUrl=>{
    await window.cloudCatcher.importCloudPhotos({
      session:{name:'AI outing',location:'Braunschweig'},
      defaults:{location:'Braunschweig',source:'cloud-spotter'},
      catches:[{
        originalName:'ai-sky.svg',
        imageDataUrl,
        detections:[{
          cloudTypeId:'altocumulus',
          confidence:.74,
          status:'proposed',
          explanation:'Mid-level patch of rounded cloudlets.',
          alternatives:['stratocumulus','cirrocumulus'],
          region:{type:'rect',x:.15,y:.15,width:.5,height:.4},
        }],
      }],
    });
  },`data:image/svg+xml,${encodeURIComponent(tinySvg)}`);

  await page.getByRole('button',{name:'Atlas'}).click();
  await expect(page.getByRole('heading',{name:/Needs Review \(1\)/})).toBeVisible();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('0/10');

  await page.locator('.review-card [data-alt-genus="stratocumulus"]').click();
  await expect(page.locator('.review-card .review-type')).toHaveValue('stratocumulus');
  await page.locator('.review-card [data-review-action="confirm"]').click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('1/10');
  await expect(page.locator('.review-queue')).toHaveCount(0);

  await page.locator('.detection-thumb').first().click();
  const dialog=page.locator('dialog.atlas-lightbox');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'Full photo & regions'}).click();
  await expect(dialog.locator('.atlas-overlay-box.is-focus')).toBeVisible();
  await dialog.getByRole('button',{name:'Redraw region'}).click();

  await expect(page.locator('#catch-view.active')).toBeVisible();
  await expect(page.locator('.existing-region')).toHaveCount(1);
});

test('LifeOS storage mode reads and writes /api/clouds/library when ?storage=lifeos',async({page})=>{
  const now='2026-11-25T08:00:00.000Z';
  const serverLibrary={
    format:'cloud-catcher',sessions:[],albums:[],createdAt:now,updatedAt:now,
    photos:[{id:'p-lifeos',sessionId:null,location:'Braunschweig',observedAt:now,imageRef:`data:image/svg+xml,${encodeURIComponent(tinySvg)}`,originalName:'tailnet-sky.svg',notes:'',source:'cyrus',width:120,height:90,createdAt:now}],
    detections:[{id:'d-lifeos',photoId:'p-lifeos',cloudTypeId:'cirrus',confidence:.9,region:{type:'rect',x:.1,y:.1,width:.6,height:.4},status:'proposed',notes:'',explanation:'Wispy filaments.',alternatives:['cirrostratus'],source:'cloud-spotter',createdAt:now,updatedAt:now}],
  };
  await page.route('**/api/clouds/library*',route=>{
    if(route.request().method()==='GET')return route.fulfill({contentType:'application/json',body:JSON.stringify({library:serverLibrary})});
    return route.fulfill({contentType:'application/json',body:JSON.stringify({library:serverLibrary})});
  });
  await page.goto('/?storage=lifeos');
  expect(await page.evaluate(()=>window.cloudCatcher.getStorageMode())).toBe('lifeos');
  await page.getByRole('button',{name:'Data'}).click();
  await expect(page.getByRole('heading',{name:'Connected to private LifeOS tailnet atlas'})).toBeVisible();
  await page.getByRole('button',{name:'Atlas'}).click();
  await expect(page.getByRole('heading',{name:/Needs Review \(1\)/})).toBeVisible();
});

test('Ask LifeOS owner-only fallback keeps manual Catch public, discloses separate billing, and writes nothing until confirmed',async({page})=>{
  const consoleErrors=[];
  page.on('console',msg=>{if(msg.type()==='error')consoleErrors.push(msg.text())});
  page.on('pageerror',err=>consoleErrors.push(String(err)));

  const postRequests=[];
  let statusCalls=0;
  let authState='signed_out';
  let postMode='unconfigured';
  let legacyCalls=0;

  await page.route('**/.netlify/functions/suggest-clouds',async route=>{
    legacyCalls++;
    return route.fulfill({status:410,contentType:'application/json',body:JSON.stringify({error:'legacy_route_retired'})});
  });

  await page.route('**/api/lifeos/cloud-suggestions',async route=>{
    const method=route.request().method();
    if(method==='GET'){
      statusCalls++;
      if(authState==='signed_out'){
        return route.fulfill({status:401,contentType:'application/json',body:JSON.stringify({error:'owner_auth_required',message:'Sign in to LifeOS as the owner to ask for cloud suggestions.'})});
      }
      if(authState==='non_owner'){
        return route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({error:'owner_only',message:'Only the LifeOS owner can use Ask LifeOS suggestions.'})});
      }
      return route.fulfill({
        status:200,
        contentType:'application/json',
        body:JSON.stringify({
          authorized:true,
          authMode:'lifeos_session',
          configured:true,
          billingEnabled:true,
          provider:{
            id:'openai-responses',
            name:'OpenAI Responses API',
            model:'gpt-4.1-mini',
            separateBilling:true,
            billingNotice:'Paid suggestions use the configured OpenAI API account with separate billing from Cloud Catcher and LifeOS.',
          },
          budget:{
            persistent:true,
            available:true,
            day:'2026-12-26',
            spentTodayUsd:0.0012,
            reservedUsd:0,
            maxDailySpendUsd:1.0,
            requestsLastHour:2,
            inFlightRequests:0,
            maxRequestsPerHour:60,
          },
          privacy:{resizedOnly:true,exifStripped:true,storeUpstream:false,proposalsOnly:true},
        }),
      });
    }

    const payload=JSON.parse(route.request().postData()||'{}');
    postRequests.push(payload);
    if(postMode==='unconfigured'){
      return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'vision_unconfigured',message:'Paid cloud suggestions are not enabled on this server.'})});
    }
    return route.fulfill({
      status:200,
      contentType:'application/json',
      body:JSON.stringify({
        schemaVersion:'1',
        requestId:payload.requestId,
        deduplicated:postRequests.length>2,
        provider:'openai-responses',
        proposalsOnly:true,
        skySummary:'Puffy cumulus, one ambiguous patch, and one extra cirrus wisp.',
        hasClouds:true,
        status:'suggested',
        suggestions:[
          {cloudTypeId:'cumulus',confidence:.86,region:{type:'rect',x:.12,y:.15,width:.4,height:.34},alternatives:['stratocumulus'],rationale:'Flat-based puffy heap.'},
          {cloudTypeId:'unknown',confidence:.34,region:{type:'rect',x:.58,y:.18,width:.3,height:.28},alternatives:['cirrus','cirrostratus'],rationale:'Too hazy to classify automatically.'},
          {cloudTypeId:'stratus',confidence:.42,region:{type:'rect',x:.08,y:.62,width:.5,height:.22},alternatives:['altostratus'],rationale:'Low flat sheet near horizon.'},
        ],
        usage:{inputTokens:765,outputTokens:120,bytesSent:2048,estimatedCostUsd:.0005},
      }),
    });
  });

  // Choosing a photo never auto-calls LifeOS or legacy endpoints
  await page.getByRole('button',{name:'Catch'}).click();
  await page.locator('#photo-file').setInputFiles({name:'vision-sky.svg',mimeType:'image/svg+xml',buffer:Buffer.from(tinySvg)});
  await expect(page.locator('#ask-lifeos')).toBeVisible();
  await expect(page.locator('#suggest-catches')).toHaveCount(0);
  expect(statusCalls).toBe(0);
  expect(postRequests.length).toBe(0);
  expect(legacyCalls).toBe(0);

  // Signed-out caller sees calm owner-only notice and makes ZERO POST calls
  await page.locator('#ask-lifeos').click();
  await expect(page.locator('#lifeos-vision-panel')).toContainText('Owner sign-in required');
  await expect(page.locator('#lifeos-vision-panel')).toContainText('Zero billable calls');
  expect(postRequests.length).toBe(0);

  // Authorized owner session (no second login!) discloses provider, model, and separate billing before opt-in
  authState='owner';
  await page.locator('#ask-lifeos').click();
  await expect(page.locator('#lifeos-vision-panel')).toContainText('Owner verified (session)');
  await expect(page.locator('#lifeos-vision-panel')).toContainText('OpenAI Responses API');
  await expect(page.locator('#lifeos-vision-panel')).toContainText('gpt-4.1-mini');
  await expect(page.locator('#lifeos-vision-panel')).toContainText('separate billing');
  expect(postRequests.length).toBe(0);

  // Server unconfigured error stays calm and leaves manual flow intact
  postMode='unconfigured';
  await page.locator('#confirm-ask-lifeos').click();
  await expect(page.locator('#upload-feedback')).toContainText('Suggestions unavailable');
  await expect(page.locator('#retry-ask-lifeos')).toBeVisible();

  // Retry succeeds with EXIF-stripped JPEG and explicit optInConfirmed: true
  postMode='suggest';
  await page.locator('#retry-ask-lifeos').click();
  await expect(page.locator('#upload-feedback')).toContainText('3 editable proposals');
  await expect(page.locator('#upload-feedback')).toContainText('EXIF/GPS stripped');
  expect(postRequests[0].imageDataUrl).toMatch(/^data:image\/jpeg;base64,/);
  expect(postRequests[0].optInConfirmed).toBe(true);
  expect(postRequests[1].requestId).toBe(postRequests[0].requestId);

  // ZERO writes to Atlas until owner explicitly confirms a proposal!
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(0);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(0);
  await expect(page.locator('.existing-region.is-proposed')).toHaveCount(3);
  await expect(page.locator('.draft-proposal-card')).toHaveCount(3);

  // Re-submitting Ask LifeOS deduplicates without adding duplicate draft proposals
  await page.locator('#confirm-ask-lifeos').click();
  await expect(page.locator('#upload-feedback')).toContainText('deduplicated');
  await expect(page.locator('.draft-proposal-card')).toHaveCount(3);

  // Dismissing one proposal writes nothing to Atlas
  const stratusCard=page.locator('.draft-proposal-card').filter({has:page.locator('.draft-type option:checked',{hasText:'Stratus'})});
  await stratusCard.locator('[data-draft-action="dismiss"]').click();
  await expect(page.locator('.draft-proposal-card')).toHaveCount(2);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(0);

  // Unknown proposal cannot be confirmed until a valid genus or alternative is picked
  const unknownCard=page.locator('.draft-proposal-card.is-unknown');
  await expect(unknownCard.locator('.unknown-badge')).toContainText('Unknown genus');
  await expect(unknownCard.locator('[data-draft-action="confirm"]')).toBeDisabled();
  await unknownCard.locator('[data-draft-alt-genus="cirrus"]').click();
  await expect(unknownCard.locator('[data-draft-action="confirm"]')).toBeEnabled();
  await unknownCard.locator('[data-draft-action="confirm"]').click();

  // Confirming first proposal persists single original photo ONCE and advances progress 0/10 -> 1/10
  await expect.poll(()=>page.evaluate(()=>window.cloudCatcher.getProgress().caught)).toBe(1);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(1);

  // Confirm second proposal reuses the same original photo (photos.length stays 1, progress -> 2/10)
  await page.locator('.draft-proposal-card [data-draft-action="confirm"]').click();
  await expect.poll(()=>page.evaluate(()=>window.cloudCatcher.getProgress().caught)).toBe(2);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(2);
  await expect(page.locator('#lifeos-proposals')).toHaveCount(0);

  const catchOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(catchOverflow).toBeLessThanOrEqual(1);

  await page.locator('#open-atlas-after-confirm').click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('2/10');
  const atlasOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(atlasOverflow).toBeLessThanOrEqual(1);

  expect(legacyCalls).toBe(0);
  expect(consoleErrors.filter(t=>!/401|503/.test(t))).toEqual([]);
});

function createSharedMockDrive(){
  const files=new Map();
  let seq=1;
  let revoked=false;
  const parseMultipartBuf=(rawBuf,contentType)=>{
    const m=/boundary=([^;\s]+)/i.exec(String(contentType||''));
    const delim=Buffer.from(`--${m[1]}`);
    const parts=[];
    let start=rawBuf.indexOf(delim);
    while(start!==-1){
      start+=delim.length;
      if(rawBuf.subarray(start,start+2).toString()==='--')break;
      if(rawBuf.subarray(start,start+2).toString()==='\r\n')start+=2;
      const next=rawBuf.indexOf(delim,start);
      if(next===-1)break;
      let part=rawBuf.subarray(start,next);
      if(part.subarray(part.length-2).toString()==='\r\n')part=part.subarray(0,part.length-2);
      const sep=part.indexOf(Buffer.from('\r\n\r\n'));
      if(sep!==-1)parts.push(part.subarray(sep+4));
      start=next;
    }
    return{meta:JSON.parse(parts[0].toString('utf8')),data:parts[1]};
  };
  return{
    setRevoked:v=>{revoked=v},
    attach:async context=>{
      await context.route('https://www.googleapis.com/**',async route=>{
        if(revoked)return route.fulfill({status:401,contentType:'application/json',body:JSON.stringify({error:'revoked'})});
        const req=route.request();
        const url=new URL(req.url());
        const method=req.method();
        if(method==='GET'&&url.pathname==='/drive/v3/files'){
          const q=url.searchParams.get('q')||'';
          const items=[...files.values()].filter(f=>{
            if(q.includes("mimeType='application/vnd.google-apps.folder'")&&f.mimeType!=='application/vnd.google-apps.folder')return false;
            const nm=/name='([^']+)'/.exec(q);
            if(nm&&f.name!==nm[1])return false;
            const pm=/'([^']+)' in parents/.exec(q);
            if(pm&&!(f.parents||[]).includes(pm[1]))return false;
            const ap=/appProperties has \{ key='([^']+)' and value='([^']+)' \}/.exec(q);
            if(ap&&f.appProperties?.[ap[1]]!==ap[2])return false;
            return true;
          }).map(({content,...m})=>m);
          return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({files:items})});
        }
        if(method==='POST'&&url.pathname==='/drive/v3/files'){
          const meta=JSON.parse(req.postData()||'{}');
          const id=`gdrive-${String(seq++).padStart(4,'0')}`;
          files.set(id,{id,...meta,modifiedTime:new Date().toISOString(),content:null});
          return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({id,name:meta.name})});
        }
        if(url.pathname.startsWith('/upload/drive/v3/files')){
          const {meta,data}=parseMultipartBuf(req.postDataBuffer(),req.headers()['content-type']);
          const existingId=method==='PATCH'?decodeURIComponent(url.pathname.split('/').pop()):null;
          const id=existingId||`gdrive-${String(seq++).padStart(4,'0')}`;
          const prev=files.get(id)||{};
          const rec={...prev,...meta,id,size:String(data.byteLength),modifiedTime:new Date().toISOString(),content:data};
          files.set(id,rec);
          const {content,...out}=rec;
          return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(out)});
        }
        if(method==='GET'&&url.pathname.startsWith('/drive/v3/files/')){
          const id=decodeURIComponent(url.pathname.split('/').pop());
          const f=files.get(id);
          if(!f)return route.fulfill({status:404,body:'missing'});
          if(url.searchParams.get('alt')==='media'){
            return route.fulfill({status:200,contentType:f.mimeType||'application/octet-stream',body:f.content});
          }
          const {content,...m}=f;
          return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(m)});
        }
        return route.fulfill({status:400,body:'unexpected'});
      });
    },
  };
}

test('Google Drive two-profile backup, restore, conflict resolution, revoked consent, and disconnect preserve local atlas',async({browser})=>{
  const drive=createSharedMockDrive();
  const ctxA=await browser.newContext({baseURL:'http://127.0.0.1:4173'});
  const ctxB=await browser.newContext({baseURL:'http://127.0.0.1:4173'});
  await drive.attach(ctxA);
  await drive.attach(ctxB);
  const pageA=await ctxA.newPage();
  const pageB=await ctxB.newPage();
  const imgUrl=`data:image/svg+xml,${encodeURIComponent(tinySvg)}`;

  try{
    await pageA.goto('/');
    await pageB.goto('/');

    // Profile A creates a photo + detection, connects Drive, backs up
    const photoAndDet=await pageA.evaluate(async imageDataUrl=>{
      const r=await window.cloudCatcher.importCloudPhotos({
        defaults:{location:'San Sebastián',source:'playwright'},
        catches:[{originalName:'drive-sky.svg',imageDataUrl,detections:[{cloudTypeId:'cumulus',confidence:.85,status:'proposed',notes:'base note',region:{type:'rect',x:.1,y:.1,width:.5,height:.4}}]}],
      });
      return{photoId:r.results[0].photo.id,detId:r.results[0].detections[0].id};
    },imgUrl);

    const stA=await pageA.evaluate(()=>window.cloudCatcher.connectDrive({accessToken:'tok-test'}));
    expect(stA.connected).toBe(true);
    await pageA.evaluate(()=>window.cloudCatcher.backupToDrive());

    await pageA.getByRole('button',{name:'Data'}).click();
    await expect(pageA.locator('.drive-metrics')).toContainText('Manifest:');
    await expect(pageA.locator('.drive-metrics')).toContainText('Revision:');
    const dataOverflow=await pageA.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
    expect(dataOverflow).toBeLessThanOrEqual(1);

    // Profile B connects to same folder and restores cleanly
    await pageB.evaluate(folderId=>window.cloudCatcher.connectDrive({accessToken:'tok-test',folderId}),stA.folderId);
    await pageB.evaluate(()=>window.cloudCatcher.restoreFromDrive());
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(1);

    // Both edit the SAME detection concurrently -> Conflict UI on Profile B, resolved with Keep both
    await pageA.evaluate(id=>window.cloudCatcher.updateDetection(id,{region:{type:'rect',x:.2,y:.2,width:.45,height:.35},notes:'A edit'}),photoAndDet.detId);
    await pageB.evaluate(id=>window.cloudCatcher.updateDetection(id,{region:{type:'rect',x:.05,y:.15,width:.55,height:.45},notes:'B edit'}),photoAndDet.detId);
    await pageA.evaluate(()=>window.cloudCatcher.syncDrive());
    await pageB.evaluate(()=>window.cloudCatcher.syncDrive());

    await pageB.getByRole('button',{name:'Data'}).click();
    await expect(pageB.locator('.drive-conflicts')).toBeVisible();
    await expect(pageB.locator('.drive-conflict-card')).toContainText('B edit');
    await expect(pageB.locator('.drive-conflict-card')).toContainText('A edit');
    await pageB.locator('.drive-conflict-card [data-resolve-choice="keep-both"]').click();
    await expect(pageB.locator('.drive-conflicts')).toHaveCount(0);
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(2);

    // Sync after resolving must preserve BOTH detections (never silently overwrite resolved local choice)
    await pageB.locator('#drive-sync').click();
    await expect(pageB.locator('.drive-badge')).toContainText('Connected');
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(2);
    const postSyncNotes=await pageB.evaluate(()=>window.cloudCatcher.getLibrary().detections.map(d=>d.notes).sort());
    expect(postSyncNotes).toEqual(['A edit (from Drive)','B edit']);
    const postSyncOverflow=await pageB.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
    expect(postSyncOverflow).toBeLessThanOrEqual(1);

    // Simulate revoked consent (401) -> auth_expired status, local atlas intact
    drive.setRevoked(true);
    await pageB.locator('#drive-sync').click();
    await expect(pageB.locator('.drive-badge')).toContainText('Reconnect required');
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);

    // Disconnect clears binding without deleting local atlas
    await pageB.locator('#drive-disconnect').click();
    await expect(pageB.locator('.drive-badge')).toContainText('Local only');
    expect(await pageB.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
  }finally{
    await ctxA.close();
    await ctxB.close();
  }
});

test('AI local handoff exports metadata-only summary and imports validated proposals as proposed across IndexedDB and Drive modes',async({page})=>{
  const drive=createSharedMockDrive();
  await drive.attach(page);
  const imgUrl=`data:image/svg+xml,${encodeURIComponent(tinySvg)}`;

  await page.evaluate(async imageDataUrl=>{
    await window.cloudCatcher.importCloudPhotos({
      session:{name:'Handoff outing',location:'San Sebastián'},
      defaults:{location:'San Sebastián',source:'playwright'},
      catches:[{
        originalName:'handoff-sky.svg',
        imageDataUrl,
        detections:[
          {cloudTypeId:'cumulus',confidence:.92,status:'confirmed',region:{type:'rect',x:.1,y:.1,width:.4,height:.4}},
          {cloudTypeId:'altocumulus',confidence:.71,status:'proposed',explanation:'Patchy roll with https://drive.google.com/secret and ya29.secretToken99',region:{type:'rect',x:.5,y:.2,width:.7,height:.4}},
        ],
      }],
    });
  },imgUrl);

  // Connect mock Drive with a fake token and back up
  await page.evaluate(()=>window.cloudCatcher.connectDrive({accessToken:'ya29.fake-drive-token-999'}));
  await page.evaluate(()=>window.cloudCatcher.backupToDrive());

  // Navigate to Data and check overflow + one-tap metadata-only export
  await page.getByRole('button',{name:'Data'}).click();
  await expect(page.locator('#export-ai-summary')).toBeVisible();
  const dataOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(dataOverflow).toBeLessThanOrEqual(1);

  await page.evaluate(()=>Object.defineProperty(navigator,'canShare',{configurable:true,value:()=>false}));
  const downloadPromise=page.waitForEvent('download');
  await page.locator('#export-ai-summary').click();
  const download=await downloadPromise;
  const expectedName=`cloud-catcher-ai-summary-${new Date().toISOString().slice(0,10)}.json`;
  expect(download.suggestedFilename()).toBe(expectedName);

  const fs=await import('node:fs/promises');
  const exportText=await fs.readFile(await download.path(),'utf8');
  for(const forbidden of ['imageRef','data:image/','ya29.','gdrive-','googleapis.com','drive.google.com','https://']){
    expect(exportText).not.toContain(forbidden);
  }
  const summary=JSON.parse(exportText);
  expect(summary.format).toBe('cloud-catcher-ai-summary');
  expect(summary.privacy.metadataOnly).toBe(true);
  expect(summary.level1.caught).toBe(1);
  expect(summary.level1.missingGenera).toHaveLength(9);
  expect(summary.counts.byStatus).toEqual({confirmed:1,proposed:1,rejected:0});
  expect(summary.needsReview).toHaveLength(1);
  expect(summary.needsReview[0].region).toEqual({type:'rect',x:0.5,y:0.2,width:0.5,height:0.4});

  // Invalid proposal payload is rejected without mutating library
  await page.locator('#proposal-json-input').fill('{"catches":[{"detections":[{"cloudTypeId":"invalid-cloud"}]}]}');
  await page.locator('#import-proposals-btn').click();
  await expect(page.locator('#handoff-feedback .feedback.error')).toContainText('not a valid Level 1 genus');
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(2);

  // Spy on window.cloudCatcher.importCloudPhotos and import a proposal claiming status: 'confirmed'
  await page.evaluate(()=>{
    window.__importCalls=0;
    const orig=window.cloudCatcher.importCloudPhotos;
    window.cloudCatcher.importCloudPhotos=async(...args)=>{
      window.__importCalls++;
      return orig(...args);
    };
  });
  const pastedPayload={
    defaults:{location:'San Sebastián',source:'local-ai'},
    catches:[{
      originalName:'pasted-proposal.jpg',
      detections:[{
        cloudTypeId:'cirrus',
        status:'confirmed',
        confidence:1.2,
        region:{type:'rect',x:-0.1,y:0.2,width:1.3,height:0.4},
        notes:'Wispy\r\n\u0007streaks',
      }],
    }],
  };
  await page.locator('#proposal-json-input').fill(JSON.stringify(pastedPayload));
  await page.locator('#import-proposals-btn').click();
  await expect(page.locator('#handoff-feedback')).toContainText('forced to "proposed"');
  await expect(page.locator('#handoff-feedback')).toContainText('clamped to 0..1');
  expect(await page.evaluate(()=>window.__importCalls)).toBe(1);

  // Verify forced proposed + clamped rect + unchanged confirmed progress
  const afterPaste=await page.evaluate(()=>({
    progress:window.cloudCatcher.getProgress().caught,
    det:window.cloudCatcher.getLibrary().detections.find(d=>d.cloudTypeId==='cirrus'),
  }));
  expect(afterPaste.progress).toBe(1);
  expect(afterPaste.det.status).toBe('proposed');
  expect(afterPaste.det.confidence).toBe(1);
  expect(afterPaste.det.region).toEqual({type:'rect',x:0,y:0.2,width:1,height:0.4});
  expect(afterPaste.det.notes).toBe('Wispy streaks');

  // Upload a second proposal JSON file requesting status: 'confirmed'
  const uploadedPayload={
    defaults:{location:'San Sebastián',source:'local-ai-file'},
    catches:[{
      originalName:'uploaded-proposal.jpg',
      detections:[{
        cloudTypeId:'stratus',
        status:'confirmed',
        confidence:0.62,
        region:{type:'rect',x:0.1,y:0.3,width:0.5,height:0.4},
      }],
    }],
  };
  await page.locator('#import-proposals-file').setInputFiles({
    name:'proposal.json',
    mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify(uploadedPayload)),
  });
  await expect.poll(()=>page.evaluate(()=>window.__importCalls)).toBe(2);
  expect(await page.evaluate(()=>window.cloudCatcher.getProgress().caught)).toBe(1);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.find(d=>d.cloudTypeId==='stratus').status)).toBe('proposed');

  // Open Atlas via handoff CTA -> 3 Needs Review items, 1/10 confirmed, test Atlas export & overflow
  await page.locator('#handoff-open-atlas').click();
  await expect(page.getByRole('heading',{name:/Needs Review \(3\)/})).toBeVisible();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('1/10');
  const atlasOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(atlasOverflow).toBeLessThanOrEqual(1);

  const atlasDownloadPromise=page.waitForEvent('download');
  await page.locator('#atlas-export-ai-summary').click();
  expect((await atlasDownloadPromise).suggestedFilename()).toBe(expectedName);
  await expect(page.locator('#atlas-handoff-feedback')).toContainText('zero image data');

  // Confirm one imported metadata-only proposal -> progress moves to 2/10, persists across reload, syncs cleanly to Drive
  const cirrusCard=page.locator('.review-card').filter({has:page.locator('.review-type option:checked',{hasText:'Cirrus'})});
  await cirrusCard.locator('[data-review-action="confirm"]').click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('2/10');

  await page.reload();
  await page.getByRole('button',{name:'Atlas'}).click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('2/10');

  await page.evaluate(()=>window.cloudCatcher.connectDrive({accessToken:'ya29.fake-drive-token-999'}));
  const syncRes=await page.evaluate(()=>window.cloudCatcher.syncDrive());
  expect(syncRes.status).toBe('synced');
});

test('offline selected-crop classifier works with zero network requests and handles no-cloud safely (#17)',async({page})=>{
  const externalRequests=[];
  await page.route('https://**/*',route=>{
    if(route.request().resourceType()==='image'){
      return route.fulfill({status:200,contentType:'image/svg+xml',body:tinySvg});
    }
    externalRequests.push(route.request().url());
    return route.abort();
  });

  await page.getByRole('button',{name:'Catch'}).click();
  const skyDataUrl=await page.evaluate(()=>{
    const c=document.createElement('canvas');
    c.width=320;c.height=240;
    const ctx=c.getContext('2d');
    const grad=ctx.createLinearGradient(0,0,0,240);
    grad.addColorStop(0,'#3780e0');
    grad.addColorStop(1,'#539eec');
    ctx.fillStyle=grad;
    ctx.fillRect(0,0,320,240);
    // Bright puffy cumulus heap with shaded base
    ctx.fillStyle='#c4c8cf';
    ctx.beginPath();ctx.ellipse(160,136,78,34,0,0,Math.PI*2);ctx.fill();
    ctx.fillStyle='#f6f8fb';
    ctx.beginPath();ctx.ellipse(160,114,68,36,0,0,Math.PI*2);ctx.fill();
    return c.toDataURL('image/png');
  });
  const skyBuf=Buffer.from(skyDataUrl.split(',')[1],'base64');
  await page.locator('#photo-file').setInputFiles({name:'offline-sky.png',mimeType:'image/png',buffer:skyBuf});
  const selector=page.locator('.region-selector');
  await expect(selector).toBeVisible();
  await expect(page.locator('#classify-crop-offline')).toBeDisabled();

  const box=await selector.boundingBox();
  if(!box)throw new Error('Region selector missing bounds');
  // Select the cumulus cloud region
  await page.mouse.move(box.x+box.width*0.18,box.y+box.height*0.24);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.82,box.y+box.height*0.76,{steps:5});
  await page.mouse.up();
  await expect(page.locator('#classify-crop-offline')).toBeEnabled();
  await page.locator('#classify-crop-offline').click();
  await expect(page.locator('#offline-crop-result')).toContainText('zero upload');
  await expect(page.locator('#offline-crop-result .offline-badge')).toBeVisible();
  // Atlas remains empty until user explicitly saves
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(0);
  // Pre-selected or manual choose -> save
  const selectedVal=await page.locator('#det-type').inputValue();
  if(!selectedVal)await page.locator('#det-type').selectOption('cumulus');
  await page.locator('#save-detection').click();
  await expect.poll(()=>page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(1);

  // Drag clear blue sky corner -> explicit No cloud fallback
  await selector.evaluate(el=>el.scrollIntoView({block:'center'}));
  const box2=await selector.boundingBox();
  if(!box2)throw new Error('Region selector missing bounds after save');
  await page.mouse.move(box2.x+box2.width*0.03,box2.y+box2.height*0.04);
  await page.mouse.down();
  await page.mouse.move(box2.x+box2.width*0.22,box2.y+box2.height*0.22,{steps:4});
  await page.mouse.up();
  await expect(page.locator('#classify-crop-offline')).toBeEnabled();
  await page.locator('#classify-crop-offline').click();
  await expect(page.locator('#offline-crop-result .offline-badge')).toHaveText('No cloud');
  await expect(page.locator('#save-detection')).toBeDisabled();

  expect(externalRequests).toEqual([]);
});

test('multi-cloud offline proposer, move/resize, manual queue, and batch confirm store one original photo (#19)',async({page})=>{
  await page.getByRole('button',{name:'Catch'}).click();
  const multiDataUrl=await page.evaluate(()=>{
    const c=document.createElement('canvas');
    c.width=320;c.height=240;
    const ctx=c.getContext('2d');
    ctx.fillStyle='#3b83df';
    ctx.fillRect(0,0,320,240);
    // Horizon strip (buildings/trees) at bottom 18%
    ctx.fillStyle='#3c5a32';
    ctx.fillRect(0,196,320,44);
    // Upper left cirrus streaks
    ctx.fillStyle='#f3f6fb';
    ctx.fillRect(24,26,112,8);
    ctx.fillRect(36,42,100,8);
    // Lower right cumulus heap
    ctx.fillStyle='#bcc2cc';
    ctx.beginPath();ctx.ellipse(230,140,56,28,0,0,Math.PI*2);ctx.fill();
    ctx.fillStyle='#f7f9fc';
    ctx.beginPath();ctx.ellipse(230,122,48,26,0,0,Math.PI*2);ctx.fill();
    return c.toDataURL('image/png');
  });
  await page.locator('#photo-file').setInputFiles({name:'multi-cloud.png',mimeType:'image/png',buffer:Buffer.from(multiDataUrl.split(',')[1],'base64')});
  await expect(page.locator('#find-clouds-offline')).toBeVisible();
  await page.locator('#find-clouds-offline').click();

  await expect.poll(()=>page.locator('.draft-proposal-card').count()).toBeGreaterThanOrEqual(2);
  await expect(page.locator('.existing-region.is-proposed').first()).toBeVisible();
  // Nothing written to Atlas yet
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(0);

  // Redraw/select first draft box, verify corner handles appear, and drag a corner handle to resize
  await page.locator('.draft-proposal-card [data-draft-action="redraw"]').first().click();
  await expect(page.locator('.existing-region.is-editing .region-handle.handle-se')).toBeVisible();
  const handle=page.locator('.existing-region.is-editing .region-handle.handle-se');
  const hBox=await handle.boundingBox();
  if(!hBox)throw new Error('Resize handle missing bounds');
  await page.mouse.move(hBox.x+hBox.width/2,hBox.y+hBox.height/2);
  await page.mouse.down();
  await page.mouse.move(hBox.x+hBox.width/2+18,hBox.y+hBox.height/2+14,{steps:4});
  await page.mouse.up();

  // Confirm all ready drafts -> one original photo, multiple detections
  const readyBtn=page.locator('#confirm-all-drafts');
  const firstSelect=page.locator('.draft-proposal-card .draft-type').first();
  if(!(await firstSelect.inputValue()))await firstSelect.selectOption('cirrus');
  await expect(readyBtn).toBeEnabled();
  await readyBtn.click();

  await expect.poll(()=>page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBeGreaterThanOrEqual(1);

  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('Drive Data view clarifies single private atlas and exports confirmable Drive album (#16)',async({page})=>{
  const drive=createSharedMockDrive();
  await drive.attach(page);
  const imgUrl=`data:image/svg+xml,${encodeURIComponent(tinySvg)}`;
  await page.evaluate(async imageDataUrl=>{
    await window.cloudCatcher.importCloudPhotos({
      defaults:{location:'San Sebastián',source:'playwright'},
      catches:[{originalName:'album-sky.svg',imageDataUrl,detections:[{cloudTypeId:'cumulus',confidence:.91,status:'confirmed',region:{type:'rect',x:.1,y:.1,width:.5,height:.4}}]}],
    });
    await window.cloudCatcher.connectDrive({accessToken:'tok-album-test'});
    await window.cloudCatcher.backupToDrive();
  },imgUrl);

  await page.getByRole('button',{name:'Data'}).click();
  await expect(page.locator('.drive-panel')).toContainText('One private Drive-backed atlas is supported');
  await expect(page.locator('#drive-album-export')).toBeVisible();
  await page.locator('#drive-album-name').fill('Spring Outing');
  await page.locator('#drive-create-album-btn').click();
  await expect(page.locator('#drive-album-confirm-box')).toContainText('Ready to export "Spring Outing"');
  await page.locator('#drive-create-album-confirm').click();
  await expect(page.locator('#drive-album-feedback')).toContainText('Created Drive album "Spring Outing"');
  await expect(page.locator('#drive-album-feedback')).toContainText('canonical atlas was unchanged');

  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
