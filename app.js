import {LEVEL_ONE,getCloudType} from './src/taxonomy.js';
import {addDetection,addPhoto,addSession,levelProgress,locationCollections,makeDetection,makePhoto,makeSession,pendingProposals,updateDetection,updatePhoto} from './src/domain.js';
import {parseExifMetadata} from './src/exif.js';
import {canonicalizeLibraryMedia,createDefaultStorageProvider,downloadBlob} from './src/storage.js';
import {DRIVE_SCOPE,DriveSyncController,requestGoogleDriveToken} from './src/drive-sync.js';
import {DEFAULT_VISION_ENDPOINT,fetchLifeOsVisionStatus,prepareVisionImage,requestCloudSuggestions} from './src/vision.js';
import {classifySelectedCropOffline,proposeCloudsOffline} from './src/offline-classifier.js';
import {isDuplicateDetection} from './src/region-proposer.js';
import {buildAiSummary,buildAiSummaryBlob,validateProposalImportPayload} from './src/ai-handoff.js';

const storage=createDefaultStorageProvider();
const storageMode=storage.mode==='lifeos'?'lifeos':'browser';
const visionConfig={endpoint:DEFAULT_VISION_ENDPOINT};
const driveSync=storageMode==='browser'?new DriveSyncController({storage}):null;
const views={learn:document.querySelector('#learn-view'),quiz:document.querySelector('#quiz-view'),catch:document.querySelector('#catch-view'),atlas:document.querySelector('#atlas-view'),data:document.querySelector('#data-view')};
let activeView='learn';
let library=null;
let pendingImage=null;
let editingDetectionId=null;
let editingDraftProposalId=null;
let draftProposalSeq=1;
let atlasFilters={status:'all',genus:'',location:''};
let imageQuizCurrent=null;
let imageQuizExampleIndex=0;
let imageQuizAnswered=false;
let definitionQuizCurrent=null;
let definitionQuizAnswered=false;
let handoffFeedback=null;
let handoffDraft='';
let atlasHandoffFeedback='';
let driveAlbumDraft={name:'',selectedIds:null,pendingConfirm:false,feedback:'',isError:false,busy:false};

const escapeHtml=(v='')=>String(v).replace(/[&<>'\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','\"':'&quot;'}[c]));
const shuffle=a=>[...a].sort(()=>Math.random()-.5);
const learnExamples=type=>type.referenceImages?.length?type.referenceImages:[{image:type.referenceImage,page:type.referencePage}];
const fileDataUrl=file=>new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(file)});
const imageSize=src=>new Promise((resolve,reject)=>{const img=new Image();img.onload=()=>resolve({width:img.naturalWidth,height:img.naturalHeight});img.onerror=reject;img.src=src});
const thumbnailUrl=(src,width=220)=>src.replace(/([?&])width=\d+/i,`$1width=${width}`);
const formatBytes=bytes=>bytes<1024?`${bytes} B`:bytes<1024*1024?`${(bytes/1024).toFixed(1)} KB`:`${(bytes/(1024*1024)).toFixed(2)} MB`;

function cloudGuide(){
  const meanings=[
    ['cirro-','High','High, thin clouds, usually made mostly of ice crystals.'],
    ['alto-','Middle','Mid-level clouds. Despite the name, alto means the middle cloud étage.'],
    ['stratus','Layer','A flat sheet, veil, or blanket of cloud.'],
    ['cumulus','Heap','Puffy, piled-up cloud with rounded or cauliflower shapes.'],
    ['nimbo- / -nimbus','Rain','A cloud associated with precipitation.']
  ];
  const rows=[
    ['High','Cirrostratus','Cirrocumulus','Cirrus'],
    ['Middle','Altostratus','Altocumulus','—'],
    ['Low','Stratus','Stratocumulus','Nimbostratus'],
    ['Vertical','—','Cumulus','Cumulonimbus']
  ];
  return `<section class="cloud-guide" aria-labelledby="cloud-guide-title">
    <div class="guide-intro">
      <p class="eyebrow">Learn · Level 1</p>
      <h2 id="cloud-guide-title">How clouds form & how their names work</h2>
      <p>Clouds form when moist air rises and cools to its dew point. Water vapour then condenses onto tiny particles such as dust or sea salt, making droplets or ice crystals visible as a cloud.</p>
    </div>
    <div class="guide-section">
      <h3>Decode the name</h3>
      <div class="guide-table-wrap"><table class="guide-table"><thead><tr><th>Name part</th><th>Think</th><th>Meaning</th></tr></thead><tbody>${meanings.map(([part,think,meaning])=>`<tr><td><strong>${part}</strong></td><td>${think}</td><td>${meaning}</td></tr>`).join('')}</tbody></table></div>
      <p class="guide-example"><strong>Example:</strong> <em>Altocumulus</em> = middle-level + heaps, so look for patches or rows of medium-height puffy clouds.</p>
    </div>
    <div class="guide-section">
      <h3>The main combinations</h3>
      <div class="guide-table-wrap"><table class="guide-table combination-table"><thead><tr><th>Height / growth</th><th>Layered</th><th>Puffy / heaped</th><th>Special</th></tr></thead><tbody>${rows.map(row=>`<tr>${row.map((cell,i)=>`<${i?'td':'th'}>${cell}</${i?'td':'th'}>`).join('')}</tr>`).join('')}</tbody></table></div>
    </div>
    <details class="guide-section guide-sight">
      <summary>Know them by sight</summary>
      <div class="guide-cloud-grid">${LEVEL_ONE.map(c=>`<article class="guide-cloud-card"><img src="${thumbnailUrl(c.referenceImage,360)}" alt="Reference example of ${escapeHtml(c.name)}" loading="lazy" decoding="async"><div><p class="cloud-code">${c.code} · ${c.family}</p><h4>${c.name}</h4><p>${c.summary}</p><p class="guide-clue"><strong>Look for:</strong> ${c.clue}</p></div></article>`).join('')}</div>
    </details>
  </section>`;
}
function renderLearn(){views.learn.innerHTML=cloudGuide()}

function chooseImageQuizQuestion(){
  imageQuizCurrent=LEVEL_ONE[Math.floor(Math.random()*LEVEL_ONE.length)];
  const examples=learnExamples(imageQuizCurrent);
  imageQuizExampleIndex=Math.floor(Math.random()*examples.length);
  imageQuizAnswered=false;
}
function chooseDefinitionQuizQuestion(){
  definitionQuizCurrent=LEVEL_ONE[Math.floor(Math.random()*LEVEL_ONE.length)];
  definitionQuizAnswered=false;
}
let quizTooltipEl=null;
let pinnedQuizHelp=null;

function getQuizTooltip(){
  if(quizTooltipEl)return quizTooltipEl;
  quizTooltipEl=document.createElement('div');
  quizTooltipEl.className='quiz-tooltip-floating';
  quizTooltipEl.setAttribute('role','tooltip');
  quizTooltipEl.hidden=true;
  Object.assign(quizTooltipEl.style,{
    position:'fixed',zIndex:'1000',maxWidth:'calc(100vw - 24px)',width:'270px',
    padding:'.7rem .8rem',border:'1px solid #cfe4f4',borderRadius:'12px',
    background:'#fff',boxShadow:'0 10px 30px rgba(40,90,120,.16)',
    fontSize:'.84rem',lineHeight:'1.4',fontWeight:'500',color:'#48677e',
    textAlign:'left',whiteSpace:'normal'
  });
  document.body.append(quizTooltipEl);
  return quizTooltipEl;
}
function positionQuizTooltip(help){
  const tip=getQuizTooltip();
  const rect=help.getBoundingClientRect();
  const width=tip.offsetWidth;
  const height=tip.offsetHeight;
  const left=Math.max(12,Math.min(rect.left,window.innerWidth-width-12));
  let top=rect.bottom+8;
  if(top+height>window.innerHeight-12&&rect.top-height-8>=12)top=rect.top-height-8;
  tip.style.left=`${left}px`;
  tip.style.top=`${Math.max(12,top)}px`;
}
function showQuizTooltip(help){
  const tip=getQuizTooltip();
  tip.textContent=help.dataset.tooltip||'';
  tip.hidden=false;
  help.setAttribute('aria-expanded','true');
  requestAnimationFrame(()=>positionQuizTooltip(help));
}
function hideQuizTooltip(){
  if(quizTooltipEl)quizTooltipEl.hidden=true;
  views.quiz?.querySelectorAll('.quiz-help[aria-expanded="true"]').forEach(help=>help.setAttribute('aria-expanded','false'));
}
function wireQuizHelp(section){
  section.querySelectorAll('.quiz-help').forEach(help=>{
    help.addEventListener('mouseenter',()=>{if(!pinnedQuizHelp)showQuizTooltip(help)});
    help.addEventListener('mouseleave',()=>{if(!pinnedQuizHelp)hideQuizTooltip()});
    help.addEventListener('focus',()=>{if(!pinnedQuizHelp)showQuizTooltip(help)});
    help.addEventListener('blur',()=>{if(!pinnedQuizHelp)hideQuizTooltip()});
    const toggle=event=>{
      event.stopPropagation();
      if(pinnedQuizHelp===help){pinnedQuizHelp=null;hideQuizTooltip()}
      else{pinnedQuizHelp=help;hideQuizTooltip();showQuizTooltip(help)}
    };
    help.addEventListener('click',toggle);
    help.addEventListener('keydown',event=>{
      if(event.key==='Enter'||event.key===' '){event.preventDefault();toggle(event)}
      if(event.key==='Escape'){pinnedQuizHelp=null;hideQuizTooltip()}
    });
  });
}
document.addEventListener('click',()=>{pinnedQuizHelp=null;hideQuizTooltip()});
window.addEventListener('resize',()=>{if(pinnedQuizHelp)positionQuizTooltip(pinnedQuizHelp);else hideQuizTooltip()});
window.addEventListener('scroll',()=>{if(pinnedQuizHelp)positionQuizTooltip(pinnedQuizHelp);else hideQuizTooltip()},{passive:true});

function renderImageQuiz(){
  if(!imageQuizCurrent)chooseImageQuizQuestion();
  const examples=learnExamples(imageQuizCurrent);
  const example=examples[imageQuizExampleIndex];
  const choices=shuffle([imageQuizCurrent,...shuffle(LEVEL_ONE.filter(c=>c.id!==imageQuizCurrent.id)).slice(0,3)]);
  const section=document.createElement('section');
  section.id='image-quiz';
  section.className='image-quiz panel';
  section.innerHTML=`<div class="image-quiz-copy"><p class="eyebrow">Quiz · Identification</p><h2 class="quiz-question">Which cloud is this? <span class="quiz-help" role="button" tabindex="0" aria-label="Identification quiz instructions" aria-expanded="false" data-tooltip="Choose the cloud genus that best matches the picture.">ℹ️</span></h2><div class="quiz-answer-area"><div class="choices">${choices.map(c=>`<button type="button" data-image-choice="${c.id}">${c.name}</button>`).join('')}</div><div id="image-feedback" class="quiz-result-overlay" aria-live="polite"></div></div></div><div class="learn-photo-wrap"><img class="learn-photo" src="${thumbnailUrl(example.image,220)}" alt="Cloud identification quiz example ${imageQuizExampleIndex+1} of ${examples.length}" decoding="async"><span class="reference-badge">Example ${imageQuizExampleIndex+1} of ${examples.length}</span></div>`;
  const old=views.quiz.querySelector('#image-quiz');
  old?old.replaceWith(section):views.quiz.prepend(section);
  wireQuizHelp(section);
  section.querySelectorAll('[data-image-choice]').forEach(b=>b.addEventListener('click',()=>answerImageQuiz(b.dataset.imageChoice)));
}
function answerImageQuiz(id){
  if(imageQuizAnswered)return;
  imageQuizAnswered=true;
  const correct=id===imageQuizCurrent.id;
  const feedback=views.quiz.querySelector('#image-feedback');
  if(!feedback)return;
  feedback.innerHTML=`<div class="feedback"><strong>${correct?'Correct!':'Not quite.'}</strong> This is <b>${imageQuizCurrent.name}</b>. ${imageQuizCurrent.clue}<div class="toolbar"><button id="image-next" class="primary" type="button">Next cloud</button></div></div>`;
  views.quiz.querySelectorAll('[data-image-choice]').forEach(b=>b.disabled=true);
  views.quiz.querySelector('#image-next')?.addEventListener('click',()=>{chooseImageQuizQuestion();renderImageQuiz()});
}
function renderDefinitionQuiz(){
  if(!definitionQuizCurrent)chooseDefinitionQuizQuestion();
  const choices=shuffle([definitionQuizCurrent,...shuffle(LEVEL_ONE.filter(c=>c.id!==definitionQuizCurrent.id)).slice(0,3)]);
  const section=document.createElement('section');
  section.id='definition-quiz';
  section.className='definition-quiz panel';
  section.innerHTML=`<p class="eyebrow">Quiz · Definitions</p><h2 class="quiz-question">What does "${definitionQuizCurrent.name}" mean? <span class="quiz-help" role="button" tabindex="0" aria-label="Definition quiz instructions" aria-expanded="false" data-tooltip="Choose the definition that best matches this cloud genus.">ℹ️</span></h2><div class="quiz-answer-area"><div class="definition-choices">${choices.map(c=>`<button type="button" data-definition-choice="${c.id}">${c.summary}</button>`).join('')}</div><div id="definition-feedback" class="quiz-result-overlay" aria-live="polite"></div></div>`;
  const old=views.quiz.querySelector('#definition-quiz');
  old?old.replaceWith(section):views.quiz.append(section);
  wireQuizHelp(section);
  section.querySelectorAll('[data-definition-choice]').forEach(b=>b.addEventListener('click',()=>answerDefinitionQuiz(b.dataset.definitionChoice)));
}
function answerDefinitionQuiz(id){
  if(definitionQuizAnswered)return;
  definitionQuizAnswered=true;
  const correct=id===definitionQuizCurrent.id;
  const feedback=views.quiz.querySelector('#definition-feedback');
  if(!feedback)return;
  feedback.innerHTML=`<div class="feedback"><strong>${correct?'Correct!':'Not quite.'}</strong> <b>${definitionQuizCurrent.name}</b>: ${definitionQuizCurrent.summary}<div class="toolbar"><button id="definition-next" class="primary" type="button">Next definition</button></div></div>`;
  views.quiz.querySelectorAll('[data-definition-choice]').forEach(b=>{b.disabled=true;if(b.dataset.definitionChoice===definitionQuizCurrent.id)b.classList.add('correct-choice');else if(b.dataset.definitionChoice===id)b.classList.add('wrong-choice')});
  views.quiz.querySelector('#definition-next')?.addEventListener('click',()=>{chooseDefinitionQuizQuestion();renderDefinitionQuiz()});
}
function renderQuiz(){renderImageQuiz();renderDefinitionQuiz()}

