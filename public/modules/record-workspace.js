// A single record form remains mounted when switching tabs, so drafts and mentions survive.
export function createRecordWorkspace({toggleHistory}) {
  const dialog=document.querySelector('#modal');
  const tabs=[...dialog.querySelectorAll('[data-record-tab]')];
  function select(tab){
    dialog.dataset.recordTab=tab;
    tabs.forEach(button=>{const selected=button.dataset.recordTab===tab;button.setAttribute('aria-selected',String(selected));button.tabIndex=selected?0:-1;});
    if(tab==='history'&&document.querySelector('#audit-section').classList.contains('hidden'))toggleHistory();
  }
  tabs.forEach((button,index)=>{
    button.onclick=()=>select(button.dataset.recordTab);
    button.onkeydown=event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;select(tabs[next].dataset.recordTab);tabs[next].focus();};
  });
  function reset(saved){
    const supported=!document.querySelector('#comments-section').classList.contains('hidden');
    dialog.dataset.conversation=String(supported);
    select(supported?saved?.tab||'data':'data');
    document.querySelector('#record-main-column').scrollTop=saved?.mainScroll||0;
    document.querySelector('#comments-list').scrollTop=saved?.commentsScroll||0;
    updateCount();
  }
  function updateCount(){const count=document.querySelectorAll('#comments-list .entity-comment').length;dialog.querySelector('[data-record-comments-count]').textContent=String(count);}
  function capture(){return {tab:dialog.dataset.recordTab||'data',mainScroll:document.querySelector('#record-main-column').scrollTop,commentsScroll:document.querySelector('#comments-list').scrollTop};}
  return {reset,capture,updateCount,select};
}
