import type { Prefs } from "../../../packages/protocol/src";

/** 伙伴和聊天共享同一个业务事件；取两条显式策略的并集，只投递一次。 */
export function delivery(prefs:Prefs,event:"approval"|"complete"|"failure"|"answer"){
 if(!prefs.alerts)return "never";
 const values=prefs.appliedPreferences;
 const primary=event==="approval"?prefs.chatApproval:event==="complete"?prefs.chatComplete:event==="failure"?prefs.chatFailure:values?.answerNotice;
 const pet=prefs.miniPet&&prefs.miniPet!=="none"&&event!=="failure"?(event==="complete"?values?.petNotice:values?.pendingNotice):undefined;
 const modes=[primary,pet];
 if(modes.some(m=>m==="always"||m==="始终"))return "always";
 if(modes.some(m=>m==="background"||m==="仅在后台"))return "background";
 return "never";
}
