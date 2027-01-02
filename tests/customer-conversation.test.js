import test from 'node:test';
import assert from 'node:assert/strict';
import { appendSupportMessage, customerSupportMessage, updateSupportInternal } from '../app/services/customerConversation.server.js';
import { customerRequestHistory } from '../app/services/customerCommunity.server.js';

const shop = 'demo.myshopify.com', customer = 'gid://shopify/Customer/1';
function fixture() {
  const row = { id: 'req1', shop, type: 'SUPPORT', customerId: customer, status: 'REVIEWING', updatedAt: new Date('2026-01-01T00:00:00Z'), payload: { message: '도움이 필요해요', reply: '이전 답변', repliedAt: '2026-01-01T00:00:00Z' } };
  let conflicts = 0;
  const db = { customerRequest: {
    findFirst: async ({where}) => { if (where.id !== row.id || where.shop !== row.shop || (where.customerId && where.customerId !== row.customerId)) return null; return structuredClone(row); },
    updateMany: async ({where, data}) => { if (conflicts > 0) { conflicts--; row.updatedAt = new Date(row.updatedAt.getTime() + 1); return {count:0}; } if (where.updatedAt.getTime() !== row.updatedAt.getTime()) return {count:0}; Object.assign(row, data); row.updatedAt = new Date(row.updatedAt.getTime() + 1); return {count:1}; },
    findMany: async () => [structuredClone(row)], count: async () => 0,
  }};
  return {db, row, conflict: () => {conflicts++;}};
}
test('customer messages are scoped to owner and preserve legacy reply on follow-up', async () => {
 const {db,row,conflict}=fixture(); conflict();
 const request = new Request('https://example.test', {headers:{authorization:'Bearer token'}});
 await assert.rejects(customerSupportMessage({db,shop,request,verify:async()=> 'gid://shopify/Customer/2',input:{requestId:'req1',text:'다른 계정',messageId:'id-1'}}), {status:404});
 const rings=[];
 const args={db,shop,request,verify:async()=>customer,notify:async({id,category})=>{rings.push([id,category]);},input:{requestId:'req1',text:'추가 문의',messageId:'id-1'}};
 await customerSupportMessage(args);
 assert.equal(row.status, 'REQUESTED'); assert.equal(row.payload.conversation.length,2); assert.equal(row.payload.conversation[0].text,'이전 답변');
 const duplicate=await customerSupportMessage(args); assert.equal(duplicate.duplicate,true); assert.equal(row.payload.conversation.length,2);
 await assert.rejects(customerSupportMessage({...args,input:{...args.input,text:'변경'}}),{status:409});
 assert.deepEqual(rings,[['req1','SUPPORT']],'the staff phones ring once per new customer message');
});
test('manager notes never appear in customer request history and messages remain visible', async () => {
 const {db,row}=fixture();
 await updateSupportInternal({db,shop,requestId:'req1',note:'관리자 전용 내용',assignee:'담당자'});
 assert.equal(row.payload.supportInternal.note,'관리자 전용 내용');
 const response=await customerRequestHistory({db,shop,request:new Request('https://example.test'),verify:async()=>customer});
 assert.equal(response.requests[0].payload.supportInternal, undefined);
 assert.equal(response.requests[0].payload.message, '도움이 필요해요');
});
test('admin replies preserve prior conversation and current legacy reply field', async () => {
 const {db,row}=fixture();
 await appendSupportMessage({db,shop,requestId:'req1',sender:'admin',text:'새 답변',messageId:'message-2'});
 assert.equal(row.payload.reply,'새 답변'); assert.equal(row.payload.conversation.length,2); assert.equal(row.status,'REVIEWING');
});

test('retrying a saved reply retries failed notification without duplicating the message', async () => {
 const {db,row}=fixture();let calls=0;
 const enqueue=async()=>{if(++calls===1)throw Error('queue offline');return {queued:true};};
 const args={db,shop,requestId:'req1',sender:'admin',text:'답변',messageId:'retry-1',enqueue};
 const first=await appendSupportMessage(args);
 assert.equal(first.notificationQueued,false);assert.equal(first.notificationReason,'QUEUE_FAILED');
 const retry=await appendSupportMessage(args);
 assert.equal(retry.duplicate,true);assert.equal(retry.notificationQueued,true);
 assert.equal(row.payload.conversation.filter(item=>item.id==='retry-1').length,1);
});

test('disabled notification consent is reported separately from queue failure', async () => {
 const {db}=fixture();
 const result=await appendSupportMessage({db,shop,requestId:'req1',sender:'admin',text:'답변',messageId:'consent-1',enqueue:async()=>({queued:false,reason:'CONSENT_DISABLED'})});
 assert.equal(result.notificationQueued,false);assert.equal(result.notificationReason,'CONSENT_DISABLED');
});

 test('unlinked guest inquiries cannot be falsely sent an in-app reply', async () => {
  const {db,row}=fixture(); row.customerId=null;
  await assert.rejects(appendSupportMessage({db,shop,requestId:'req1',sender:'admin',text:'답변',messageId:'message-3'}), {status:409,code:'CUSTOMER_NOT_LINKED'});
  assert.equal(row.payload.conversation, undefined);
 });

test('customer can attach bounded photos, with idempotency and owner isolation', async () => {
 const {db,row}=fixture();
 const request=new Request('https://example.test');
 const photo='data:image/jpeg;base64,YQ==';
 const input={requestId:'req1',text:'',photos:[photo],messageId:'photo-1'};
 const args={db,shop,request,verify:async()=>customer,input};
 await assert.rejects(customerSupportMessage({...args,verify:async()=> 'gid://shopify/Customer/2'}),{status:404});
 const sent=await customerSupportMessage(args);
 assert.deepEqual(sent.message.photos,[photo]);
 assert.equal(row.status,'REQUESTED');
 assert.equal((await customerSupportMessage(args)).duplicate,true);
 await assert.rejects(customerSupportMessage({...args,input:{...input,photos:['data:image/jpeg;base64,Yg==']}}),{status:409});
 await assert.rejects(customerSupportMessage({...args,input:{...input,messageId:'photo-2',photos:['https://invalid.test/picture.jpg']}}),{status:400});
 await assert.rejects(customerSupportMessage({...args,input:{...input,messageId:'photo-3',photos:[photo,photo,photo,photo]}}),{status:400});
});

test('admin can send a WebP photo without text and customer can see it', async () => {
 const {db}=fixture(); const image='data:image/webp;base64,YWJj';
 const result=await appendSupportMessage({db,shop,requestId:'req1',sender:'admin',text:'',messageId:'admin-photo',photos:[image]});
 assert.equal(result.success,true); assert.deepEqual(result.message.photos,[image]);
 const visible=await customerRequestHistory({db,shop,request:new Request('https://example.test'),verify:async()=>customer});
 assert.deepEqual(visible.requests[0].payload.conversation.at(-1).photos,[image]);
});