renderLearn();
renderQuiz();

library=await storage.loadLibrary();
if(driveSync)await driveSync.init();

async function maybeAutoSyncDrive(){
  if(!driveSync)return;
  const st=driveSync.getStatus();
  if(!st.connected||!st.autoSync||!st.hasSessionToken)return;
  try{
    const res=await driveSync.syncNow(library,{trigger:'auto'});
    if(res?.library&&res.status==='synced'){
      library=res.library;
      await storage.saveLibrary(library);
    }
  }catch(_){/* never fail local save due to background Drive sync */}
}

function showView(name){
  activeView=name;
  document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('active',b.dataset.view===name));
  Object.entries(views).forEach(([key,view])=>view.classList.toggle('active',key===name));
  renderActive();
}
document.querySelectorAll('nav button').forEach(btn=>btn.addEventListener('click',()=>showView(btn.dataset.view)));

function renderActive(){
  if(activeView==='learn')renderLearn();
  if(activeView==='quiz')renderQuiz();
  if(activeView==='catch')renderCatch();
  if(activeView==='atlas')renderAtlas();
  if(activeView==='data')renderData();
}

function existingDetectionsPayload(photoId){
  const saved=(photoId&&library)
    ?library.detections
      .filter(d=>d.photoId===photoId&&d.status!=='rejected')
      .map(d=>({id:d.id,cloudTypeId:d.cloudTypeId,name:d.cloudTypeId==='unknown'?'Unknown cloud':(getCloudType(d.cloudTypeId)?.name||d.cloudTypeId),status:d.status,confidence:d.confidence,notes:d.notes||'',region:d.region}))
    :[];
  const drafts=(pendingImage?.draftProposals||[])
    .map(d=>({id:d.id,cloudTypeId:d.cloudTypeId,name:d.cloudTypeId==='unknown'?'Unknown (draft)':`${getCloudType(d.cloudTypeId)?.name||d.cloudTypeId} (draft)`,status:'proposed',confidence:d.confidence,notes:d.notes||'',region:d.region}));
  return [...saved,...drafts];
}

function syncPreviewDetections(){
  const img=views.catch.querySelector('#photo-preview img.photo-preview');
  if(!img)return;
  img.dataset.existingDetections=JSON.stringify(existingDetectionsPayload(pendingImage?.photoId));
  img.dataset.editingId=editingDetectionId||editingDraftProposalId||'';
  window.dispatchEvent(new CustomEvent('cloud-catcher-regions-updated',{detail:{editingId:editingDetectionId||editingDraftProposalId||''}}));
}

function renderLifeOsPanel(){
  const panel=pendingImage?.lifeosPanel;
  if(!panel)return '';
  if(panel.status==='loading'){
    return `<section id="lifeos-vision-panel" class="lifeos-panel" aria-live="polite"><div class="lifeos-head"><div><p class="eyebrow">Owner-only fallback</p><h3>Ask LifeOS</h3></div><span class="lifeos-badge">Checking session…</span></div><p class="muted">Verifying your LifeOS owner session and persistent spending budget. Zero billable calls have been made.</p></section>`;
  }
  if(panel.status==='error'){
    const err=panel.error||{};
    const badgeText=err.status===401?'Owner sign-in required':err.status===403?'Owner only':err.status===410?'Legacy route retired':err.status===404?'LifeOS unavailable':'Unavailable';
    return `<section id="lifeos-vision-panel" class="lifeos-panel is-error" aria-live="polite"><div class="lifeos-head"><div><p class="eyebrow">Owner-only fallback</p><h3>Ask LifeOS</h3></div><span class="lifeos-badge is-blocked">${escapeHtml(badgeText)}</span></div><p>${escapeHtml(err.message||'Ask LifeOS is unavailable right now.')}</p><p class="muted">Zero billable calls were made. Open Cloud Catcher from your LifeOS session (<code>/cloud-catcher/</code>) to reuse your existing login without signing in again. Manual Catch and Atlas remain public and free.</p><div class="toolbar"><button id="cancel-ask-lifeos" type="button">Close</button></div></section>`;
  }
  const data=panel.data||{};
  const provider=data.provider||{};
  const budget=data.budget||{};
  const configured=Boolean(data.configured&&data.billingEnabled!==false);
  const budgetOk=Boolean(budget.available);
  const spentUsd=Number(budget.spentTodayUsd||0).toFixed(4);
  const maxUsd=Number(budget.maxDailySpendUsd||0).toFixed(2);
  const reqCount=Number(budget.requestsLastHour||0);
  const maxReq=Number(budget.maxRequestsPerHour||0);
  const canSubmit=configured&&budgetOk&&!pendingImage?.visionBusy;
  const authLabel=data.authMode==='lifeos_tailnet'?'Owner verified (tailnet)':'Owner verified (session)';
  let statusNotice='';
  if(!configured){
    statusNotice='<p class="lifeos-warning"><strong>Paid suggestions are not enabled on this server.</strong> No API credential or billing is active. Zero billable calls can be made; manual Catch stays available.</p>';
  }else if(!budgetOk){
    statusNotice=`<p class="lifeos-warning"><strong>Spending budget check unavailable.</strong> ${escapeHtml(budget.reason||'Failing closed to prevent unbudgeted calls.')} Zero billable calls will be made.</p>`;
  }
  const submitBtn=configured&&budgetOk
    ?`<button id="confirm-ask-lifeos" class="primary" type="button" ${canSubmit?'':'disabled'}>${pendingImage?.visionBusy?'Asking LifeOS…':'Confirm & ask LifeOS'}</button>`
    :'';
  return `<section id="lifeos-vision-panel" class="lifeos-panel" aria-live="polite">
    <div class="lifeos-head">
      <div><p class="eyebrow">Owner-only fallback</p><h3>Ask LifeOS</h3></div>
      <span class="lifeos-badge is-owner">${escapeHtml(authLabel)}</span>
    </div>
    <p class="lifeos-warning"><strong>Separate billing notice:</strong> ${escapeHtml(provider.billingNotice||'Paid suggestions use a separately billed external vision API account.')}</p>
    <div class="lifeos-disclosure">
      <span>Provider: <b>${escapeHtml(provider.name||'OpenAI Responses API')}</b></span>
      <span>Model: <b>${escapeHtml(provider.model||'gpt-4.1-mini')}</b></span>
      <span>Daily budget: <b>$${escapeHtml(spentUsd)} / $${escapeHtml(maxUsd)}</b></span>
      <span>Hourly limit: <b>${escapeHtml(String(reqCount))} / ${escapeHtml(String(maxReq))}</b></span>
    </div>
    <p class="muted">Only a resized, orientation-correct copy with EXIF/GPS stripped is sent after you confirm. LifeOS returns editable proposals only — nothing is written to your Atlas or Google Drive until you confirm each catch.</p>
    ${statusNotice}
    <div class="toolbar">${submitBtn}<button id="cancel-ask-lifeos" type="button">Cancel</button></div>
  </section>`;
}

function draftSourceLabel(source){
  if(source==='offline-local')return 'Local offline proposal';
  if(source==='manual-crop')return 'Manual crop';
  return 'Editable proposal';
}

function renderOfflineCropResult(){
  const res=pendingImage?.offlineCropResult;
  if(!res)return '';
  const isNoCloud=res.status==='no_cloud';
  const isUncertain=res.status==='uncertain';
  const cls=isNoCloud?'is-no-cloud':(isUncertain?'is-uncertain':'is-suggested');
  const badge=isNoCloud?'No cloud':(isUncertain?'Not sure':'Offline suggestion');
  const genusName=(!isNoCloud&&!isUncertain)?(getCloudType(res.cloudTypeId)?.name||res.cloudTypeId):'';
  const confPct=res.confidence!=null?` · ${Math.round(res.confidence*100)}%`:'';
  const alts=Array.isArray(res.alternatives)?res.alternatives:[];
  const altHtml=alts.length
    ?`<div class="review-alts"><span>Alternatives:</span> ${alts.map(a=>`<button type="button" class="pill-btn" data-offline-alt-genus="${escapeHtml(a)}">${escapeHtml(getCloudType(a)?.name||a)}</button>`).join('')}</div>`
    :'';
  const metaLine=`${Math.round(res.inferenceMs||0)} ms · ${res.runtime==='worker'?'Web Worker':'local fallback'} · zero upload`;
  return `<div class="offline-result ${cls}" role="status">
    <div class="offline-result-head"><span class="offline-badge ${cls}">${badge}</span>${genusName?`<strong>${escapeHtml(genusName)}${confPct}</strong>`:''}<span class="muted">${escapeHtml(metaLine)}</span></div>
    ${res.rationale?`<p class="review-explanation">${escapeHtml(res.rationale)}</p>`:''}
    ${altHtml}
  </div>`;
}

function wireOfflineCropResult(){
  views.catch.querySelectorAll('[data-offline-alt-genus]').forEach(btn=>btn.addEventListener('click',()=>{
    const select=views.catch.querySelector('#det-type');
    if(!select)return;
    select.value=btn.dataset.offlineAltGenus;
    select.dispatchEvent(new Event('change'));
  }));
}

function renderDraftProposals(){
  const drafts=pendingImage?.draftProposals||[];
  if(!drafts.length)return '';
  const readyCount=drafts.filter(d=>d.cloudTypeId&&d.cloudTypeId!=='unknown').length;
  const cards=drafts.map(d=>{
    const isUnknown=d.cloudTypeId==='unknown';
    const confPct=d.confidence==null?'':Math.round(d.confidence*100);
    const alts=Array.isArray(d.alternatives)?d.alternatives:[];
    const placeholderOpt=isUnknown?'<option value="" selected>Choose cloud genus…</option>':'';
    const altHtml=alts.length
      ?`<div class="review-alts"><span>Alternatives:</span> ${alts.map(a=>`<button type="button" class="pill-btn" data-draft-alt-genus="${escapeHtml(a)}">${escapeHtml(getCloudType(a)?.name||a)}</button>`).join('')}</div>`
      :'';
    const unknownBadge=isUnknown?'<p class="unknown-badge">Unknown genus (pick a genus before confirming)</p>':'';
    const r=regionBounds(d.region);
    const coordsLabel=`${Math.round(r.x*100)}%, ${Math.round(r.y*100)}% · ${Math.round(r.width*100)}%×${Math.round(r.height*100)}%`;
    return `<article class="review-card draft-proposal-card ${isUnknown?'is-unknown':''}" data-draft-id="${escapeHtml(d.id)}">
      <div class="review-body">
        <p class="cloud-code">${escapeHtml(draftSourceLabel(d.source))} (not saved to Atlas or Drive) · ${escapeHtml(coordsLabel)}</p>
        ${unknownBadge}
        ${d.rationale?`<p class="review-explanation">${escapeHtml(d.rationale)}</p>`:''}
        ${altHtml}
        <div class="review-fields">
          <label>Genus <select class="draft-type">${placeholderOpt}${LEVEL_ONE.map(c=>`<option value="${c.id}" ${d.cloudTypeId===c.id?'selected':''}>${c.name}</option>`).join('')}</select></label>
          <label>Confidence (%) <input class="draft-conf" type="number" min="0" max="100" value="${confPct}"></label>
          <label>Notes <input class="draft-notes" type="text" value="${escapeHtml(d.notes||'')}" placeholder="Optional field notes"></label>
        </div>
        <div class="toolbar review-actions">
          <button type="button" class="primary" data-draft-action="confirm" ${isUnknown?'disabled':''}>Confirm to Atlas</button>
          <button type="button" data-draft-action="redraw">Redraw region</button>
          <button type="button" data-draft-action="dismiss">Dismiss</button>
        </div>
      </div>
    </article>`;
  }).join('');
  return `<section id="lifeos-proposals" class="review-queue draft-proposals" aria-labelledby="draft-proposals-title">
    <h3 id="draft-proposals-title">Proposed catches (${drafts.length})</h3>
    <p class="muted">Edit a proposal, drag/resize its box, or confirm to save the single original photo once into your Atlas. Dismissing writes nothing.</p>
    <div class="toolbar draft-batch-bar">
      <button id="confirm-all-drafts" type="button" class="primary" ${readyCount?'':'disabled'}>Confirm ready (${readyCount})</button>
      <button id="clear-all-drafts" type="button">Clear proposals</button>
    </div>
    <div class="review-list">${cards}</div>
  </section>`;
}

