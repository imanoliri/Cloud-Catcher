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

test('vision pilot suggests proposed crops with EXIF stripped, handles unknown, retry dedupe, and errors without blocking manual catch',async({page})=>{
  const capturedRequests=[];
  let mode='suggest';
  await page.route('**/.netlify/functions/suggest-clouds',async route=>{
    const payload=JSON.parse(route.request().postData()||'{}');
    capturedRequests.push(payload);
    if(mode==='unconfigured'){
      return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'vision_unconfigured',message:'Cloud vision pilot is not configured on this server.'})});
    }
    if(mode==='no-cloud'){
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({schemaVersion:'1',requestId:payload.requestId,deduplicated:false,skySummary:'Clear blue sky with no clouds.',hasClouds:false,status:'no_clouds',suggestions:[],usage:{bytesSent:1024,estimatedCostUsd:0}})});
    }
    return route.fulfill({
      status:200,
      contentType:'application/json',
      body:JSON.stringify({
        schemaVersion:'1',
        requestId:payload.requestId,
        deduplicated:false,
        skySummary:'Puffy cumulus and one ambiguous patch.',
        hasClouds:true,
        status:'suggested',
        suggestions:[
          {cloudTypeId:'cumulus',confidence:.86,region:{type:'rect',x:.12,y:.15,width:.45,height:.38},alternatives:['stratocumulus'],rationale:'Flat-based puffy heap.'},
          {cloudTypeId:'unknown',confidence:.34,region:{type:'rect',x:.6,y:.18,width:.3,height:.28},alternatives:['cirrus','cirrostratus'],rationale:'Too hazy to classify automatically.'},
        ],
        usage:{inputTokens:765,outputTokens:120,bytesSent:2048,estimatedCostUsd:.0005},
      }),
    });
  });

  await page.getByRole('button',{name:'Catch'}).click();
  await page.locator('#photo-file').setInputFiles({name:'vision-sky.svg',mimeType:'image/svg+xml',buffer:Buffer.from(tinySvg)});
  await expect(page.locator('#suggest-catches')).toBeVisible();

  // Unconfigured error state stays calm and leaves manual flow usable
  mode='unconfigured';
  await page.locator('#suggest-catches').click();
  await expect(page.locator('#upload-feedback')).toContainText('Suggestions unavailable');
  await expect(page.locator('#retry-suggest-catches')).toBeVisible();

  // Switch to valid suggestions response and click Retry (reuses prepared requestId)
  mode='suggest';
  await page.locator('#retry-suggest-catches').click();
  await expect(page.locator('#upload-feedback')).toContainText('2 proposed suggestions');
  await expect(page.locator('#upload-feedback')).toContainText('EXIF/GPS stripped');
  expect(capturedRequests[0].imageDataUrl).toMatch(/^data:image\/jpeg;base64,/);
  expect(capturedRequests[1].requestId).toBe(capturedRequests[0].requestId);

  // Original photo persisted ONCE in IndexedDB, both boxes overlaid as proposed
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().photos.length)).toBe(1);
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(2);
  await expect(page.locator('.existing-region.is-proposed')).toHaveCount(2);

  // Calling Suggest catches again on the same photo deduplicates without adding duplicate detections
  await page.locator('#suggest-catches').click();
  await expect(page.locator('#upload-feedback')).toContainText('deduplicated');
  expect(await page.evaluate(()=>window.cloudCatcher.getLibrary().detections.length)).toBe(2);

  // Viewport overflow check on Catch
  const catchOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(catchOverflow).toBeLessThanOrEqual(1);

  // Review queue in Atlas: progress stays 0/10 until manual confirmation
  await page.locator('#open-needs-review').click();
  await expect(page.getByRole('heading',{name:/Needs Review \(2\)/})).toBeVisible();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('0/10');

  // Unknown card cannot be confirmed until a genus or alternative pill is picked
  const unknownCard=page.locator('.review-card.is-unknown');
  await expect(unknownCard.locator('.unknown-badge')).toContainText('Unknown genus');
  await expect(unknownCard.locator('[data-review-action="confirm"]')).toBeDisabled();
  await unknownCard.locator('[data-alt-genus="cirrus"]').click();
  await expect(unknownCard.locator('[data-review-action="confirm"]')).toBeEnabled();
  await unknownCard.locator('[data-review-action="confirm"]').click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('1/10');

  // Confirm cumulus card
  await page.locator('.review-card [data-review-action="confirm"]').click();
  await expect(page.locator('.stats .stat strong').first()).toHaveText('2/10');
  await expect(page.locator('.review-queue')).toHaveCount(0);

  // Zero horizontal overflow on Atlas too
  const atlasOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  expect(atlasOverflow).toBeLessThanOrEqual(1);
});
