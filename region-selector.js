const catchView=document.querySelector('#catch-view');

let active=null;
const MIN_BOX=0.025;

function clamp(v){return Math.max(0,Math.min(1,v))}
function round3(v){return Math.round(v*1000)/1000}
function setField(id,value){const input=document.querySelector(id);if(input)input.value=String(Math.round(value*1000)/10)}
function syncRegion(region){setField('#det-x',region.x);setField('#det-y',region.y);setField('#det-w',region.width);setField('#det-h',region.height)}
function emitSelectionChanged(){
  if(!active)return;
  const region=active.valid?{type:'rect',x:round3(active.region.x),y:round3(active.region.y),width:round3(active.region.width),height:round3(active.region.height)}:null;
  window.dispatchEvent(new CustomEvent('cloud-catcher-selection-changed',{detail:{valid:active.valid,region}}));
}
function updateSaveState(){
  if(!active)return;
  const classified=Boolean(active.type.value);
  const editing=Boolean(active.image?.dataset.editingId);
  active.save.disabled=!active.valid||!classified;
  active.save.textContent=!active.valid?'Select a cloud region first':classified?(editing?'Update region':'Save cloud'):'Choose its cloud type';
  emitSelectionChanged();
}

function clearSelection(message='Drag over a cloud to select the next region.'){
  if(!active)return;
  active.selection.hidden=true;
  active.selection.style.cssText='';
  active.valid=false;
  active.region={x:0,y:0,width:0,height:0};
  syncRegion(active.region);
  updateSaveState();
  active.help.textContent=message;
}

function drawSelection(region){
  if(!active)return;
  const {selection}=active;
  active.region={x:region.x,y:region.y,width:region.width,height:region.height};
  selection.hidden=false;
  selection.style.left=`${region.x*100}%`;
  selection.style.top=`${region.y*100}%`;
  selection.style.width=`${region.width*100}%`;
  selection.style.height=`${region.height*100}%`;
}

function positionBox(el,region){
  el.style.left=`${region.x*100}%`;
  el.style.top=`${region.y*100}%`;
  el.style.width=`${region.width*100}%`;
  el.style.height=`${region.height*100}%`;
}

function point(event,box){
  return{x:clamp((event.clientX-box.left)/box.width),y:clamp((event.clientY-box.top)/box.height)};
}

function computeResizedRegion(origin,handle,dx,dy){
  let left=origin.x;
  let top=origin.y;
  let right=origin.x+origin.width;
  let bottom=origin.y+origin.height;
  if(handle.includes('w'))left=clamp(Math.min(right-MIN_BOX,origin.x+dx));
  if(handle.includes('e'))right=clamp(Math.max(left+MIN_BOX,origin.x+origin.width+dx));
  if(handle.includes('n'))top=clamp(Math.min(bottom-MIN_BOX,origin.y+dy));
  if(handle.includes('s'))bottom=clamp(Math.max(top+MIN_BOX,origin.y+origin.height+dy));
  return{
    type:'rect',
    x:round3(left),
    y:round3(top),
    width:round3(Math.max(MIN_BOX,right-left)),
    height:round3(Math.max(MIN_BOX,bottom-top)),
  };
}