function wireLifeOsPanelHandlers(){
  views.catch.querySelector('#confirm-ask-lifeos')?.addEventListener('click',confirmAskLifeOs);
  views.catch.querySelector('#cancel-ask-lifeos')?.addEventListener('click',()=>{
    if(!pendingImage)return;
    pendingImage.lifeosPanel=null;
    renderCatch();
  });
}

function syncConfirmAllDraftsButton(){
  const btn=views.catch.querySelector('#confirm-all-drafts');
  if(!btn)return;
  const readyCount=(pendingImage?.draftProposals||[]).filter(d=>d.cloudTypeId&&d.cloudTypeId!=='unknown').length;
  btn.disabled=!readyCount;
  btn.textContent=`Confirm ready (${readyCount})`;
}

async function confirmAllReadyDrafts(){
  if(!pendingImage)return;
  const ready=(pendingImage.draftProposals||[]).filter(d=>d.cloudTypeId&&d.cloudTypeId!=='unknown');
  if(!ready.length)return;
  const feedback=views.catch.querySelector('#upload-feedback');
  const location=views.catch.querySelector('#photo-location')?.value||pendingImage.gpsHint||'San Sebastián';
  const previousLibrary=library;
  const previousPhotoId=pendingImage.photoId;
  const batchBtn=views.catch.querySelector('#confirm-all-drafts');
  if(batchBtn){batchBtn.disabled=true;batchBtn.textContent='Saving…'}
  try{
    if(!pendingImage.photoId){
      const photo=makePhoto({location,observedAt:pendingImage.observedAt||new Date().toISOString(),imageRef:pendingImage.dataUrl,originalName:pendingImage.file?.name||pendingImage.name||'cloud.jpg',width:pendingImage.width,height:pendingImage.height,source:'upload'});
      library=addPhoto(library,photo);
      pendingImage.photoId=photo.id;
    }else if(location.trim()){
      library=updatePhoto(library,pendingImage.photoId,{location});
    }
    const existing=library.detections.filter(d=>d.photoId===pendingImage.photoId&&d.status!=='rejected');
    let savedCount=0;
    let skippedDupes=0;
    const confirmedIds=new Set();
    for(const draft of ready){
      if(isDuplicateDetection(draft.region,draft.cloudTypeId,existing)){
        skippedDupes++;
        confirmedIds.add(draft.id);
        continue;
      }
      const det=makeDetection({
        photoId:pendingImage.photoId,
        cloudTypeId:draft.cloudTypeId,
        confidence:draft.confidence,
        region:draft.region,
        notes:draft.notes||'',
        status:'confirmed',
        source:draft.source||'lifeos-vision',
        explanation:draft.rationale||'',
        alternatives:draft.alternatives||[],
        visionRequestId:draft.visionRequestId||'',
      });
      library=addDetection(library,det);
      existing.push(det);
      confirmedIds.add(draft.id);
      savedCount++;
    }
    await storage.saveLibrary(library);
    void maybeAutoSyncDrive();
    pendingImage.draftProposals=(pendingImage.draftProposals||[]).filter(d=>!confirmedIds.has(d.id));
    if(confirmedIds.has(editingDraftProposalId))editingDraftProposalId=null;
    syncPreviewDetections();
    refreshLifeOsCatchSections();
    if(feedback){
      const dupNote=skippedDupes?` (${skippedDupes} duplicate${skippedDupes===1?'':'s'} skipped)`:'';
      feedback.innerHTML=`<div class="feedback"><strong>Confirmed ${savedCount} cloud${savedCount===1?'':'s'}!</strong> Stored under one original photo in your Atlas${escapeHtml(dupNote)}. <div class="toolbar"><button id="open-atlas-after-confirm" class="primary" type="button">Open Atlas</button></div></div>`;
      feedback.querySelector('#open-atlas-after-confirm')?.addEventListener('click',()=>showView('atlas'));
    }
  }catch(error){
    library=previousLibrary;
    pendingImage.photoId=previousPhotoId;
    refreshLifeOsCatchSections();
    if(feedback)feedback.innerHTML=`<div class="feedback error"><strong>Could not confirm proposals.</strong> ${escapeHtml(error instanceof Error?error.message:'Please try again.')}</div>`;
  }
}

function wireDraftProposalHandlers(){
  views.catch.querySelector('#confirm-all-drafts')?.addEventListener('click',confirmAllReadyDrafts);
  views.catch.querySelector('#clear-all-drafts')?.addEventListener('click',()=>{
    if(!pendingImage)return;
    pendingImage.draftProposals=[];
    editingDraftProposalId=null;
    syncPreviewDetections();
    refreshLifeOsCatchSections();
    const feedback=views.catch.querySelector('#upload-feedback');
    if(feedback)feedback.innerHTML='<div class="feedback">Cleared proposed catches. Nothing was written to your Atlas or Drive.</div>';
  });
  views.catch.querySelectorAll('.draft-proposal-card').forEach(card=>{
    const id=card.dataset.draftId;
    const select=card.querySelector('.draft-type');
    const confirmBtn=card.querySelector('[data-draft-action="confirm"]');
    const syncConfirmDisabled=()=>{if(confirmBtn)confirmBtn.disabled=!select?.value;syncConfirmAllDraftsButton()};
    select?.addEventListener('change',()=>{
      const item=pendingImage?.draftProposals?.find(d=>d.id===id);
      if(item)item.cloudTypeId=select.value||'unknown';
      syncConfirmDisabled();
    });
    syncConfirmDisabled();
    card.querySelectorAll('[data-draft-alt-genus]').forEach(btn=>btn.addEventListener('click',()=>{
      if(!select)return;
      select.value=btn.dataset.draftAltGenus;
      const item=pendingImage?.draftProposals?.find(d=>d.id===id);
      if(item)item.cloudTypeId=select.value;
      syncConfirmDisabled();
    }));
    card.querySelector('.draft-conf')?.addEventListener('input',ev=>{
      const item=pendingImage?.draftProposals?.find(d=>d.id===id);
      const val=ev.target.value;
      if(item&&val!=='')item.confidence=Math.max(0,Math.min(100,Number(val)))/100;
    });
    card.querySelector('.draft-notes')?.addEventListener('input',ev=>{
      const item=pendingImage?.draftProposals?.find(d=>d.id===id);
      if(item)item.notes=ev.target.value;
    });
    card.querySelector('[data-draft-action="redraw"]')?.addEventListener('click',()=>{
      editingDetectionId=null;
      editingDraftProposalId=id;
      renderCatch();
    });
    card.querySelector('[data-draft-action="dismiss"]')?.addEventListener('click',()=>{
      if(!pendingImage)return;
      pendingImage.draftProposals=(pendingImage.draftProposals||[]).filter(d=>d.id!==id);
      if(editingDraftProposalId===id)editingDraftProposalId=null;
      const feedback=views.catch.querySelector('#upload-feedback');
      if(feedback)feedback.innerHTML='<div class="feedback">Proposal dismissed. Nothing was written to your Atlas or Drive.</div>';
      syncPreviewDetections();
      refreshLifeOsCatchSections();
    });
    confirmBtn?.addEventListener('click',async()=>{
      if(!pendingImage||!select?.value)return;
      const draft=(pendingImage.draftProposals||[]).find(d=>d.id===id);
      if(!draft)return;
      const confVal=card.querySelector('.draft-conf')?.value;
      const confidence=confVal===''||confVal==null?draft.confidence:Math.max(0,Math.min(100,Number(confVal)))/100;
      const notes=card.querySelector('.draft-notes')?.value??draft.notes??'';
      const location=views.catch.querySelector('#photo-location')?.value||pendingImage.gpsHint||'San Sebastián';
      const previousLibrary=library;
      const previousPhotoId=pendingImage.photoId;
      confirmBtn.disabled=true;
      confirmBtn.textContent='Saving…';
      try{
        if(!pendingImage.photoId){
          const photo=makePhoto({location,observedAt:pendingImage.observedAt||new Date().toISOString(),imageRef:pendingImage.dataUrl,originalName:pendingImage.file?.name||pendingImage.name||'cloud.jpg',width:pendingImage.width,height:pendingImage.height,source:'upload'});
          library=addPhoto(library,photo);
          pendingImage.photoId=photo.id;
        }else if(location.trim()){
          library=updatePhoto(library,pendingImage.photoId,{location});
        }
        const det=makeDetection({
          photoId:pendingImage.photoId,
          cloudTypeId:select.value,
          confidence,
          region:draft.region,
          notes,
          status:'confirmed',
          source:draft.source||'lifeos-vision',
          explanation:draft.rationale||'',
          alternatives:draft.alternatives||[],
          visionRequestId:draft.visionRequestId||'',
        });
        library=addDetection(library,det);
        await storage.saveLibrary(library);
        void maybeAutoSyncDrive();
        pendingImage.draftProposals=(pendingImage.draftProposals||[]).filter(d=>d.id!==id);
        if(editingDraftProposalId===id)editingDraftProposalId=null;
        syncPreviewDetections();
        refreshLifeOsCatchSections();
        const feedback=views.catch.querySelector('#upload-feedback');
        if(feedback){
          feedback.innerHTML=`<div class="feedback"><strong>Confirmed!</strong> ${escapeHtml(getCloudType(select.value)?.name||select.value)} saved to your Atlas. <div class="toolbar"><button id="open-atlas-after-confirm" class="primary" type="button">Open Atlas</button></div></div>`;
          feedback.querySelector('#open-atlas-after-confirm')?.addEventListener('click',()=>showView('atlas'));
        }
      }catch(error){
        library=previousLibrary;
        pendingImage.photoId=previousPhotoId;
        confirmBtn.disabled=false;
        confirmBtn.textContent='Confirm to Atlas';
        const feedback=views.catch.querySelector('#upload-feedback');
        if(feedback)feedback.innerHTML=`<div class="feedback error"><strong>Could not save.</strong> ${escapeHtml(error instanceof Error?error.message:'Please try again.')}</div>`;
      }
    });
  });
}

function refreshLifeOsCatchSections(){
  const panelHost=views.catch.querySelector('#lifeos-panel-host');
  if(panelHost){
    panelHost.innerHTML=renderLifeOsPanel();
    wireLifeOsPanelHandlers();
  }
  const proposalsHost=views.catch.querySelector('#lifeos-proposals-host');
  if(proposalsHost){
    proposalsHost.innerHTML=renderDraftProposals();
    wireDraftProposalHandlers();
  }
  const askBtn=views.catch.querySelector('#ask-lifeos');
  if(askBtn&&pendingImage){
    askBtn.disabled=Boolean(pendingImage.visionBusy);
    askBtn.textContent=pendingImage.visionBusy?'Asking LifeOS…':'Ask LifeOS';
  }
  const findOfflineBtn=views.catch.querySelector('#find-clouds-offline');
  if(findOfflineBtn&&pendingImage){
    findOfflineBtn.disabled=Boolean(pendingImage.offlineBusy||pendingImage.localAutoCropEnabled===false);
    findOfflineBtn.textContent=pendingImage.offlineBusy?'Finding clouds…':'Find clouds (Offline)';
  }
  const offlineHost=views.catch.querySelector('#offline-crop-result');
  if(offlineHost){
    offlineHost.innerHTML=renderOfflineCropResult();
    wireOfflineCropResult();
  }
}

function renderCatch(){
  const existingJson=escapeHtml(JSON.stringify(existingDetectionsPayload(pendingImage?.photoId)));
  const editingDet=editingDetectionId?library.detections.find(d=>d.id===editingDetectionId):null;
  const editingDraft=editingDraftProposalId?(pendingImage?.draftProposals||[]).find(d=>d.id===editingDraftProposalId):null;
  const activeEdit=editingDet||editingDraft;
  const editNotice=editingDet
    ?`<div class="feedback"><strong>Editing region:</strong> ${escapeHtml(editingDet.cloudTypeId==='unknown'?'Unknown cloud':(getCloudType(editingDet.cloudTypeId)?.name||editingDet.cloudTypeId))} (${escapeHtml(editingDet.status)}). Drag inside to move, corners to resize, or drag elsewhere to redraw. <button id="cancel-edit-region" type="button">Cancel edit</button></div>`
    :(editingDraft?`<div class="feedback"><strong>Editing proposed region:</strong> ${escapeHtml(editingDraft.cloudTypeId==='unknown'?'Unknown cloud':(getCloudType(editingDraft.cloudTypeId)?.name||editingDraft.cloudTypeId))} (draft). Drag inside to move, corners to resize, or drag elsewhere to redraw. <button id="cancel-edit-region" type="button">Cancel edit</button></div>`:'');
  const exifNote=pendingImage?.exifSummary?`<p class="muted exif-hint">${escapeHtml(pendingImage.exifSummary)}</p>`:'';
  const findOfflineBtn=pendingImage?`<button id="find-clouds-offline" type="button" ${pendingImage.offlineBusy?'disabled':''}>${pendingImage.offlineBusy?'Finding clouds…':'Find clouds (Offline)'}</button>`:'';
  const askBtn=pendingImage?`<button id="ask-lifeos" type="button" ${pendingImage.visionBusy?'disabled':''}>${pendingImage.visionBusy?'Asking LifeOS…':'Ask LifeOS'}</button>`:'';
  views.catch.innerHTML=`<div class="panel"><p class="eyebrow">Real sky</p><h2>Catch clouds from a photo</h2><p>Take a photo or choose one, drag over a cloud region, classify locally with <strong>Classify crop (Offline)</strong> or save manually — free and on-device. Use <strong>Find clouds (Offline)</strong> to propose multiple regions in one photo. LifeOS owners can also tap <strong>Ask LifeOS</strong> for separately billed suggestions.</p><div class="toolbar catch-upload-bar"><label class="button primary file-label">Take photo<input id="photo-camera" type="file" accept="image/*" capture="environment"></label><label class="button file-label">Choose photo<input id="photo-file" type="file" accept="image/*"></label>${findOfflineBtn}${askBtn}</div><div id="lifeos-panel-host">${renderLifeOsPanel()}</div>${editNotice}<div class="upload-grid"><div>${exifNote}<div id="photo-preview">${pendingImage?`<img class="photo-preview" src="${escapeHtml(pendingImage.dataUrl)}" alt="Uploaded cloud photo" decoding="async" data-existing-detections="${existingJson}" data-editing-id="${escapeHtml(editingDetectionId||editingDraftProposalId||'')}">`:'<p class="muted">No photo selected.</p>'}</div></div><div>${pendingImage?detectionForm(activeEdit):''}</div></div><div id="lifeos-proposals-host">${renderDraftProposals()}</div><div id="upload-feedback" role="status" aria-live="polite"></div></div>`;
  views.catch.querySelector('#photo-camera')?.addEventListener('change',loadPhoto);
  views.catch.querySelector('#photo-file')?.addEventListener('change',loadPhoto);
  views.catch.querySelector('#find-clouds-offline')?.addEventListener('click',runFindCloudsOffline);
  views.catch.querySelector('#ask-lifeos')?.addEventListener('click',openAskLifeOs);
  views.catch.querySelector('#classify-crop-offline')?.addEventListener('click',runClassifyCropOffline);
  views.catch.querySelector('#queue-crop-btn')?.addEventListener('click',queueCurrentCropAsDraft);
  views.catch.querySelector('#save-detection')?.addEventListener('click',saveRealDetection);
  views.catch.querySelector('#cancel-edit-region')?.addEventListener('click',()=>{editingDetectionId=null;editingDraftProposalId=null;renderCatch()});
  wireOfflineCropResult();
  wireLifeOsPanelHandlers();
  wireDraftProposalHandlers();
}

