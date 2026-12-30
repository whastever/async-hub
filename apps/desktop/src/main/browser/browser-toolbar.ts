// 地址栏位于可信的本机窗口。网页内容由无 preload 的独立 WebContentsView 承载。
// 不在这里插入网址或标题，外部输入只作纯文本赋值，页面禁止加载远程资源。
const localToolbar = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<title>Orbit 浏览器</title><style>
:root{color-scheme:light dark;font:13px system-ui;color:light-dark(#20283b,#dfe4ff);background:light-dark(#f6f8fd,#161922)}
*{box-sizing:border-box}body{margin:0}
header{display:flex;align-items:center;padding:8px;gap:5px;height:48px}
input,button,textarea{color:inherit;font:inherit;border:1px solid light-dark(#dfe3ed,#3c4052);background:light-dark(white,#242734);border-radius:8px;min-height:32px;padding:5px 9px}
input{flex:1;min-width:90px}button{cursor:pointer}button:hover{border-color:#5265e8}
#status{font-size:12px;line-height:20px;height:24px;margin:0 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:light-dark(#535f79,#bcc4de)}
section{padding:12px;text-align:center}section div{display:inline-block;position:relative;line-height:0}
img{max-width:95vw;max-height:max(96px,calc(100vh - 275px));touch-action:none;cursor:crosshair;user-select:none}
#box{position:absolute;pointer-events:none;box-shadow:0 0 0 2px #4a68ff;background:#4a68ff24}textarea{display:block;width:100%;margin:10px 0;resize:vertical}
dialog{width:min(520px,90vw);max-height:80vh;background:Canvas;color:inherit;border:1px solid #8886;border-radius:10px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:60vh;overflow:auto}
</style></head><body>
<header><strong id="mode">Orbit</strong>
<button id="back" title="后退">←</button><button id="forward" title="前进">→</button>
<button id="reload">刷新</button><input id="url" aria-label="当前地址" readonly>
<button id="bookmark">收藏</button><button id="capture">标注</button><button id="longPage" title="截取已加载的整个网页">长页标注</button>
<button id="history" hidden>历史</button><button id="read" hidden>提取</button>
</header><p id="status" role="status">正在打开网页</p>
<section hidden><div><img alt="标注预览" draggable="false"><b hidden id="box"></b></div>
<textarea aria-label="网页标注" placeholder="输入标注，可拖动选取图像区域" maxlength="1200"></textarea>
<button id="locate" title="读取可见选区中心的短文本，供需求批注核对">定位元素</button> <button id="demand">关联需求</button>
<button id="cancel">取消</button> <button id="copy">复制标注</button> <button id="draft">加入独立新对话草稿</button></section>
<dialog><pre></pre><button id="dismiss">关闭</button></dialog>
<script>
const $=id=>document.querySelector(id), input=$('#url'), picture=$('img'), frame=$('section'), box=$('#box');
let selection,start,editing=false,always=false;
const clean=()=>{box.hidden=true;selection=start=undefined};
const reset=()=>{clean();picture.removeAttribute('src');$('textarea').value='';frame.hidden=true};
const status=text=>{$('#status').textContent=text};
const send=async(action,fields={})=>{
 try{
 const data=await window.hub.call({op:'browserToolbar',data:{action,...fields}});
 if(!editing) input.value=data.address;
 $('#history').hidden=$('#read').hidden=!data.agent;
 $('#mode').textContent=data.agent?'浏览工具':'Orbit';
 if(data.png){clean();picture.src=data.png;frame.hidden=false;always=data.always}
 if(action==='cancel'||action==='annotate')reset();
 if(data.detail&&['read','history'].includes(action)){
 $('pre').textContent=data.detail;$('dialog').showModal();
 }
 if(data.detail||frame.hidden)status(data.detail||'仅浏览当前站点 · 访问不同站点时需重新确认');
 }catch(e){status(e.message)}
};
for(const id of ['back','forward','reload','bookmark','history','read','capture','longPage','cancel']){
 $('#'+id).onclick=()=>{if(frame.hidden||id==='cancel')send(id)};
}
input.onfocus=()=>{if(frame.hidden){input.readOnly=false;editing=true;input.select()}};
input.onblur=()=>{input.readOnly=true;editing=false;send('state')};
input.onkeydown=e=>{if(e.key==='Escape')input.blur();if(e.key==='Enter'&&frame.hidden){const url=input.value.trim();input.blur();send('open',{url})}};
const point=e=>{const r=picture.getBoundingClientRect();const clamp=x=>Math.min(1,Math.max(0,x));return [clamp((e.clientX-r.x)/r.width),clamp((e.clientY-r.y)/r.height)]};
picture.onpointerdown=e=>{clean();start=point(e);picture.setPointerCapture(e.pointerId)};
picture.onpointermove=e=>{
 if(!start)return;
 const [x,y]=point(e);const width=Math.abs(start[0]-x),height=Math.abs(start[1]-y);
 if(width<.005||height<.005){box.hidden=true;selection=undefined;return}
 selection={x:Math.min(x,start[0]),y:Math.min(y,start[1]),width,height};box.hidden=false;
 Object.assign(box.style,{left:100*selection.x+'%',top:100*selection.y+'%',width:100*width+'%',height:100*height+'%'});
 status('仅附上所选范围与标注。请检查敏感信息。');
};
picture.onlostpointercapture=()=>{start=undefined};
for(const button of ['copy','draft','locate','demand'])$('#'+button).onclick=async()=>{
 if((button==='demand'||button==='locate')&&!selection)return status('请在预览图中拖动，框选要核对的区域');
 const note=$('textarea').value.trim();if(button!=='locate'&&!note)return status('请输入标注');
 const buttons=frame.querySelectorAll('button');buttons.forEach(b=>b.disabled=true);picture.style.pointerEvents='none';
 try{
   if(button==='locate')await send('locate',{rect:selection});
   else await send('annotate',{note,rect:selection,draft:button==='draft',toDemand:button==='demand'});
 }finally{buttons.forEach(b=>b.disabled=false);picture.style.pointerEvents=''}
};
$('#dismiss').onclick=()=>$('dialog').close();
$('dialog').onclose=()=>{$('pre').textContent='';send('dismiss')};
const stop=window.hub.listen(e=>{if(e.kind==='refresh')send('state');if(e.kind==='navigate')input.focus()});
addEventListener('unload',stop);send('state')
</script></body></html>`;
export const browserToolbarUrl =
  "data:text/html;charset=utf-8," + encodeURIComponent(localToolbar);
