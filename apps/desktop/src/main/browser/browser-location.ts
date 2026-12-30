import {
  browserElement,
  browserSource,
  type BrowserLocation,
  type CaptureRect,
} from "@orbit/protocol";
import type { WebContents } from "electron";

type Target = NonNullable<BrowserLocation["target"]>;
export type CaptureSource = {
  captured: number;
  origin: string;
  page: BrowserLocation["page"];
  width: number;
  height: number;
  // 导航后允许手动使用原截图，不再用新页面说明旧选区。
  expired?: boolean;
  selected?: { rect: CaptureRect; target: Target };
};

/** 截图坐标与定位时坐标一致才允许沿用元素，重框选不继承之前的描述。 */
export function captureLocation(
  source: CaptureSource,
  rect: CaptureRect,
): BrowserLocation {
  const { origin, captured, page, selected, expired } = source;
  const previous = selected?.rect;
  const target =
    !expired &&
    previous &&
    rect.x === previous.x &&
    rect.y === previous.y &&
    rect.width === previous.width &&
    rect.height === previous.height
      ? selected.target
      : undefined;
  return { origin, captured, page, rect, target };
}

/** 固定的顶层文档只读操作。参数是协议校验过的两个数字，不访问表单值、框架、隐藏标签或周边文字。 */
export async function locateElement(
  page: WebContents,
  rect: CaptureRect,
  origin: string,
): Promise<Target | undefined> {
  const x = rect.x + rect.width / 2,
    y = rect.y + rect.height / 2;
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(
    URL.parse(origin)?.hostname ?? "",
  );
  const code = String.raw`(()=>{
   const el=document.elementFromPoint(${x}*innerWidth,${y}*innerHeight);
   const skip='iframe,frame,object,embed,video,audio,canvas,input,textarea,select,[contenteditable],[role="textbox"],[aria-hidden="true"]';
   if(!el||el.closest(skip)||el.getRootNode()!==document)return;
   const hit=el.closest('button,a[href],h1,h2,h3,h4,h5,h6,label,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"]')||el;
   if(hit.matches('body,html')||hit.querySelector(skip)||!(hit instanceof HTMLElement)||!hit.checkVisibility({opacityProperty:true,visibilityProperty:true}))return;
   const role=hit.getAttribute('role')||({BUTTON:'button',A:'link',LABEL:'label',IMG:'img'}[hit.tagName]||(/^H[1-6]$/.test(hit.tagName)?'heading':'text'));
   if(role==='text'&&hit.childElementCount)return;
   const text=hit.innerText.replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim();
   if(text.length>80||(!text&&role==='text'))return;
   const out={role,text};
   if(${local}&&text.length>=2){
     const vue=hit.getAttribute('data-v-inspector')?.match(/^([^:]{1,240}):(\d{1,7}):\d{1,7}$/);
     const file=hit.getAttribute('data-source-file'),line=hit.getAttribute('data-source-line');
     if(vue)out.source={file:vue[1],line:Number(vue[2]),via:'data-v-inspector'};
     else if(file&&file.length<=240&&/^\d{1,7}$/.test(line||''))out.source={file,line:Number(line),via:'data-source-file'};
   }
   return out;
 })()`;
  const result = await page.executeJavaScriptInIsolatedWorld(1203, [{ code }]);
  if (!result) return;
  const point = browserElement.safeParse({
    role: result.role,
    text: result.text,
    source: local ? browserSource.safeParse(result.source).data : undefined,
  });
  return point.success ? point.data : undefined;
}