function detectionForm(editingDet=null){
  const activePhoto=pendingImage?.photoId?library.photos.find(p=>p.id===pendingImage.photoId):null;
  const loc=activePhoto?.location||pendingImage?.gpsHint||'San Sebastián';
  const selectedType=editingDet?.cloudTypeId||'';
  const conf=editingDet?.confidence!=null?Math.round(editingDet.confidence*100):90;
  const r=editingDet?regionBounds(editingDet.region):{x:0,y:0,width:0,height:0};
  const pctVal=n=>Math.round((Number(n)||0)*1000)/10;
  const hasBox=r.width>0&&r.height>0;
  const btnText=editingDet?'Update region':'Select a cloud region first';
  return `<label>Location<br><input id="photo-location" type="text" value="${escapeHtml(loc)}"></label><div class="toolbar offline-crop-actions"><button id="classify-crop-offline" type="button" ${hasBox?'':'disabled'}>Classify crop (Offline)</button></div><div id="offline-crop-result" aria-live="polite">${renderOfflineCropResult()}</div><label>Cloud type<br><select id="det-type"><option value="" ${selectedType?'':'selected'}>Choose cloud type</option>${LEVEL_ONE.map(c=>`<option value="${c.id}" ${selectedType===c.id?'selected':''}>${c.name}</option>`).join('')}</select></label><label>Confidence (0–100%)<br><input id="det-confidence" type="number" min="0" max="100" value="${conf}"></label><label>Notes<br><input id="det-notes" type="text" value="${escapeHtml(editingDet?.notes||'')}" placeholder="Sky context or altitude notes"></label><fieldset><legend>Crop region (% of photo)</legend><div class="region-grid"><label>Left<input id="det-x" type="number" min="0" max="100" value="${pctVal(r.x)}"></label><label>Top<input id="det-y" type="number" min="0" max="100" value="${pctVal(r.y)}"></label><label>Width<input id="det-w" type="number" min="0" max="100" value="${pctVal(r.width)}"></label><label>Height<input id="det-h" type="number" min="0" max="100" value="${pctVal(r.height)}"></label></div></fieldset><div class="toolbar"><button id="save-detection" class="primary">${btnText}</button><button id="queue-crop-btn" type="button" ${hasBox?'':'disabled'}>Add to multi-cloud list</button></div><p class="muted">After saving, drag another region on this same image to add another cloud.</p>`;
}

async function loadPhoto(e){
  const file=e.target.files?.[0];
  if(!file)return;
  const [dataUrl,buf]=await Promise.all([fileDataUrl(file),file.arrayBuffer().catch(()=>null)]);
  const [size,exif]=[await imageSize(dataUrl),buf?parseExifMetadata(buf):{}];
  const exifParts=[];
  if(exif.observedAt)exifParts.push(`Captured ${exif.observedAt.slice(0,16).replace('T',' ')} UTC`);
  if(exif.gps)exifParts.push(`GPS ${exif.gps.lat}, ${exif.gps.lon}`);
  editingDetectionId=null;
  editingDraftProposalId=null;
  pendingImage={file,name:file.name||'cloud.jpg',dataUrl,...size,photoId:null,observedAt:exif.observedAt||new Date().toISOString(),orientation:exif.orientation||1,gpsHint:exif.gps?`${exif.gps.lat}, ${exif.gps.lon}`:'',exifSummary:exifParts.join(' · '),visionBusy:false,offlineBusy:false,offlineCropResult:null,localAutoCropEnabled:true,lastPreparedVision:null,lifeosPanel:null,draftProposals:[]};
  renderCatch();
}

function readCurrentRegionFromForm(){
  const pct=id=>Math.max(0,Math.min(100,Number(views.catch.querySelector(id)?.value||0)))/100;
  const region={type:'rect',x:pct('#det-x'),y:pct('#det-y'),width:pct('#det-w'),height:pct('#det-h')};
  if(region.width<0.025||region.height<0.025)return null;
  return region;
}

async function runClassifyCropOffline(){
  if(!pendingImage||pendingImage.offlineBusy)return;
  const region=readCurrentRegionFromForm();
  const feedback=views.catch.querySelector('#upload-feedback');
  if(!region){
    if(feedback)feedback.innerHTML='<div class="feedback">Drag a box over a cloud first, then tap <strong>Classify crop (Offline)</strong>.</div>';
    return;
  }
  const current=pendingImage;
  current.offlineBusy=true;
  const btn=views.catch.querySelector('#classify-crop-offline');
  if(btn){btn.disabled=true;btn.textContent='Classifying…'}
  try{
    const result=await classifySelectedCropOffline(current.dataUrl,region,{orientation:current.orientation||1});
    if(pendingImage!==current)return;
    current.offlineCropResult=result;
    const select=views.catch.querySelector('#det-type');
    const confInput=views.catch.querySelector('#det-confidence');
    if(result.status==='suggested'&&select){
      select.value=result.cloudTypeId;
      if(confInput&&result.confidence!=null)confInput.value=String(Math.round(result.confidence*100));
      select.dispatchEvent(new Event('change'));
    }else if(select&&!editingDetectionId&&!editingDraftProposalId){
      select.value='';
      select.dispatchEvent(new Event('change'));
    }
    refreshLifeOsCatchSections();
  }catch(error){
    if(feedback)feedback.innerHTML=`<div class="feedback error"><strong>Offline check unavailable.</strong> ${escapeHtml(error instanceof Error?error.message:'Manual classification still works.')}</div>`;
  }finally{
    current.offlineBusy=false;
    if(btn){btn.disabled=!readCurrentRegionFromForm();btn.textContent='Classify crop (Offline)'}
  }
}

async function runFindCloudsOffline(){
  if(!pendingImage||pendingImage.offlineBusy)return;
  const current=pendingImage;
  const feedback=views.catch.querySelector('#upload-feedback');
  current.offlineBusy=true;
  refreshLifeOsCatchSections();
  try{
    const result=await proposeCloudsOffline(current.dataUrl,{orientation:current.orientation||1});
    if(pendingImage!==current)return;
    if(!result.proposals?.length){
      if(feedback)feedback.innerHTML=`<div class="feedback"><strong>${escapeHtml(result.skySummary||'No distinct clouds found locally.')}</strong> Drag a crop manually if you spot one. Zero network requests were made.</div>`;
      return;
    }
    current.draftProposals=current.draftProposals||[];
    const savedOnPhoto=current.photoId?library.detections.filter(d=>d.photoId===current.photoId&&d.status!=='rejected'):[];
    let addedCount=0;
    let skippedDupes=0;
    for(const prop of result.proposals){
      const existingAll=[...savedOnPhoto,...current.draftProposals];
      if(isDuplicateDetection(prop.region,prop.cloudTypeId,existingAll)){
        skippedDupes++;
        continue;
      }
      current.draftProposals.push({
        id:`draft-${draftProposalSeq++}`,
        cloudTypeId:prop.cloudTypeId,
        confidence:prop.confidence,
        region:prop.region,
        alternatives:prop.alternatives||[],
        rationale:prop.rationale||'',
        notes:'',
        source:'offline-local',
      });
      addedCount++;
    }
    syncPreviewDetections();
    const dupNote=skippedDupes?` (${skippedDupes} duplicate${skippedDupes===1?'':'s'} skipped)`:'';
    if(feedback){
      feedback.innerHTML=`<div class="feedback"><strong>${addedCount} offline proposal${addedCount===1?'':'s'}${escapeHtml(dupNote)}:</strong> ${escapeHtml(result.skySummary)} (${Math.round(result.inferenceMs||0)} ms · zero upload). Review boxes below — nothing saved to Atlas yet.</div>`;
    }
  }catch(error){
    if(feedback)feedback.innerHTML=`<div class="feedback error"><strong>Local detection failed.</strong> ${escapeHtml(error instanceof Error?error.message:'Drag clouds manually instead.')}</div>`;
  }finally{
    current.offlineBusy=false;
    if(pendingImage===current)refreshLifeOsCatchSections();
  }
}

function queueCurrentCropAsDraft(){
  if(!pendingImage)return;
  const region=readCurrentRegionFromForm();
  const feedback=views.catch.querySelector('#upload-feedback');
  if(!region){
    if(feedback)feedback.innerHTML='<div class="feedback">Drag a box over a cloud first before adding it to the multi-cloud list.</div>';
    return;
  }
  const selectVal=views.catch.querySelector('#det-type')?.value||'';
  const confInput=views.catch.querySelector('#det-confidence')?.value;
  const notes=views.catch.querySelector('#det-notes')?.value||'';
  const offlineRes=pendingImage.offlineCropResult;
  const cloudTypeId=selectVal||(offlineRes?.status==='suggested'?offlineRes.cloudTypeId:'unknown');
  const confidence=confInput===''||confInput==null?(offlineRes?.confidence??0.8):Math.max(0,Math.min(100,Number(confInput)))/100;

  pendingImage.draftProposals=pendingImage.draftProposals||[];
  const savedOnPhoto=pendingImage.photoId?library.detections.filter(d=>d.photoId===pendingImage.photoId&&d.status!=='rejected'):[];
  if(isDuplicateDetection(region,cloudTypeId,[...savedOnPhoto,...pendingImage.draftProposals])){
    if(feedback)feedback.innerHTML='<div class="feedback">A very similar box already exists on this photo — adjust or select the existing box to refine it.</div>';
    return;
  }

  pendingImage.draftProposals.push({
    id:`draft-${draftProposalSeq++}`,
    cloudTypeId,
    confidence,
    region,
    alternatives:offlineRes?.alternatives||[],
    rationale:offlineRes?.rationale||'',
    notes,
    source:offlineRes?.status==='suggested'?'offline-local':'manual-crop',
  });
  pendingImage.offlineCropResult=null;
  editingDraftProposalId=null;
  editingDetectionId=null;
  if(views.catch.querySelector('#det-type'))views.catch.querySelector('#det-type').value='';
  if(views.catch.querySelector('#det-notes'))views.catch.querySelector('#det-notes').value='';
  window.dispatchEvent(new CustomEvent('cloud-catcher-clear-selection',{detail:{message:'Added to multi-cloud list. Drag over another cloud or confirm ready proposals below.'}}));
  syncPreviewDetections();
  refreshLifeOsCatchSections();
  if(feedback)feedback.innerHTML=`<div class="feedback">Added to multi-cloud list (${pendingImage.draftProposals.length} pending). Nothing saved to Atlas yet.</div>`;
}

async function openAskLifeOs(){
  if(!pendingImage||pendingImage.visionBusy)return;
  const current=pendingImage;
  current.lifeosPanel={status:'loading'};
  refreshLifeOsCatchSections();
  try{
    const data=await fetchLifeOsVisionStatus({endpoint:visionConfig.endpoint});
    if(pendingImage!==current)return;
    current.lifeosPanel={status:'ready',data};
    refreshLifeOsCatchSections();
  }catch(error){
    if(pendingImage!==current)return;
    current.lifeosPanel={
      status:'error',
      error:{
        code:error?.code||'unavailable',
        status:error?.status||0,
        message:error instanceof Error?error.message:'Ask LifeOS is unavailable right now.',
      },
    };
    refreshLifeOsCatchSections();
  }
}