function renderSavedOverlays(){
  if(!active)return;
  const {image,overlaysLayer}=active;
  overlaysLayer.innerHTML='';
  let list=[];
  try{list=JSON.parse(image.dataset.existingDetections||'[]')}catch(_){list=[]}
  const editingId=image.dataset.editingId||'';
  if(!Array.isArray(list))return;
  let foundEditing=false;
  for(const item of list){
    const r=item?.region?.type==='rect'?item.region:null;
    if(!r||r.width<=0||r.height<=0)continue;
    const isEditing=item.id===editingId;
    const box=document.createElement('button');
    box.type='button';
    box.dataset.regionId=item.id;
    box.className=`existing-region ${item.status==='proposed'?'is-proposed':'is-confirmed'} ${isEditing?'is-editing':''}`.trim();
    positionBox(box,r);
    box.title=isEditing?`Drag to move ${item.name||'cloud'} or drag corners to resize`:`Edit ${item.name||'cloud'} region`;
    const tag=document.createElement('span');
    tag.className='existing-region-label';
    tag.textContent=item.name||item.cloudTypeId||'Cloud';
    box.appendChild(tag);

    if(isEditing){
      foundEditing=true;
      for(const corner of ['nw','ne','sw','se']){
        const handle=document.createElement('span');
        handle.className=`region-handle handle-${corner}`;
        handle.dataset.resizeHandle=corner;
        handle.setAttribute('aria-hidden','true');
        handle.addEventListener('pointerdown',ev=>{
          if(ev.button!==undefined&&ev.button!==0)return;
          ev.stopPropagation();
          ev.preventDefault();
          const shellBox=active.shell.getBoundingClientRect();
          active.mode='resize';
          active.handle=corner;
          active.pointerId=ev.pointerId;
          active.editTargetId=item.id;
          active.editBoxEl=box;
          active.startClient={x:ev.clientX,y:ev.clientY,shellW:shellBox.width||1,shellH:shellBox.height||1};
          active.originRegion={...active.region};
          active.shell.setPointerCapture?.(ev.pointerId);
        });
        box.appendChild(handle);
      }
      box.addEventListener('pointerdown',ev=>{
        if(ev.button!==undefined&&ev.button!==0)return;
        if(ev.target?.dataset?.resizeHandle)return;
        ev.stopPropagation();
        ev.preventDefault();
        const shellBox=active.shell.getBoundingClientRect();
        active.mode='move';
        active.pointerId=ev.pointerId;
        active.editTargetId=item.id;
        active.editBoxEl=box;
        active.startClient={x:ev.clientX,y:ev.clientY,shellW:shellBox.width||1,shellH:shellBox.height||1};
        active.originRegion={...active.region};
        active.shell.setPointerCapture?.(ev.pointerId);
      });
      box.addEventListener('click',ev=>ev.stopPropagation());
    }else{
      box.addEventListener('pointerdown',ev=>ev.stopPropagation());
      box.addEventListener('click',ev=>{
        ev.stopPropagation();
        catchView.dispatchEvent(new CustomEvent('cloud-catcher-select-detection',{detail:{detectionId:item.id}}));
      });
    }
    overlaysLayer.appendChild(box);
    if(isEditing){
      active.valid=true;
      drawSelection(r);
      syncRegion(r);
      updateSaveState();
      active.help.textContent=`Editing ${item.name||'selected cloud'}. Drag inside the box to move, drag corners to resize, or drag elsewhere to redraw.`;
    }
  }
  if(editingId&&!foundEditing){
    clearSelection();
  }
}

