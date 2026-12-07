import {digest} from './codex-bridge-inbox.mjs';
import {bindingSnapshot,isBoundJob} from './codex-bridge-ux.mjs';

const invalid=code=>Object.assign(Error(code),{code,permanent:true});
const nativeId=value=>typeof value==='string'&&/^om_[A-Za-z0-9_-]+$/.test(value)&&!value.startsWith('om_cb_');
const topicId=value=>typeof value==='string'&&/^(?:om|omt)_[A-Za-z0-9_-]+$/.test(value);
const relationshipFields=['thread_id','root_id','parent_id'];
const digestContext=(binding,event)=>digest(JSON.stringify(['native-context-v2',bindingSnapshot(binding),event.message_id??event.id,
  event.thread_id??null,event.root_id??null,event.parent_id??null]));
function verifyMessage(binding,id,message){
  if(message?.message_id!==id)throw invalid('native_context_message_mismatch');
  const senders=[message.sender_id,message.sender?.open_id,message.sender?.sender_id?.open_id,
    message.sender?.id_type==='open_id'||/^ou_[A-Za-z0-9_-]+$/.test(message.sender?.id??'')?message.sender?.id:undefined]
    .filter(value=>typeof value==='string');
  if((message.chat_id!==undefined&&message.chat_id!==binding.chat_id)||senders.some(sender=>sender!==binding.allowed_sender_id)
    ||(message.sender?.sender_type&&message.sender.sender_type!=='user'))throw invalid('native_context_binding_mismatch');
  for(const key of relationshipFields){
    const value=message[key];
    if(value!==undefined&&value!==null&&value!==''&&!(key==='thread_id'?topicId(value):nativeId(value)))
      throw invalid('native_context_metadata_invalid');
  }
  return message.chat_id!==undefined&&senders.length>0;
}

function sourceMessage(rows,binding,id){
  if(!Array.isArray(rows)||!rows.length)return;
  const matches=rows.filter(message=>message?.message_id===id);
  if(matches.length!==1)throw invalid('native_context_message_mismatch');
  const message=matches[0];
  if(verifyMessage(binding,id,message))return message;
}

function applyRelationships(binding,event,message,complete){
  const result={...event};
  for(const key of relationshipFields){
    const value=message[key];
    // On a complete response, an omitted field means no relationship.
    if(value)result[key]=value;else if(complete)delete result[key];
  }
  if(complete)result.native_context_verified=digestContext(binding,result);
  else delete result.native_context_verified;
  return result;
}

// Some subscriber compact formats omit native relationships. Enrich only these
// fields from a read-only lookup, never replace the original body/resources.
export async function hydrateNativeContext(binding,event,request){
  const id=event?.message_id??event?.id;
  if(!isBoundJob(binding,{id,event}))throw invalid('native_context_binding_mismatch');
  if(event.synthetic_callback)return event;
  if(!nativeId(id))throw invalid('native_context_source_invalid');
  if(event.native_context_verified===digestContext(binding,event))return event;

  // The raw response carries root/parent/thread together. A successful lookup
  // needs one API request. Validate outside the transport catch so a conflicting
  // identity or malformed relationship cannot be replaced by a second lookup.
  let response;
  try{response=await request(binding,['api','GET',`/open-apis/im/v1/messages/${id}`]);}catch{}
  const raw=sourceMessage(response?.items,binding,id);
  if(raw)return applyRelationships(binding,event,raw,true);

  // An unavailable endpoint or an unsupported response may use the friendly
  // CLI shape. That shape can omit root_id and replace parent_id with reply_to.
  try{response=await request(binding,['im','+messages-mget','--message-ids',id,'--format','json','--no-reactions']);}
  catch{return event;}
  const fallback=sourceMessage(response?.messages,binding,id);
  if(!fallback)return event;
  const relational=fallback.reply_to||fallback.thread_id||fallback.root_id||fallback.parent_id;
  const complete=!relational||(fallback.root_id!==undefined&&fallback.parent_id!==undefined);
  return applyRelationships(binding,event,fallback,complete);
}