async function confirmAskLifeOs(){
  if(!pendingImage||pendingImage.visionBusy)return;
  const feedback=views.catch.querySelector('#upload-feedback');
  const current=pendingImage;

  if(typeof navigator!=='undefined'&&navigator.onLine===false){
    if(feedback)feedback.innerHTML='<div class="feedback"><strong>You are offline.</strong> Ask LifeOS needs a connection. You can still drag a region and classify manually.</div>';
    return;
  }

  current.visionBusy=true;
  refreshLifeOsCatchSections();
  if(feedback)feedback.innerHTML='<div class="feedback"><strong>Preparing resized copy…</strong> Removing EXIF and GPS metadata locally before sending to LifeOS.</div>';

  try{
    const prepared=current.lastPreparedVision||await prepareVisionImage(current.file||current.dataUrl,{orientation:current.orientation||1});
    current.lastPreparedVision=prepared;
    if(pendingImage!==current)return;
    if(feedback)feedback.innerHTML=`<div class="feedback"><strong>Asking LifeOS…</strong> Sending ${escapeHtml(formatBytes(prepared.bytesSent))} EXIF-stripped copy (original stays local; nothing saved to Atlas or Drive yet).</div>`;

    const result=await requestCloudSuggestions(prepared,{endpoint:visionConfig.endpoint,optInConfirmed:true});
    if(pendingImage!==current)return;

    if(!result.suggestions.length){
      if(feedback)feedback.innerHTML=`<div class="feedback"><strong>No clear clouds suggested.</strong> ${escapeHtml(result.skySummary||'You can still drag a region manually.')}</div>`;
      return;
    }

    current.draftProposals=current.draftProposals||[];
    let addedCount=0;
    const names=[];
    for(let i=0;i<result.suggestions.length;i++){
      const s=result.suggestions[i];
      const alreadyExists=current.draftProposals.some(d=>d.visionRequestId===result.requestId&&d.region?.x===s.region.x&&d.region?.y===s.region.y&&d.region?.width===s.region.width&&d.region?.height===s.region.height);
      if(!alreadyExists){
        current.draftProposals.push({
          id:`draft-${draftProposalSeq++}`,
          cloudTypeId:s.cloudTypeId,
          confidence:s.confidence,
          region:s.region,
          alternatives:s.alternatives||[],
          rationale:s.rationale||'',
          notes:'',
          visionRequestId:result.requestId,
        });
        addedCount++;
      }
      names.push(s.cloudTypeId==='unknown'?'Unknown':(getCloudType(s.cloudTypeId)?.name||s.cloudTypeId));
    }

    syncPreviewDetections();
    const kbLabel=formatBytes(result.usage?.bytesSent||prepared.bytesSent||0);
    const dedupeNote=addedCount===0?' (already shown — retry deduplicated)':'';
    if(feedback){
      feedback.innerHTML=`<div class="feedback vision-feedback"><strong>${result.suggestions.length} editable proposal${result.suggestions.length===1?'':'s'}${dedupeNote}:</strong> ${escapeHtml(names.join(', '))}. Sent ${escapeHtml(kbLabel)} with EXIF/GPS stripped. Nothing has been written to your Atlas or Drive yet.</div>`;
    }
  }catch(error){
    if(feedback){
      const canRetry=error?.status!==401&&error?.status!==403&&error?.status!==410;
      const retryHtml=canRetry?'<div class="toolbar"><button id="retry-ask-lifeos" type="button">Retry Ask LifeOS</button></div>':'';
      feedback.innerHTML=`<div class="feedback error vision-feedback"><strong>Suggestions unavailable.</strong> ${escapeHtml(error instanceof Error?error.message:'Manual classification still works.')}${retryHtml}</div>`;
      feedback.querySelector('#retry-ask-lifeos')?.addEventListener('click',confirmAskLifeOs);
    }
  }finally{
    current.visionBusy=false;
    if(pendingImage===current){
      refreshLifeOsCatchSections();
    }
  }
}

function regionBounds(region){return region.type==='polygon'?{x:Math.min(...region.points.map(p=>p[0])),y:Math.min(...region.points.map(p=>p[1])),width:Math.max(...region.points.map(p=>p[0]))-Math.min(...region.points.map(p=>p[0])),height:Math.max(...region.points.map(p=>p[1]))-Math.min(...region.points.map(p=>p[1]))}:region}
function detectionCrop(d,className=''){
  const photo=library.photos.find(value=>value.id===d.photoId);
  if(!photo?.imageRef)return d.snippetRef?`<img class="${className}" src="${escapeHtml(d.snippetRef)}" alt="Cloud crop" loading="lazy" decoding="async">`:`<div class="photo-thumb photo-placeholder ${className}" aria-label="Metadata-only observation">☁</div>`;
  const raw=regionBounds(d.region),b={...raw,width:Math.max(raw.width,.0001),height:Math.max(raw.height,.0001)},ratio=photo.width&&photo.height?(photo.width*b.width)/(photo.height*b.height):4/3;
  return `<div class="crop-frame ${className}" style="position:relative;display:block;width:100%;overflow:hidden;background:#edf5fa;aspect-ratio:${ratio}" data-crop="${escapeHtml(JSON.stringify(b))}"><img src="${escapeHtml(photo.imageRef)}" alt="Cloud crop" loading="lazy" decoding="async" style="position:absolute;max-width:none;object-fit:fill;width:${100/b.width}%;height:${100/b.height}%;left:${-100*b.x/b.width}%;top:${-100*b.y/b.height}%"></div>`;
}

async function saveRealDetection(){
  const save=views.catch.querySelector('#save-detection');
  const feedback=views.catch.querySelector('#upload-feedback');
  const location=views.catch.querySelector('#photo-location')?.value||'Unknown';
  const notes=views.catch.querySelector('#det-notes')?.value||'';
  const pct=id=>Math.max(0,Math.min(100,Number(views.catch.querySelector(id)?.value||0)))/100;
  const region={type:'rect',x:pct('#det-x'),y:pct('#det-y'),width:pct('#det-w'),height:pct('#det-h')};
  if(region.width<=0||region.height<=0)return;
  const cloudTypeId=views.catch.querySelector('#det-type').value;
  if(!cloudTypeId)return;
  const confidence=Number(views.catch.querySelector('#det-confidence').value)/100;
  save.disabled=true;save.textContent='Saving cloud…';
  feedback.innerHTML='<div class="feedback"><strong>Saving cloud…</strong> Keeping the photo in your private atlas.</div>';
  const previousLibrary=library,previousPhotoId=pendingImage.photoId,wasEditingId=editingDetectionId,wasEditingDraftId=editingDraftProposalId;
  try{
    if(!pendingImage?.photoId){
      const photo=makePhoto({location,observedAt:pendingImage.observedAt||new Date().toISOString(),imageRef:pendingImage.dataUrl,originalName:pendingImage.file?.name||pendingImage.name||'cloud.jpg',width:pendingImage.width,height:pendingImage.height,source:'upload'});
      library=addPhoto(library,photo);pendingImage.photoId=photo.id;
    }else if(location.trim()){
      library=updatePhoto(library,pendingImage.photoId,{location});
    }
    if(wasEditingId){
      library=updateDetection(library,wasEditingId,{cloudTypeId,confidence,region,notes,status:'confirmed'});
      editingDetectionId=null;
      feedback.innerHTML=`<div class="feedback"><strong>Updated!</strong> ${getCloudType(cloudTypeId).name} region updated and confirmed.</div>`;
    }else if(wasEditingDraftId){
      const draft=(pendingImage.draftProposals||[]).find(d=>d.id===wasEditingDraftId);
      const detection=makeDetection({photoId:pendingImage.photoId,cloudTypeId,confidence,region,notes,status:'confirmed',source:draft?.source||'lifeos-vision',explanation:draft?.rationale||'',alternatives:draft?.alternatives||[],visionRequestId:draft?.visionRequestId||''});
      library=addDetection(library,detection);
      pendingImage.draftProposals=(pendingImage.draftProposals||[]).filter(d=>d.id!==wasEditingDraftId);
      editingDraftProposalId=null;
      feedback.innerHTML=`<div class="feedback"><strong>Confirmed!</strong> ${getCloudType(detection.cloudTypeId).name} region saved to your Atlas.</div>`;
    }else{
      const detSource=pendingImage?.offlineCropResult?.status==='suggested'?'offline-local':'manual-upload';
      const detection=makeDetection({photoId:pendingImage.photoId,cloudTypeId,confidence,region,notes,status:'confirmed',source:detSource,explanation:pendingImage?.offlineCropResult?.rationale||'',alternatives:pendingImage?.offlineCropResult?.alternatives||[]});
      library=addDetection(library,detection);
      pendingImage.offlineCropResult=null;
      feedback.innerHTML=`<div class="feedback"><strong>Caught!</strong> ${getCloudType(detection.cloudTypeId).name} added. Drag another region on this photo to add another cloud.</div>`;
    }
    window.dispatchEvent(new CustomEvent('cloud-catcher-saved'));
    syncPreviewDetections();
    refreshLifeOsCatchSections();
    await storage.saveLibrary(library);
    void maybeAutoSyncDrive();
  }catch(error){
    library=previousLibrary;pendingImage.photoId=previousPhotoId;editingDetectionId=wasEditingId;editingDraftProposalId=wasEditingDraftId;
    save.disabled=false;save.textContent='Try saving again';
    feedback.innerHTML=`<div class="feedback error"><strong>Could not save.</strong> ${escapeHtml(error instanceof Error?error.message:'Please try again.')}</div>`;
  }
}

views.catch.addEventListener('cloud-catcher-select-detection',event=>{
  const detId=event.detail?.detectionId||'';
  if(!detId||!pendingImage)return;
  if((pendingImage.draftProposals||[]).some(d=>d.id===detId)){
    editingDetectionId=null;
    editingDraftProposalId=detId;
  }else{
    editingDraftProposalId=null;
    editingDetectionId=detId;
  }
  renderCatch();
});

views.catch.addEventListener('cloud-catcher-region-changed',event=>{
  const detId=event.detail?.detectionId||'';
  const region=event.detail?.region;
  if(!detId||!region||!pendingImage)return;
  const draft=(pendingImage.draftProposals||[]).find(d=>d.id===detId);
  if(draft){
    draft.region=region;
    syncPreviewDetections();
    refreshLifeOsCatchSections();
  }
});

window.addEventListener('cloud-catcher-selection-changed',event=>{
  const valid=Boolean(event?.detail?.valid);
  const classifyBtn=views.catch.querySelector('#classify-crop-offline');
  const queueBtn=views.catch.querySelector('#queue-crop-btn');
  if(classifyBtn&&!pendingImage?.offlineBusy)classifyBtn.disabled=!valid;
  if(queueBtn)queueBtn.disabled=!valid;
  if(!valid&&pendingImage?.offlineCropResult){
    pendingImage.offlineCropResult=null;
    const offlineHost=views.catch.querySelector('#offline-crop-result');
    if(offlineHost)offlineHost.innerHTML='';
  }
});

function renderReviewQueue(){
  const proposals=pendingProposals(library);
  if(!proposals.length)return '';
  const photos=new Map(library.photos.map(p=>[p.id,p]));
  const cards=proposals.map(d=>{
    const photo=photos.get(d.photoId);
    const confPct=d.confidence==null?'':Math.round(d.confidence*100);
    const alts=Array.isArray(d.alternatives)?d.alternatives:[];
    const isUnknown=d.cloudTypeId==='unknown';
    const hasOriginal=Boolean(photo?.imageRef);
    const thumbHtml=hasOriginal||d.snippetRef
      ?detectionCrop(d)
      :'<div class="photo-thumb photo-placeholder" aria-label="Metadata-only proposal">☁</div>';
    const unknownBadge=isUnknown?'<p class="unknown-badge">Unknown genus (needs classification)</p>':'';
    const placeholderOpt=isUnknown?'<option value="" selected>Choose cloud genus…</option>':'';
    return `<article class="review-card ${isUnknown?'is-unknown':''}" data-review-id="${escapeHtml(d.id)}">
      <div class="review-thumb" data-detection-id="${escapeHtml(d.id)}" role="button" tabindex="0">${thumbHtml}</div>
      <div class="review-body">
        <p class="cloud-code">${escapeHtml(photo?.location||'Unknown')} · ${escapeHtml((photo?.observedAt||'').slice(0,10))} · ${escapeHtml(d.source||'ai')}</p>
        ${unknownBadge}
        ${d.explanation?`<p class="review-explanation">${escapeHtml(d.explanation)}</p>`:''}
        ${alts.length?`<div class="review-alts"><span>Also check:</span> ${alts.map(a=>`<button type="button" class="pill-btn" data-alt-genus="${escapeHtml(a)}">${escapeHtml(getCloudType(a)?.name||a)}</button>`).join('')}</div>`:''}
        <div class="review-fields">
          <label>Genus <select class="review-type">${placeholderOpt}${LEVEL_ONE.map(c=>`<option value="${c.id}" ${c.id===d.cloudTypeId?'selected':''}>${c.name}</option>`).join('')}</select></label>
          <label>Confidence % <input class="review-conf" type="number" min="0" max="100" value="${confPct}"></label>
          <label>Notes <input class="review-notes" type="text" value="${escapeHtml(d.notes||'')}" placeholder="Optional field notes"></label>
        </div>
        <div class="toolbar review-actions">
          <button type="button" class="primary" data-review-action="confirm" ${isUnknown?'disabled':''}>Confirm</button>
          <button type="button" data-review-action="redraw" ${hasOriginal?'':'disabled'}>Redraw</button>
          <button type="button" data-review-action="reject">Reject</button>
        </div>
      </div>
    </article>`;
  }).join('');
  return `<section class="review-queue" aria-labelledby="review-queue-title"><h3 id="review-queue-title">Needs Review (${proposals.length})</h3><div class="review-list">${cards}</div></section>`;
}

function filteredJournalPhotos(){
  return library.photos.filter(photo=>{
    if(atlasFilters.location&&photo.location!==atlasFilters.location)return false;
    const activeDets=library.detections.filter(d=>d.photoId===photo.id&&d.status!=='rejected');
    if(atlasFilters.status==='confirmed'&&!activeDets.some(d=>d.status==='confirmed'))return false;
    if(atlasFilters.status==='proposed'&&!activeDets.some(d=>d.status==='proposed'))return false;
    if(atlasFilters.genus&&!activeDets.some(d=>d.cloudTypeId===atlasFilters.genus&&(atlasFilters.status==='all'||d.status===atlasFilters.status)))return false;
    return true;
  });
}

