export function recordLinkToken(location = window.location) {
  return /^\/id=([a-f0-9]{32})$/.exec(location.pathname)?.[1]
    || (/^[a-f0-9]{32}$/.test(new URLSearchParams(location.search).get('id') || '') ? new URLSearchParams(location.search).get('id') : null);
}

export function recordLinkButton(type, id) {
  if (!['status','task','point','note','goal','meeting'].includes(type) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0) return '';
  return `<button type="button" class="mini record-link-copy" data-record-link="${type}" data-record-id="${Number(id)}" title="Kopiuj odnośnik do elementu" aria-label="Kopiuj odnośnik do elementu"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2"/></svg></button>`;
}

export function bindRecordLinks({api,toast}) {
  document.addEventListener('click',async event=>{
    const button=event.target.closest?.('[data-record-link]');if(!button)return;
    event.preventDefault();event.stopPropagation();
    if(button.disabled)return;
    button.disabled=true;
    try{
      const link=await api(`/api/record-links/${button.dataset.recordLink}/${Number(button.dataset.recordId)}`);
      const url=new URL(link.path,location.origin).href;
      try{await navigator.clipboard.writeText(url);}
      catch{
        // HTTP previews and browsers that deny the clipboard API still allow an explicit copy action.
        const input=document.createElement('textarea');input.value=url;input.className='record-link-copy-fallback';
        (button.closest('dialog')||document.body).append(input);input.select();
        let copied=false;try{copied=document.execCommand('copy');}finally{input.remove();button.focus();}
        if(!copied)throw new Error('Przeglądarka zablokowała kopiowanie odnośnika.');
      }
      toast(`Skopiowano odnośnik · ID: ${link.public_id}`);
    }catch(error){toast(error.message,true);}
    finally{button.disabled=false;}
  });
}