function setupSelector(){
  const image=catchView.querySelector('#photo-preview img.photo-preview');
  const fieldset=catchView.querySelector('fieldset');
  const save=catchView.querySelector('#save-detection');
  const type=catchView.querySelector('#det-type');
  if(!image||!fieldset||!save||!type||image.dataset.regionSelector==='true')return;
  image.dataset.regionSelector='true';
  fieldset.classList.add('region-numeric-fallback');
  fieldset.setAttribute('aria-hidden','true');

  const shell=document.createElement('div');
  shell.className='region-selector';
  image.parentNode.insertBefore(shell,image);
  shell.appendChild(image);

  const shade=document.createElement('div');
  shade.className='region-selector-shade';
  const overlaysLayer=document.createElement('div');
  overlaysLayer.className='region-overlays';
  const selection=document.createElement('div');
  selection.className='region-selection';
  selection.hidden=true;
  shell.append(shade,overlaysLayer,selection);

  const help=document.createElement('p');
  help.className='region-help';
  help.textContent='Drag over a cloud to select the region you want to classify.';
  shell.insertAdjacentElement('afterend',help);

  active={shell,image,overlaysLayer,selection,help,save,type,valid:false,region:{x:0,y:0,width:0,height:0},mode:null,handle:null,start:null,startClient:null,originRegion:null,editTargetId:null,editBoxEl:null,pointerId:null};
  if(!image.dataset.editingId)syncRegion({x:0,y:0,width:0,height:0});
  updateSaveState();
  renderSavedOverlays();
  type.addEventListener('change',updateSaveState);

  shell.addEventListener('pointerdown',event=>{
    if(event.button!==undefined&&event.button!==0)return;
    const box=shell.getBoundingClientRect();
    const start=point(event,box);
    active.mode='draw';
    active.start=start;
    active.pointerId=event.pointerId;
    active.valid=false;
    shell.setPointerCapture?.(event.pointerId);
    drawSelection({x:start.x,y:start.y,width:0,height:0});
    event.preventDefault();
  });

  shell.addEventListener('pointermove',event=>{
    if(active?.pointerId!==event.pointerId)return;
    if(active.mode==='move'&&active.startClient&&active.originRegion){
      const dx=(event.clientX-active.startClient.x)/active.startClient.shellW;
      const dy=(event.clientY-active.startClient.y)/active.startClient.shellH;
      const x=round3(Math.max(0,Math.min(1-active.originRegion.width,active.originRegion.x+dx)));
      const y=round3(Math.max(0,Math.min(1-active.originRegion.height,active.originRegion.y+dy)));
      const region={type:'rect',x,y,width:round3(active.originRegion.width),height:round3(active.originRegion.height)};
      drawSelection(region);
      if(active.editBoxEl)positionBox(active.editBoxEl,region);
      syncRegion(region);
      event.preventDefault();
      return;
    }
    if(active.mode==='resize'&&active.startClient&&active.originRegion&&active.handle){
      const dx=(event.clientX-active.startClient.x)/active.startClient.shellW;
      const dy=(event.clientY-active.startClient.y)/active.startClient.shellH;
      const region=computeResizedRegion(active.originRegion,active.handle,dx,dy);
      drawSelection(region);
      if(active.editBoxEl)positionBox(active.editBoxEl,region);
      syncRegion(region);
      event.preventDefault();
      return;
    }
    if(active.mode==='draw'&&active.start){
      const box=shell.getBoundingClientRect();
      const end=point(event,box);
      const region={x:Math.min(active.start.x,end.x),y:Math.min(active.start.y,end.y),width:Math.abs(end.x-active.start.x),height:Math.abs(end.y-active.start.y)};
      drawSelection(region);
      syncRegion(region);
      event.preventDefault();
    }
  });

  function finish(event){
    if(active?.pointerId!==event.pointerId)return;
    if((active.mode==='move'||active.mode==='resize')&&active.editTargetId){
      const updated={type:'rect',x:round3(active.region.x),y:round3(active.region.y),width:round3(active.region.width),height:round3(active.region.height)};
      const targetId=active.editTargetId;
      active.mode=null;active.handle=null;active.startClient=null;active.originRegion=null;active.editTargetId=null;active.editBoxEl=null;active.pointerId=null;
      active.valid=true;
      drawSelection(updated);
      syncRegion(updated);
      updateSaveState();
      catchView.dispatchEvent(new CustomEvent('cloud-catcher-region-changed',{detail:{detectionId:targetId,region:updated}}));
      event.preventDefault();
      return;
    }
    if(active.mode==='draw'&&active.start){
      const box=shell.getBoundingClientRect();
      const end=point(event,box);
      const region={x:Math.min(active.start.x,end.x),y:Math.min(active.start.y,end.y),width:Math.abs(end.x-active.start.x),height:Math.abs(end.y-active.start.y)};
      active.mode=null;active.start=null;active.pointerId=null;
      if(region.width<MIN_BOX||region.height<MIN_BOX){clearSelection('That selection was too small. Drag a box around the cloud you want to classify.');return}
      const norm={type:'rect',x:round3(region.x),y:round3(region.y),width:round3(region.width),height:round3(region.height)};
      active.valid=true;
      drawSelection(norm);syncRegion(norm);
      updateSaveState();
      active.help.textContent='Selected region ready. Run Classify crop (Offline), add to multi-cloud list, or choose a cloud type to save.';
      const editingId=active.image?.dataset.editingId||'';
      if(editingId){
        catchView.dispatchEvent(new CustomEvent('cloud-catcher-region-changed',{detail:{detectionId:editingId,region:norm}}));
      }
      event.preventDefault();
    }
  }
  shell.addEventListener('pointerup',finish);
  shell.addEventListener('pointercancel',()=>{
    if(!active)return;
    const wasEdit=active.mode==='move'||active.mode==='resize';
    active.mode=null;active.handle=null;active.start=null;active.startClient=null;active.originRegion=null;active.editTargetId=null;active.editBoxEl=null;active.pointerId=null;
    if(!wasEdit)clearSelection();
  });
}

new MutationObserver(()=>setupSelector()).observe(catchView,{childList:true,subtree:true});
window.addEventListener('cloud-catcher-saved',()=>clearSelection('Caught. Drag over another cloud in this same photo to add another region.'));
window.addEventListener('cloud-catcher-clear-selection',ev=>clearSelection(ev?.detail?.message||'Drag over another cloud in this same photo to add another region.'));
window.addEventListener('cloud-catcher-regions-updated',()=>renderSavedOverlays());

setupSelector();