function renderDetectionThumb(d){const type=getCloudType(d.cloudTypeId);const label=d.cloudTypeId==='unknown'?'Unknown genus (needs classification)':(type?.name||d.cloudTypeId);return`<figure class="detection-thumb ${d.status==='proposed'?'proposed':''}" data-detection-id="${escapeHtml(d.id)}" role="button" tabindex="0" aria-label="Inspect ${escapeHtml(label)} detection">${detectionCrop(d)}<figcaption><strong>${escapeHtml(label)}</strong>${d.confidence==null?'':` · ${Math.round(d.confidence*100)}%`}${d.status==='proposed'?' · proposed':''}</figcaption></figure>`}
function renderPhotoJournal(){
  const photos=filteredJournalPhotos();
  if(!library.photos.length)return'<p>No photos stored yet.</p>';
  if(!photos.length)return'<p class="muted">No observations match the active filter.</p>';
  return`<div class="photo-grid">${photos.map(photo=>{const detections=library.detections.filter(d=>d.photoId===photo.id&&d.status!=='rejected');const name=photo.originalName||`Photo ${photo.id.slice(0,8)}`;return`<article class="photo-tile">${photo.imageRef?`<img class="photo-thumb" src="${photo.imageRef}" alt="${escapeHtml(name)}" loading="lazy" decoding="async">`:'<div class="photo-thumb photo-placeholder">☁</div>'}<div class="photo-meta"><strong class="photo-filename">${escapeHtml(name)}</strong><span>${escapeHtml(photo.location||'Unknown')}</span>${detections.length?`<div class="detection-thumbs">${detections.map(renderDetectionThumb).join('')}</div>`:'<p class="unclassified-note">No cloud regions identified yet.</p>'}</div></article>`}).join('')}</div>`;
}
function referenceArt(c){return`<div class="reference-photo-wrap"><img class="card-photo reference-photo" src="${c.referenceImage}" alt="Reference example of ${escapeHtml(c.name)}" loading="lazy" decoding="async"><span class="reference-badge">Example</span></div>`}

function renderAtlasFilters(){
  const locations=[...new Set(library.photos.map(p=>p.location).filter(Boolean))].sort();
  return `<div class="atlas-filters">
    <label>Status <select id="atlas-filter-status"><option value="all" ${atlasFilters.status==='all'?'selected':''}>All</option><option value="confirmed" ${atlasFilters.status==='confirmed'?'selected':''}>Confirmed</option><option value="proposed" ${atlasFilters.status==='proposed'?'selected':''}>Needs Review</option></select></label>
    <label>Genus <select id="atlas-filter-genus"><option value="">All genera</option>${LEVEL_ONE.map(c=>`<option value="${c.id}" ${atlasFilters.genus===c.id?'selected':''}>${c.name}</option>`).join('')}</select></label>
    <label>Location <select id="atlas-filter-location"><option value="">All locations</option>${locations.map(l=>`<option value="${escapeHtml(l)}" ${atlasFilters.location===l?'selected':''}>${escapeHtml(l)}</option>`).join('')}</select></label>
  </div>`;
}

function wireReviewQueueHandlers(){
  views.atlas.querySelectorAll('.review-card').forEach(card=>{
    const id=card.dataset.reviewId;
    const select=card.querySelector('.review-type');
    const confirmBtn=card.querySelector('[data-review-action="confirm"]');
    const syncConfirmDisabled=()=>{if(confirmBtn)confirmBtn.disabled=!select?.value};
    select?.addEventListener('change',syncConfirmDisabled);
    syncConfirmDisabled();
    card.querySelectorAll('[data-alt-genus]').forEach(btn=>btn.addEventListener('click',()=>{if(select){select.value=btn.dataset.altGenus;syncConfirmDisabled()}}));
    confirmBtn?.addEventListener('click',async()=>{
      if(!select?.value)return;
      const confVal=card.querySelector('.review-conf')?.value;
      const confidence=confVal===''||confVal==null?undefined:Number(confVal)/100;
      const notes=card.querySelector('.review-notes')?.value??'';
      library=updateDetection(library,id,{cloudTypeId:select.value,notes,status:'confirmed',...(confidence!==undefined?{confidence}:{})});
      await storage.saveLibrary(library);
      void maybeAutoSyncDrive();
      renderAtlas();
    });
    card.querySelector('[data-review-action="reject"]')?.addEventListener('click',async()=>{
      const notes=card.querySelector('.review-notes')?.value??'';
      library=updateDetection(library,id,{notes,status:'rejected'});
      await storage.saveLibrary(library);
      void maybeAutoSyncDrive();
      renderAtlas();
    });
    card.querySelector('[data-review-action="redraw"]')?.addEventListener('click',()=>{
      const det=library.detections.find(d=>d.id===id);
      if(det)openInCatchForEdit(det.photoId,det.id);
    });
  });
}

function renderAtlas(){
  const progress=levelProgress(library),locations=locationCollections(library),confirmed=library.detections.filter(d=>d.status==='confirmed'),visible=library.detections.filter(d=>d.status!=='rejected');
  const handoffMsg=atlasHandoffFeedback?`<div class="feedback">${escapeHtml(atlasHandoffFeedback)}</div>`:'';
  views.atlas.innerHTML=`<div class="panel"><p class="eyebrow">Cloud Atlas</p><h2>Level 1 collection</h2><div class="stats"><div class="stat"><strong>${progress.caught}/${progress.required}</strong>types caught</div><div class="stat"><strong>${progress.complete?'Complete':'In progress'}</strong>level status</div><div class="stat"><strong>${library.photos.length}</strong>photos</div><div class="stat"><strong>${confirmed.length}</strong>confirmed clouds</div></div><div class="toolbar"><button id="atlas-export-ai-summary" type="button">Export AI Summary JSON</button><button id="atlas-import-proposals" type="button">Import proposals</button></div><div id="atlas-handoff-feedback" role="status" aria-live="polite">${handoffMsg}</div>${renderReviewQueue()}<div class="grid">${LEVEL_ONE.map(c=>{const d=confirmed.find(x=>x.cloudTypeId===c.id)||visible.find(x=>x.cloudTypeId===c.id);return`<article class="cloud-card ${d?'':'reference-card'} ${d&&d.status!=='confirmed'?'proposed-card':''}" ${d?`data-detection-id="${escapeHtml(d.id)}"`:''}>${d?detectionCrop(d,'card-photo'):referenceArt(c)}<div class="cloud-copy"><p class="cloud-code">${c.code} · ${c.family}</p><h3>${c.name}</h3><p class="cloud-summary">${d?c.summary:c.clue}</p>${!d?'<p class="not-caught">Reference example — not your catch</p>':''}</div></article>`}).join('')}</div><h2>Photo journal</h2>${renderAtlasFilters()}${renderPhotoJournal()}<h2>Location cards</h2><div class="grid">${locations.map(p=>`<article class="cloud-card ${p.complete?'':'locked'}"><div class="cloud-copy"><p class="cloud-code">Level ${p.level}</p><h3>${escapeHtml(p.location)}</h3><p>${p.caught}/${p.required} cloud genera caught here</p></div></article>`).join('')}</div></div>`;
  wireReviewQueueHandlers();
  views.atlas.querySelector('#atlas-export-ai-summary')?.addEventListener('click',async()=>{
    const el=views.atlas.querySelector('#atlas-handoff-feedback');
    try{
      const summary=await shareOrDownloadAiSummary();
      atlasHandoffFeedback=`Exported metadata-only AI summary (${summary.level1.caught}/${summary.level1.required} confirmed, ${summary.needsReview.length} needs review, zero image data).`;
      if(el)el.innerHTML=`<div class="feedback">${escapeHtml(atlasHandoffFeedback)}</div>`;
    }catch(error){
      const message=error instanceof Error?error.message:'Could not export AI summary.';
      atlasHandoffFeedback='';
      if(el)el.innerHTML=`<div class="feedback error">${escapeHtml(message)}</div>`;
    }
  });
  views.atlas.querySelector('#atlas-import-proposals')?.addEventListener('click',()=>{
    showView('data');
    views.data.querySelector('#proposal-json-input')?.focus();
  });
  views.atlas.querySelector('#atlas-filter-status')?.addEventListener('change',e=>{atlasFilters.status=e.target.value;renderAtlas()});
  views.atlas.querySelector('#atlas-filter-genus')?.addEventListener('change',e=>{atlasFilters.genus=e.target.value;renderAtlas()});
  views.atlas.querySelector('#atlas-filter-location')?.addEventListener('change',e=>{atlasFilters.location=e.target.value;renderAtlas()});
}

async function shareOrDownloadAiSummary(){
  const summary=buildAiSummary(library);
  const filename=`cloud-catcher-ai-summary-${new Date().toISOString().slice(0,10)}.json`;
  const blob=buildAiSummaryBlob(library,{exportedAt:summary.exportedAt});
  const file=new File([blob],filename,{type:'application/json'});
  if(navigator.share&&navigator.canShare?.({files:[file]})){
    try{await navigator.share({files:[file],title:'Cloud Catcher AI Summary',text:'Metadata-only Cloud Catcher summary (zero image data or credentials).'});return summary}
    catch(error){if(error instanceof DOMException&&error.name==='AbortError')return summary}
  }
  downloadBlob(blob,filename);
  return summary;
}

async function importValidatedProposals(input){
  const validated=validateProposalImportPayload(input);
  const imported=await window.cloudCatcher.importCloudPhotos(validated.batch);
  return{...imported,stats:validated.stats};
}

async function shareOrDownloadArchive(){
  const filename=`cloud-catcher-${new Date().toISOString().slice(0,10)}.json`,blob=await storage.exportArchive(library);
  const file=new File([blob],filename,{type:'application/json'});
  if(navigator.share&&navigator.canShare?.({files:[file]})){
    try{await navigator.share({files:[file],title:'Cloud Catcher atlas',text:'Save or share your private Cloud Catcher backup.'});return}
    catch(error){if(error instanceof DOMException&&error.name==='AbortError')return}
  }
  downloadBlob(blob,filename);
}
function driveStatusLabel(status){
  const labels={
    local_only:'Local only',
    connected:'Connected',
    backing_up:'Backing up…',
    restoring:'Restoring…',
    syncing:'Syncing…',
    conflict:'Conflict needs review',
    offline:'Offline — local edits safe',
    auth_expired:'Reconnect required',
  };
  return labels[status]||status;
}

function renderDriveAlbumSection(){
  const confirmed=(library?.detections||[]).filter(d=>d.status==='confirmed');
  const photosById=new Map((library?.photos||[]).map(p=>[p.id,p]));
  const selectedSet=driveAlbumDraft.selectedIds
    ?new Set(driveAlbumDraft.selectedIds)
    :new Set(confirmed.slice(0,20).map(d=>d.id));
  const selectedDets=confirmed.filter(d=>selectedSet.has(d.id));
  const uniquePhotos=new Set(selectedDets.map(d=>d.photoId)).size;
  const feedbackHtml=driveAlbumDraft.feedback
    ?`<div class="feedback ${driveAlbumDraft.isError?'error':''}">${escapeHtml(driveAlbumDraft.feedback)}</div>`
    :'';
  const listHtml=confirmed.length
    ?`<div class="drive-album-list">${confirmed.map(d=>{
        const p=photosById.get(d.photoId);
        const name=getCloudType(d.cloudTypeId)?.name||d.cloudTypeId;
        const checked=selectedSet.has(d.id);
        return `<label class="drive-album-item"><input type="checkbox" class="drive-album-check" value="${escapeHtml(d.id)}" ${checked?'checked':''}><span><strong>${escapeHtml(name)}</strong> · ${escapeHtml(p?.location||'Unknown')} · ${escapeHtml((p?.observedAt||'').slice(0,10))}</span></label>`;
      }).join('')}</div>`
    :'<p class="muted">Confirm at least one cloud catch in your Atlas before creating a Drive album.</p>';
  const confirmBox=driveAlbumDraft.pendingConfirm
    ?`<div id="drive-album-confirm-box" class="drive-warning"><strong>Ready to export "${escapeHtml(driveAlbumDraft.name.trim())}"?</strong> This copies <b>${selectedDets.length}</b> confirmed catch${selectedDets.length===1?'':'es'} (${uniquePhotos} unique original photo${uniquePhotos===1?'':'s'}) plus <code>cloud-catcher-album.json</code> into a named subfolder inside your private Atlas folder. Your canonical atlas is not modified.<div class="toolbar"><button id="drive-create-album-confirm" type="button" class="primary" ${driveAlbumDraft.busy?'disabled':''}>${driveAlbumDraft.busy?'Exporting…':'Confirm & create Drive album'}</button><button id="drive-create-album-cancel" type="button">Cancel</button></div></div>`
    :'';
  return `<section id="drive-album-export" class="drive-album-panel" aria-labelledby="drive-album-title">
    <p class="eyebrow">Optional album export</p>
    <h4 id="drive-album-title">Create Drive album</h4>
    <p class="muted">Export selected confirmed catches into a named subfolder inside your private Drive Atlas folder. No background account-wide photo scan, no public links, and no changes to your canonical atlas.</p>
    <label>Album name<input id="drive-album-name" type="text" maxlength="80" value="${escapeHtml(driveAlbumDraft.name)}" placeholder="e.g. San Sebastián Spring Clouds"></label>
    ${listHtml}
    <div class="toolbar">
      <button id="drive-create-album-btn" type="button" ${confirmed.length?'':'disabled'}>Create Drive album</button>
    </div>
    ${confirmBox}
    <div id="drive-album-feedback" role="status" aria-live="polite">${feedbackHtml}</div>
  </section>`;
}

function renderDriveSection(){
  if(storageMode==='lifeos'){
    return `<section class="drive-panel" aria-labelledby="drive-title"><p class="eyebrow">Google Drive</p><h3 id="drive-title">Managed via LifeOS tailnet</h3><p class="muted">Drive folder sync is available in standalone browser mode. Your atlas currently uses your private LifeOS server as its single sync target so there are never two competing copies.</p></section>`;
  }
  const st=driveSync.getStatus();
  const badge=`<span class="drive-badge is-${escapeHtml(st.status)}">${escapeHtml(driveStatusLabel(st.status))}</span>`;
  const meteredNotice=st.metered?.metered?`<p class="drive-warning">Metered connection detected (${escapeHtml(st.metered.reason)}). Automatic uploads are paused; manual backup/sync remains available.</p>`:'';
  const errNotice=st.lastError?`<div class="feedback ${st.status==='conflict'?'':'error'}"><strong>${st.status==='conflict'?'Sync conflict:':'Drive status:'}</strong> ${escapeHtml(st.lastError)}</div>`:'';

  let metricsHtml='';
  if(st.lastMetrics){
    const m=st.lastMetrics;
    metricsHtml=`<div class="drive-metrics">
      <span>Manifest: <b>${formatBytes(m.manifestBytes||0)}</b></span>
      <span>Last uploaded: <b>${formatBytes(m.totalUploadedBytes||0)}</b></span>
      <span>Originals skipped: <b>${m.originalsSkippedCount||0}</b></span>
      <span>Saved vs snapshot: <b>${formatBytes(m.bytesSavedVsSnapshot||0)}</b></span>
      <span>Revision: <b>#${m.revision||0}</b></span>
    </div>`;
  }

  let conflictsHtml='';
  if(st.pendingConflicts?.length){
    const fmtRegion=r=>r?.type==='rect'?`${Math.round(r.x*100)}%,${Math.round(r.y*100)}% (${Math.round(r.width*100)}×${Math.round(r.height*100)}%)`:'region';
    const nameOf=id=>id==='unknown'?'Unknown':(getCloudType(id)?.name||id);
    conflictsHtml=`<section class="drive-conflicts" aria-labelledby="drive-conflicts-title">
      <h4 id="drive-conflicts-title">Concurrent edit conflicts (${st.pendingConflicts.length})</h4>
      <p class="muted">No edits were overwritten. Choose how to resolve each conflicting detection (the original photo is never duplicated):</p>
      ${st.pendingConflicts.map(c=>`<article class="drive-conflict-card" data-conflict-id="${escapeHtml(c.id)}">
        <div class="drive-conflict-compare">
          <div><strong>This browser</strong><br>${escapeHtml(nameOf(c.local.cloudTypeId))} · ${escapeHtml(c.local.status)} · ${escapeHtml(fmtRegion(c.local.region))}${c.local.notes?`<br><span class="muted">${escapeHtml(c.local.notes)}</span>`:''}</div>
          <div><strong>Google Drive</strong><br>${escapeHtml(nameOf(c.remote.cloudTypeId))} · ${escapeHtml(c.remote.status)} · ${escapeHtml(fmtRegion(c.remote.region))}${c.remote.notes?`<br><span class="muted">${escapeHtml(c.remote.notes)}</span>`:''}</div>
        </div>
        <div class="toolbar">
          <button type="button" data-resolve-choice="local">Keep local</button>
          <button type="button" data-resolve-choice="remote">Use Drive</button>
          <button type="button" class="primary" data-resolve-choice="keep-both">Keep both</button>
        </div>
      </article>`).join('')}
    </section>`;
  }

  if(!st.connected){
    return `<section class="drive-panel" aria-labelledby="drive-title">
      <div class="drive-head"><div><p class="eyebrow">Optional backup & sync</p><h3 id="drive-title">Private Google Drive folder</h3></div>${badge}</div>
      <p class="muted">Local-only by default. <strong>One private Drive-backed atlas is supported per connected folder.</strong> Connect a private visible Google Drive folder using least-privilege <code>drive.file</code> consent (${escapeHtml(DRIVE_SCOPE)}). Originals upload once as immutable files alongside a small manifest JSON. Export/Import always remains available without OAuth.</p>
      <div class="drive-connect-grid">
        <label>Google OAuth Client ID<input id="drive-client-id" type="text" value="${escapeHtml(st.clientId||'')}" placeholder="Optional — required for browser OAuth"></label>
        <label>Existing Drive Folder ID<input id="drive-folder-id" type="text" placeholder="Leave blank to create 'Cloud Catcher Atlas'"></label>
      </div>
      <div class="toolbar">
        <button id="drive-connect" type="button" class="primary">Connect Google Drive</button>
      </div>
      <div id="drive-feedback" role="status" aria-live="polite"></div>
      ${errNotice}
    </section>`;
  }

  const syncLine=st.lastSyncedAt?`Last synced ${escapeHtml(st.lastSyncedAt.slice(0,19).replace('T',' '))} UTC`:'Not synced yet';
  return `<section class="drive-panel" aria-labelledby="drive-title">
    <div class="drive-head"><div><p class="eyebrow">Optional backup & sync</p><h3 id="drive-title">${escapeHtml(st.folderName||'Cloud Catcher Atlas')}</h3><p class="muted">One private Drive-backed atlas is supported per connected folder · Folder ID: <code>${escapeHtml(st.folderId||'')}</code> · ${syncLine}</p></div>${badge}</div>
    ${meteredNotice}
    ${metricsHtml}
    <div class="toolbar">
      ${st.status==='auth_expired'?'<button id="drive-reconnect" type="button" class="primary">Reconnect Google Drive</button>':''}
      <button id="drive-backup" type="button">Back up to Drive</button>
      <button id="drive-restore" type="button">Restore from Drive</button>
      <button id="drive-sync" type="button" class="primary">Sync now</button>
      <button id="drive-disconnect" type="button">Disconnect Drive</button>
    </div>
    <label class="drive-toggle"><input id="drive-auto-sync" type="checkbox" ${st.autoSync?'checked':''}> Auto-sync after changes (paused on cellular/metered connections)</label>
    <div id="drive-feedback" role="status" aria-live="polite"></div>
    ${errNotice}
    ${conflictsHtml}
    ${renderDriveAlbumSection()}
  </section>`;
}

function wireDriveSection(){
  if(!driveSync)return;
  const feedback=views.data.querySelector('#drive-feedback');
  const setMsg=(text,isError=false)=>{
    if(!feedback)return;
    feedback.innerHTML=text?`<div class="feedback ${isError?'error':''}">${escapeHtml(text)}</div>`:'';
  };
  const connectWithOAuth=async(existingFolderId=null,{prompt=''}={})=>{
    const clientId=views.data.querySelector('#drive-client-id')?.value?.trim()||driveSync.getStatus().clientId;
    const folderId=existingFolderId??(views.data.querySelector('#drive-folder-id')?.value?.trim()||null);
    if(!clientId){
      setMsg('No Google OAuth Client ID is configured yet. Enter your Client ID above, or continue using local-only storage with Export/Import.',true);
      return;
    }
    const connectBtn=views.data.querySelector('#drive-connect');
    const reconnectBtn=views.data.querySelector('#drive-reconnect');
    if(connectBtn)connectBtn.disabled=true;
    if(reconnectBtn)reconnectBtn.disabled=true;
    try{
      setMsg('Requesting least-privilege Google Drive consent…');
      const token=await requestGoogleDriveToken({clientId,prompt});
      await driveSync.connect({accessToken:token,folderId,clientId});
      renderData();
    }catch(error){
      renderData();
      const fb=views.data.querySelector('#drive-feedback');
      if(fb)fb.innerHTML=`<div class="feedback error">${escapeHtml(error instanceof Error?error.message:'Could not connect Google Drive.')}</div>`;
    }
  };
  views.data.querySelector('#drive-connect')?.addEventListener('click',()=>connectWithOAuth(null));
  views.data.querySelector('#drive-reconnect')?.addEventListener('click',()=>connectWithOAuth(driveSync.getStatus().folderId,{prompt:'consent'}));
  views.data.querySelector('#drive-backup')?.addEventListener('click',async()=>{
    try{await driveSync.backupNow(library);renderData()}catch(_){renderData()}
  });
  views.data.querySelector('#drive-restore')?.addEventListener('click',async()=>{
    try{
      const res=await driveSync.restoreNow(library);
      library=res.library;
      await storage.saveLibrary(library);
      renderData();
    }catch(_){renderData()}
  });
  views.data.querySelector('#drive-sync')?.addEventListener('click',async()=>{
    try{
      const res=await driveSync.syncNow(library,{trigger:'manual'});
      if(res?.library){library=res.library;await storage.saveLibrary(library)}
      renderData();
    }catch(_){renderData()}
  });
  views.data.querySelector('#drive-disconnect')?.addEventListener('click',async()=>{
    await driveSync.disconnect();
    renderData();
  });
  views.data.querySelector('#drive-auto-sync')?.addEventListener('change',async e=>{
    await driveSync.setAutoSync(Boolean(e.target.checked));
    renderData();
  });
  views.data.querySelectorAll('.drive-conflict-card').forEach(card=>{
    const cid=card.dataset.conflictId;
    card.querySelectorAll('[data-resolve-choice]').forEach(btn=>btn.addEventListener('click',async()=>{
      const res=await driveSync.resolveConflict(library,cid,btn.dataset.resolveChoice);
      library=res.library;
      await storage.saveLibrary(library);
      renderData();
    }));
  });
  views.data.querySelector('#drive-album-name')?.addEventListener('input',e=>{
    driveAlbumDraft.name=e.target.value;
  });
  views.data.querySelectorAll('.drive-album-check').forEach(cb=>cb.addEventListener('change',()=>{
    const checked=[...views.data.querySelectorAll('.drive-album-check:checked')].map(el=>el.value);
    driveAlbumDraft.selectedIds=checked;
    driveAlbumDraft.pendingConfirm=false;
  }));
  views.data.querySelector('#drive-create-album-btn')?.addEventListener('click',()=>{
    const name=(views.data.querySelector('#drive-album-name')?.value||'').trim();
    const checked=[...views.data.querySelectorAll('.drive-album-check:checked')].map(el=>el.value);
    driveAlbumDraft.name=name;
    driveAlbumDraft.selectedIds=checked;
    if(!name){
      driveAlbumDraft.feedback='Enter an album name first.';
      driveAlbumDraft.isError=true;
      driveAlbumDraft.pendingConfirm=false;
      renderData();
      return;
    }
    if(!checked.length){
      driveAlbumDraft.feedback='Select at least one confirmed catch.';
      driveAlbumDraft.isError=true;
      driveAlbumDraft.pendingConfirm=false;
      renderData();
      return;
    }
    driveAlbumDraft.feedback='';
    driveAlbumDraft.isError=false;
    driveAlbumDraft.pendingConfirm=true;
    renderData();
  });
  views.data.querySelector('#drive-create-album-cancel')?.addEventListener('click',()=>{
    driveAlbumDraft.pendingConfirm=false;
    renderData();
  });
  views.data.querySelector('#drive-create-album-confirm')?.addEventListener('click',async()=>{
    driveAlbumDraft.busy=true;
    renderData();
    try{
      const res=await driveSync.createDriveAlbum(library,{
        albumName:driveAlbumDraft.name,
        detectionIds:driveAlbumDraft.selectedIds||[],
        confirmed:true,
      });
      driveAlbumDraft={
        name:'',
        selectedIds:null,
        pendingConfirm:false,
        feedback:`Created Drive album "${res.albumName}" (${res.detectionCount} catch${res.detectionCount===1?'':'es'}, ${res.photoCount} unique photo${res.photoCount===1?'':'s'} copied). Your canonical atlas was unchanged.`,
        isError:false,
        busy:false,
      };
    }catch(error){
      driveAlbumDraft.busy=false;
      driveAlbumDraft.pendingConfirm=false;
      driveAlbumDraft.isError=true;
      driveAlbumDraft.feedback=error instanceof Error?error.message:'Could not create Drive album.';
    }
    renderData();
  });
}

function renderHandoffFeedbackHtml(){
  if(!handoffFeedback)return '';
  const cta=handoffFeedback.showAtlasCta?'<div class="toolbar"><button id="handoff-open-atlas" class="primary" type="button">Review in Atlas</button></div>':'';
  return `<div class="feedback ${handoffFeedback.isError?'error':''} handoff-feedback"><span>${escapeHtml(handoffFeedback.text)}</span>${cta}</div>`;
}

function renderHandoffSection(){
  return `<section class="handoff-panel" aria-labelledby="handoff-title">
    <p class="eyebrow">AI Local Handoff</p>
    <h3 id="handoff-title">Metadata-only AI summary & proposal import</h3>
    <p class="muted">Export a small metadata-only JSON summary with Level 1 progress, missing genera, counts, and Needs Review regions. Zero <code>imageRef</code> data, Drive tokens, or photo URLs are ever included. Imported proposals are validated and always forced to <code>status: "proposed"</code> until you confirm them inside Atlas.</p>
    <div class="toolbar">
      <button id="export-ai-summary" type="button" class="primary">Export AI Summary JSON</button>
      <button id="copy-ai-summary" type="button">Copy AI Summary JSON</button>
    </div>
    <label for="proposal-json-input">Paste proposal JSON</label>
    <textarea id="proposal-json-input" class="handoff-textarea" rows="5" placeholder='{"catches":[{"originalName":"sky.jpg","detections":[{"cloudTypeId":"cirrus","confidence":0.8,"region":{"type":"rect","x":0.1,"y":0.1,"width":0.5,"height":0.4}}]}]}'>${escapeHtml(handoffDraft)}</textarea>
    <div class="toolbar">
      <button id="import-proposals-btn" type="button" class="primary">Import proposals</button>
      <label class="button file-label">Upload proposal JSON<input id="import-proposals-file" type="file" accept="application/json,.json"></label>
    </div>
    <div id="handoff-feedback" role="status" aria-live="polite">${renderHandoffFeedbackHtml()}</div>
  </section>`;
}

function formatProposalImportSuccess(stats){
  const parts=[`Imported ${stats.detections} proposed detection${stats.detections===1?'':'s'} across ${stats.catches} catch${stats.catches===1?'':'es'}.`];
  if(stats.forcedProposedCount>0){
    parts.push(`${stats.forcedProposedCount} non-proposed status${stats.forcedProposedCount===1?'':'es'} forced to "proposed".`);
  }
  if(stats.clampedRegionsCount>0){
    parts.push(`${stats.clampedRegionsCount} region${stats.clampedRegionsCount===1?'':'s'} clamped to 0..1 bounds.`);
  }
  parts.push('Manual confirmation inside Atlas remains required.');
  return parts.join(' ');
}

function wireHandoffSection(){
  const feedbackEl=views.data.querySelector('#handoff-feedback');
  const setHandoffFeedback=(text,isError=false,showAtlasCta=false)=>{
    handoffFeedback={text,isError,showAtlasCta};
    if(!feedbackEl)return;
    feedbackEl.innerHTML=renderHandoffFeedbackHtml();
    feedbackEl.querySelector('#handoff-open-atlas')?.addEventListener('click',()=>showView('atlas'));
  };
  views.data.querySelector('#handoff-open-atlas')?.addEventListener('click',()=>showView('atlas'));
  views.data.querySelector('#proposal-json-input')?.addEventListener('input',e=>{
    handoffDraft=e.target.value;
  });
  views.data.querySelector('#export-ai-summary')?.addEventListener('click',async()=>{
    try{
      const summary=await shareOrDownloadAiSummary();
      setHandoffFeedback(`Exported metadata-only AI summary (${summary.level1.caught}/${summary.level1.required} confirmed, ${summary.needsReview.length} needs review, zero image data).`,false,false);
    }catch(error){
      setHandoffFeedback(error instanceof Error?error.message:'Could not export AI summary.',true,false);
    }
  });
  views.data.querySelector('#copy-ai-summary')?.addEventListener('click',async()=>{
    const json=JSON.stringify(buildAiSummary(library),null,2);
    if(!navigator.clipboard?.writeText){
      setHandoffFeedback('Clipboard access is unavailable here. Use Export AI Summary JSON to save the file instead.',true,false);
      return;
    }
    try{
      await navigator.clipboard.writeText(json);
      setHandoffFeedback('Copied metadata-only AI summary JSON to clipboard (zero image data or credentials).',false,false);
    }catch(_){
      setHandoffFeedback('Could not copy to clipboard. Use Export AI Summary JSON to save the file instead.',true,false);
    }
  });
  views.data.querySelector('#import-proposals-btn')?.addEventListener('click',async()=>{
    const textarea=views.data.querySelector('#proposal-json-input');
    const raw=textarea?.value??handoffDraft;
    if(!String(raw||'').trim()){
      setHandoffFeedback('Paste a proposal JSON payload or upload a JSON file first.',true,false);
      return;
    }
    try{
      const result=await window.cloudCatcher.importProposals(raw);
      handoffDraft='';
      handoffFeedback={text:formatProposalImportSuccess(result.stats),isError:false,showAtlasCta:true};
      renderData();
    }catch(error){
      setHandoffFeedback(error instanceof Error?error.message:'Proposal JSON could not be imported.',true,false);
    }
  });
  views.data.querySelector('#import-proposals-file')?.addEventListener('change',async e=>{
    const file=e.target.files?.[0];
    if(!file)return;
    try{
      const text=await file.text();
      const result=await window.cloudCatcher.importProposals(text);
      handoffFeedback={text:formatProposalImportSuccess(result.stats),isError:false,showAtlasCta:true};
      e.target.value='';
      renderData();
    }catch(error){
      setHandoffFeedback(error instanceof Error?error.message:'Proposal JSON file could not be imported.',true,false);
      e.target.value='';
    }
  });
}

function renderData(){
  const proposed=library.detections.filter(d=>d.status==='proposed').length;
  const approxBytes=new Blob([JSON.stringify(canonicalizeLibraryMedia(library))]).size;
  const heading=storageMode==='lifeos'?'Connected to private LifeOS tailnet atlas':'Stored privately in this browser';
  const desc=storageMode==='lifeos'?'Photos and observations sync to your private LifeOS server over your tailnet. You can still export a self-contained JSON backup or return to LifeOS anytime.':'Your atlas and photos stay on this device. Export opens your system share/save dialog, where you can choose Google Drive. Import opens the system file picker, where you can browse Drive and select a backup.';
  const backBtn=storageMode==='lifeos'?'<a class="button" href="/">Back to LifeOS</a>':'';
  views.data.innerHTML=`<div class="panel"><p class="eyebrow">Your data</p><h2>${heading}</h2><p>${desc}</p><div class="toolbar"><button id="export" class="primary">Export / save backup</button><label class="button file-label">Import from files / Drive<input id="import" type="file" accept="application/json,.json"></label>${backBtn}</div><p id="import-status" role="status"></p><p><b>${library.photos.length}</b> photos · <b>${library.detections.length}</b> detections · <b>${proposed}</b> awaiting confirmation</p><p class="muted" id="storage-quota-note">Atlas footprint: ${formatBytes(approxBytes)}</p>${renderHandoffSection()}${renderDriveSection()}</div>`;
  if(navigator.storage?.estimate){
    navigator.storage.estimate().then(est=>{
      const note=views.data.querySelector('#storage-quota-note');
      if(note&&est?.quota)note.textContent=`Atlas footprint: ${formatBytes(approxBytes)} · Browser storage: ${formatBytes(est.usage||0)} / ${formatBytes(est.quota)}`;
    }).catch(()=>{});
  }
  views.data.querySelector('#export').addEventListener('click',shareOrDownloadArchive);
  views.data.querySelector('#import').addEventListener('change',async e=>{const file=e.target.files?.[0];if(!file)return;const status=views.data.querySelector('#import-status');try{library=await storage.importArchive(file);library=await storage.saveLibrary(library);renderData()}catch(error){status.textContent=error instanceof Error?error.message:'The archive could not be imported.';e.target.value=''}});
  wireHandoffSection();
  wireDriveSection();
}

async function openInCatchForEdit(photoId,detectionId=null){
  const photo=library.photos.find(p=>p.id===photoId);
  if(!photo?.imageRef)return false;
  let size={width:photo.width??null,height:photo.height??null};
  if(!size.width||!size.height){size=await imageSize(photo.imageRef).catch(()=>({width:null,height:null}))}
  editingDetectionId=detectionId;
  pendingImage={file:{name:photo.originalName||'cloud.jpg'},name:photo.originalName||'cloud.jpg',dataUrl:photo.imageRef,width:size.width,height:size.height,photoId:photo.id,observedAt:photo.observedAt||new Date().toISOString(),gpsHint:photo.location||'',exifSummary:''};
  showView('catch');
  return true;
}

async function importCloudPhotos({session=null,defaults={},catches=[]}){
  let sessionRecord=null;
  if(session){sessionRecord=makeSession({...defaults,...session,source:session.source||defaults.source||'ai'});library=addSession(library,sessionRecord)}
  const results=[];
  for(const item of catches){
    const imageRef=item.imageDataUrl||(item.file?await fileDataUrl(item.file):item.imageRef||null);
    const size=imageRef?await imageSize(imageRef):{width:item.width??null,height:item.height??null};
    const photo=makePhoto({...defaults,...item,sessionId:sessionRecord?.id||item.sessionId||null,imageRef,originalName:item.originalName||item.file?.name||null,width:size.width,height:size.height,source:item.source||defaults.source||'ai'});
    library=addPhoto(library,photo);
    const detections=[];
    for(const value of item.detections||[]){
      const detection=makeDetection({...value,photoId:photo.id,source:value.source||item.source||defaults.source||'ai'});
      library=addDetection(library,detection);
      detections.push(detection);
    }
    results.push({photo,detections});
  }
  await storage.saveLibrary(library);
  void maybeAutoSyncDrive();
  if(activeView==='atlas')renderAtlas();
  if(activeView==='data')renderData();
  return structuredClone({session:sessionRecord,results,summary:{photos:results.length,detections:results.reduce((sum,result)=>sum+result.detections.length,0)}});
}

window.cloudCatcher={
  getLibrary:()=>structuredClone(library),
  getCloudTypes:()=>structuredClone(LEVEL_ONE),
  getProgress:(location=null)=>levelProgress(library,1,location),
  getStorageMode:()=>storageMode,
  configureVision:({endpoint}={})=>{if(typeof endpoint==='string'&&endpoint.trim())visionConfig.endpoint=endpoint.trim();return{...visionConfig}},
  getLifeOsVisionStatus:()=>fetchLifeOsVisionStatus({endpoint:visionConfig.endpoint}),
  classifyCropOffline:async(arg={})=>{
    if(arg?.imageDataUrl){
      return classifySelectedCropOffline(arg.imageDataUrl,arg.region||{type:'rect',x:0,y:0,width:1,height:1},{orientation:arg.orientation||1});
    }
    if(!pendingImage?.dataUrl)throw new Error('Load a photo in Catch first.');
    const region=arg?.type==='rect'?arg:(readCurrentRegionFromForm()||{type:'rect',x:0,y:0,width:1,height:1});
    return classifySelectedCropOffline(pendingImage.dataUrl,region,{orientation:pendingImage.orientation||1});
  },
  findCloudsOffline:async(arg={})=>{
    if(arg?.imageDataUrl){
      return proposeCloudsOffline(arg.imageDataUrl,{orientation:arg.orientation||1});
    }
    if(!pendingImage?.dataUrl)throw new Error('Load a photo in Catch first.');
    return proposeCloudsOffline(pendingImage.dataUrl,{orientation:pendingImage.orientation||1});
  },
  createDriveAlbum:async({albumName,detectionIds,confirmed=true}={})=>{
    if(!driveSync)throw new Error('Drive album export is only available in browser storage mode.');
    return driveSync.createDriveAlbum(library,{albumName,detectionIds,confirmed});
  },
  openInCatchForEdit,
  importCloudPhotos,
  exportAiSummary:(options={})=>buildAiSummary(library,options),
  importProposals:importValidatedProposals,
  getDriveStatus:()=>driveSync?driveSync.getStatus():{status:'lifeos_managed',connected:false},
  connectDrive:async opts=>{if(!driveSync)throw new Error('Drive sync is only available in browser storage mode.');const st=await driveSync.connect(opts);if(activeView==='data')renderData();return st},
  backupToDrive:async()=>{if(!driveSync)throw new Error('Drive sync is only available in browser storage mode.');const res=await driveSync.backupNow(library);if(activeView==='data')renderData();return res},
  restoreFromDrive:async()=>{if(!driveSync)throw new Error('Drive sync is only available in browser storage mode.');const res=await driveSync.restoreNow(library);library=res.library;await storage.saveLibrary(library);if(activeView==='atlas')renderAtlas();if(activeView==='data')renderData();return res},
  syncDrive:async(opts={})=>{if(!driveSync)throw new Error('Drive sync is only available in browser storage mode.');const res=await driveSync.syncNow(library,opts);if(res?.library){library=res.library;await storage.saveLibrary(library)}if(activeView==='atlas')renderAtlas();if(activeView==='data')renderData();return res},
  resolveDriveConflict:async(conflictId,choice)=>{if(!driveSync)throw new Error('Drive sync is only available in browser storage mode.');const res=await driveSync.resolveConflict(library,conflictId,choice);library=res.library;await storage.saveLibrary(library);if(activeView==='atlas')renderAtlas();if(activeView==='data')renderData();return res},
  setDriveAutoSync:async enabled=>{if(!driveSync)throw new Error('Drive sync is only available in browser storage mode.');const st=await driveSync.setAutoSync(enabled);if(activeView==='data')renderData();return st},
  disconnectDrive:async()=>{if(!driveSync)throw new Error('Drive sync is only available in browser storage mode.');const st=await driveSync.disconnect();if(activeView==='data')renderData();return st},
  addPhoto:async data=>{const p=makePhoto(data);library=addPhoto(library,p);await storage.saveLibrary(library);void maybeAutoSyncDrive();if(activeView==='atlas')renderAtlas();return structuredClone(p)},
  updatePhoto:async(id,patch)=>{library=updatePhoto(library,id,patch);await storage.saveLibrary(library);void maybeAutoSyncDrive();if(activeView==='atlas')renderAtlas();return structuredClone(library.photos.find(p=>p.id===id))},
  addDetection:async data=>{const d=makeDetection(data);library=addDetection(library,d);await storage.saveLibrary(library);void maybeAutoSyncDrive();if(activeView==='atlas')renderAtlas();return structuredClone(d)},
  updateDetection:async(id,patch)=>{library=updateDetection(library,id,patch);await storage.saveLibrary(library);void maybeAutoSyncDrive();if(activeView==='atlas')renderAtlas();return structuredClone(library.detections.find(d=>d.id===id))},
};
