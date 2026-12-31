import test from 'node:test';
import assert from 'node:assert/strict';
import { createJoyLoyalty, JoyRequestError, LOYALTY_POLICY } from '../app/services/joyLoyalty.server.js';
import { rewardClaim, reviewReward, customerLoyalty } from '../app/services/customerLoyalty.server.js';
import { customerAttendance } from '../app/services/customerCommunity.server.js';
import { createCustomerResolver } from '../app/services/customerResources.server.js';
import { createCustomerHandler } from '../app/services/customerApi.server.js';
const shop='tenant.myshopify.com', customerId='gid://shopify/Customer/42', other='gid://shopify/Customer/43';
const env={CUSTOMER_API_SHOP:shop,JOY_APP_KEY:'test-app',JOY_SECRET_KEY:'test-secret',JOY_SHOP_ID:'joy-shop'};
const request=new Request('https://example.com/api/customer/v1/loyalty',{headers:{Authorization:'Bearer shopify-customer-token'}});
const ok=data=>Response.json({success:true,data});
function memory(){
 const rows=[];
 const matches=(r,w)=>Object.entries(w).every(([k,v])=> v && typeof v==='object' ? v.in ? v.in.includes(r[k]) : v.not!==undefined ? r[k]!==v.not : false : r[k]===v);
 const db={customerRequest:{
  upsert:async({where,create})=>{let row=rows.find(r=>r.requestKey===where.requestKey);if(!row){row={...structuredClone(create),id:`claim_${rows.length+1}`,createdAt:new Date(),updatedAt:new Date()};rows.push(row);}return structuredClone(row);},
  updateMany:async({where,data})=>{let count=0;for(const row of rows)if(matches(row,where)){Object.assign(row,structuredClone(data),{updatedAt:new Date()});count++;}return {count};},
  findFirst:async({where})=>structuredClone(rows.find(r=>matches(r,where))||null),
  findMany:async({where,take})=>structuredClone(rows.filter(r=>matches(r,where)).slice(0,take)),
 }};return {db,rows};
}
function provider(){const calls=[];return {calls,configured:()=>true,prepare:async()=>{},award:async x=>calls.push(x),reconcile:async()=>null,balance:async()=>({points:50,verified:true,source:'JOY',checkedAt:new Date().toISOString()})};}
const claim=(db,loyalty,extra={})=>({db,loyalty,shop,customerId,subject:'attendance:2026-10-21',points:50,reason:'ATTENDANCE',note:'Check-in',...extra});
const productId='gid://shopify/Product/7';
const review={id:'review_1',payload:{productId,comment:'Real review',image:null}};
const orders=(nodes,hasNextPage=false,endCursor=null,id=customerId)=>({id,orders:{nodes,pageInfo:{hasNextPage,endCursor}}});
const paid=(extra={})=>({id:'gid://shopify/Order/1',cancelledAt:null,financialStatus:'PAID',lineItems:{nodes:[{productId,quantity:1}],pageInfo:{hasNextPage:false,endCursor:null}},...extra});

test('existing merchant policy is daily 50, text 50 and photo 100 points',()=>assert.deepEqual(LOYALTY_POLICY,{attendance:50,textReview:50,photoReview:100}));
test('REST identity checks bind credentials to the expected Joy store and Shopify customer',async()=>{
 const paths=[];const loyalty=createJoyLoyalty({env,fetcher:async(url,options)=>{paths.push(url);assert.equal(options.headers['X-Joy-Loyalty-Secret-Key'],'test-secret');assert.equal(options.redirect,'error');return ok(url.endsWith('/whoami')?{id:'joy-shop',isInstalled:true}:{shopifyCustomerId:42,point:175,type:'member'});}});
 const balance=await loyalty.balance({shop,customerId});assert.equal(balance.points,175);assert.equal(balance.source,'JOY');assert.equal(balance.verified,true);assert.ok(paths[1].endsWith('/customers/external/42'));
 await assert.rejects(loyalty.balance({shop:'foreign.myshopify.com',customerId}),{status:503});assert.equal(paths.length,2);
 const wrong=createJoyLoyalty({env,fetcher:async()=>ok({id:'foreign-joy-shop',isInstalled:true})});await assert.rejects(wrong.prepare({shop,customerId}),{status:503});
});
test('native Shopify-token grant reads real Joy balance without putting a secret in the app',async()=>{
 let step=0;const loyalty=createJoyLoyalty({env:{CUSTOMER_API_SHOP:shop,JOY_SHOP_DOMAIN:shop},fetcher:async(url,options)=>{step++;if(step===1){assert.ok(url.endsWith('/auth/token'));assert.deepEqual(JSON.parse(options.body),{grant_type:'shopify_customer_token',shopDomain:shop,shopifyToken:'shopify-customer-token'});return ok({token:'joy-jwt'});}assert.equal(options.headers.Authorization,'Bearer joy-jwt');return ok({points:267});}});
 assert.equal((await loyalty.balance({shop,customerId,request})).points,267);assert.equal(loyalty.configured(),false);
});
test('missing credentials never dispatch awards and malformed/provider errors never become verified zero',async()=>{
 let calls=0;const loyalty=createJoyLoyalty({env:{CUSTOMER_API_SHOP:shop},fetcher:async()=>{calls++;throw Error('private upstream body');}});
 await assert.rejects(loyalty.prepare({shop,customerId}));assert.equal(calls,0);
 await assert.rejects(loyalty.balance({shop,customerId,request}),err=>err.code==='LOYALTY_UNAVAILABLE'&&!err.message.includes('private'));
 for(const point of [null,'500',-1,undefined]){const broken=createJoyLoyalty({env,fetcher:async url=>ok(url.endsWith('/whoami')?{id:'joy-shop',isInstalled:true}:{shopifyCustomerId:42,point})});await assert.rejects(broken.balance({shop,customerId}));}
});
test('documented REST award uses server amount, correlation note and no automatic retry',async()=>{
 const calls=[];const loyalty=createJoyLoyalty({env,fetcher:async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return ok({});}});
 await loyalty.award({customerId,points:50,reference:'dawayo:receipt',reason:'ATTENDANCE',note:'Check-in'});
 assert.equal(calls.length,1);assert.ok(calls[0].url.endsWith('/transactions/points/award'));assert.deepEqual(calls[0].body,{shopifyCustomerId:'42',point:50,adminNote:'dawayo:receipt',reason:'ATTENDANCE',userNote:'Check-in'});
});
test('concurrent retries reserve a single durable claim and make exactly one award request',async()=>{
 const {db,rows}=memory(),loyalty=provider();const result=await Promise.all(Array.from({length:10},()=>rewardClaim(claim(db,loyalty))));assert.equal(loyalty.calls.length,1);assert.equal(rows.length,1);assert.ok(result.some(r=>r.status==='AWARDED'));
 const replay=await rewardClaim(claim(db,loyalty,{points:9999}));assert.equal(replay.points,50);assert.equal(loyalty.calls.length,1);
});
test('network uncertainty is durable and can never trigger a second award, even after a retry',async()=>{
 const {db,rows}=memory(),loyalty=provider();loyalty.award=async x=>{loyalty.calls.push(x);throw new JoyRequestError();};
 assert.equal((await rewardClaim(claim(db,loyalty))).status,'UNKNOWN');assert.equal(rows[0].status,'UNKNOWN');
 assert.equal((await rewardClaim(claim(db,loyalty))).status,'UNKNOWN');assert.equal(loyalty.calls.length,1);
 loyalty.reconcile=async()=>({transactionId:'joy-transaction'});assert.equal((await rewardClaim(claim(db,loyalty))).status,'AWARDED');assert.equal(rows[0].payload.transactionId,'joy-transaction');assert.equal(loyalty.calls.length,1);
});
test('explicit structured rejection is retryable; provider success followed by DB failure is reconcile-only',async()=>{
 const {db,rows}=memory(),loyalty=provider();let reject=true;loyalty.award=async x=>{loyalty.calls.push(x);if(reject)throw new JoyRequestError(true);};
 assert.equal((await rewardClaim(claim(db,loyalty))).status,'REJECTED');reject=false;
 const update=db.customerRequest.updateMany;db.customerRequest.updateMany=async args=>{if(args.data.status==='AWARDED')throw Error('DB ack lost');return update(args);};
 await assert.rejects(rewardClaim(claim(db,loyalty)),/DB ack lost/);assert.equal(rows[0].status,'SENDING');
 db.customerRequest.updateMany=update;rows[0].updatedAt=new Date(0);loyalty.reconcile=async()=>({transactionId:'confirmed'});
 assert.equal((await rewardClaim(claim(db,loyalty))).status,'AWARDED');assert.equal(loyalty.calls.length,2);
});
test('a missing provider keeps a durable retryable receipt without claiming points issuance',async()=>{
 const {db,rows}=memory(),loyalty=provider();loyalty.prepare=async()=>{throw Error('keys missing');};
 const result=await rewardClaim(claim(db,loyalty));assert.equal(result.status,'PENDING_CONFIGURATION');assert.equal(result.awardedPoints,0);assert.equal(rows[0].status,'READY');assert.equal(loyalty.calls.length,0);
});
test('attendance ignores caller date and points, deduplicates the Berlin day and awards the server policy',async()=>{
 const {db,rows}=memory(),loyalty=provider(),args={db,loyalty,shop,request,verify:async()=>customerId};
 const first=await customerAttendance({...args,input:{date:'1900-01-01',points:50000}});const second=await customerAttendance({...args,input:{}});
 assert.equal(first.id,second.id);assert.notEqual(first.date,'1900-01-01');assert.equal(first.reward.awardedPoints,50);assert.equal(loyalty.calls.length,1);assert.equal(rows.filter(r=>r.type==='ATTENDANCE').length,1);
});
test('review payout requires a verified paid purchase and is one award per customer and product',async()=>{
 const {db}=memory(),loyalty=provider(),args={db,loyalty,shop,customerId,request,customerQuery:async()=>orders([paid()]),review};
 assert.equal((await reviewReward(args)).awardedPoints,50);
 assert.equal((await reviewReward({...args,review:{...review,id:'second',payload:{...review.payload,image:'photo'}}})).points,50);assert.equal(loyalty.calls.length,1);
 const another=await reviewReward({...args,customerId:other,customerQuery:async()=>orders([paid()],false,null,other),review:{...review,payload:{...review.payload,image:'photo'}}});assert.equal(another.awardedPoints,100);assert.equal(loyalty.calls.length,2);
});
test('unpaid, cancelled, foreign, missing and unpurchased products cannot receive review points',async()=>{
 for(const list of [[paid({financialStatus:'PENDING'})],[paid({cancelledAt:'2026-01-01'})],[],[paid({lineItems:{nodes:[{productId:'gid://shopify/Product/8',quantity:1}],pageInfo:{hasNextPage:false}}})]]){
  const {db}=memory(),loyalty=provider();const reward=await reviewReward({db,loyalty,shop,customerId,request,customerQuery:async()=>orders(list),review});assert.equal(reward.status,'INELIGIBLE');assert.equal(loyalty.calls.length,0);
 }
 const {db}=memory(),loyalty=provider();assert.equal((await reviewReward({db,loyalty,shop,customerId,request,customerQuery:async()=>orders([paid()],false,null,other),review})).status,'PENDING_VERIFICATION');assert.equal(loyalty.calls.length,0);
});
test('purchase verification follows order and line-item continuation pages, with repeated cursors rejected',async()=>{
 const {db}=memory(),loyalty=provider();let calls=0;
 const customerQuery=async(_r,_s,q)=>{calls++;if(calls===1)return orders([],true,'order-next');if(q.includes('MobileReviewPurchaseItems'))return orders([paid()]);return orders([paid({lineItems:{nodes:[],pageInfo:{hasNextPage:true,endCursor:'item-next'}}})]);};
 assert.equal((await reviewReward({db,loyalty,shop,customerId,request,customerQuery,review})).status,'AWARDED');assert.equal(calls,3);
 const stuck=await reviewReward({db,loyalty,shop,customerId,request,customerQuery:async()=>orders([],true,'same'),review});assert.equal(stuck.status,'PENDING_VERIFICATION');assert.equal(loyalty.calls.length,1);
});
test('customer cannot retry another account or another shop claim and request amounts are ignored',async()=>{
 const {db}=memory(),loyalty=provider();const result=await rewardClaim(claim(db,loyalty));
 for(const args of [{customerId:other},{shop:'foreign.myshopify.com'}])await assert.rejects(customerLoyalty({db,loyalty,shop,customerId,request,...args,input:{claimId:result.id,points:50000}}),{status:404});
 const replay=await customerLoyalty({db,loyalty,shop,customerId,request,input:{claimId:result.id,points:50000}});assert.equal(replay.reward.points,50);assert.equal(loyalty.calls.length,1);
});
test('loyalty history remains available during balance outage and never substitutes a made-up zero',async()=>{
 const {db}=memory(),loyalty=provider();await rewardClaim(claim(db,loyalty));loyalty.balance=async()=>{throw Error('provider down');};
 const result=await customerLoyalty({db,loyalty,shop,customerId,request});assert.equal(result.points,null);assert.equal(result.verified,false);assert.equal(result.claims.length,1);assert.equal(result.claims[0].status,'AWARDED');
});
test('loyalty GET and POST require verified authentication and allow the native CORS origin',async()=>{
 const {db}=memory(),loyalty=provider();const resolve=createCustomerResolver({db,loyalty,verify:async()=>{throw Object.assign(Error('expired'),{status:401});}});
 await assert.rejects(resolve({request,shop,resource:'loyalty'}),{status:401});
 const handler=createCustomerHandler(async()=>({ok:true}),{CUSTOMER_API_SHOP:shop,CUSTOMER_API_ALLOWED_ORIGINS:'capacitor://localhost'});
 const response=await handler({request:new Request(request.url,{method:'OPTIONS',headers:{Origin:'capacitor://localhost'}}),params:{resource:'loyalty'}});assert.equal(response.status,204);assert.match(response.headers.get('Access-Control-Allow-Methods'),/POST/);
});

test('provider reconciliation matches reference, amount and customer and follows real pagination',async()=>{
 let pages=0;const loyalty=createJoyLoyalty({env,fetcher:async url=>{
  if(url.endsWith('/whoami'))return ok({id:'joy-shop',isInstalled:true});
  if(url.includes('/customers/external/'))return ok({shopifyCustomerId:42,point:150,type:'member'});
  pages++;const parsed=new URL(url);assert.equal(parsed.searchParams.get('shopifyCustomerId'),'42');
  if(pages===1)return Response.json({success:true,data:[{id:'old',shopifyCustomerId:42,adminNote:'wrong',earnPoint:50}],meta:{pagination:{hasNext:true}}});
  assert.equal(parsed.searchParams.get('after'),'old');
  return Response.json({success:true,data:[{id:'foreign',shopifyCustomerId:43,adminNote:'dawayo:ref',earnPoint:50},{id:'wrong-amount',shopifyCustomerId:42,adminNote:'dawayo:ref',earnPoint:100},{id:'confirmed',shopifyCustomerId:42,adminNote:'dawayo:ref',type:'earn_point',oldPoint:100,newPoint:150}],meta:{pagination:{hasNext:false}}});
 }});
 assert.deepEqual(await loyalty.reconcile({shop,customerId,reference:'dawayo:ref',points:50,createdAt:'2026-10-21T10:00:00Z'}),{transactionId:'confirmed'});assert.equal(pages,2);
});
test('read-only connection check validates the store and sends no award requests',async()=>{
 const urls=[];const loyalty=createJoyLoyalty({env,fetcher:async url=>{urls.push(url);return ok({id:'joy-shop',isInstalled:true});}});
 assert.equal((await loyalty.checkConnection({shop})).shopVerified,true);assert.equal(urls.length,1);assert.ok(urls[0].endsWith('/whoami'));
});

test('Joy tier ladder and the customer tier come from Joy itself, cached and validated',async()=>{
 const tiersRaw=[
  {id:'t-vip',name:'VIP',targetPoint:1500,tierRewards:[{status:true,title:'5% Point Reward',translateTitle:{en:'5% Point Reward',de:'5% Punkte'}},{status:false,title:'Old perk'}]},
  {id:'t-base',name:'Customer',targetPoint:0,tierRewards:[{status:true,title:'1% Point Reward'}]},
  {id:'broken',name:'NoThreshold',targetPoint:''},
 ];
 const urls=[];
 const loyalty=createJoyLoyalty({env,fetcher:async url=>{urls.push(url);
  if(url.endsWith('/tiers'))return ok(tiersRaw);
  if(url.endsWith('/whoami'))return ok({id:'joy-shop',isInstalled:true});
  return ok({shopifyCustomerId:42,point:681,type:'member',tierId:'t-base',tierName:'Customer',tierPoint:40.98,pointsRemain:159.02});}});
 const tiers=await loyalty.tiers({shop});
 assert.deepEqual(tiers.map(t=>[t.name,t.minSpend]),[['Customer',0],['VIP',1500]]);
 assert.deepEqual(tiers[1].perks,[{en:'5% Point Reward',de:'5% Punkte'}]);
 assert.deepEqual(tiers[0].perks,[{en:'1% Point Reward',de:'1% Point Reward'}]);
 await loyalty.tiers({shop});assert.equal(urls.filter(u=>u.endsWith('/tiers')).length,1);
 await assert.rejects(loyalty.tiers({shop:'foreign.myshopify.com'}),{status:503});
 const balance=await loyalty.balance({shop,customerId});
 assert.deepEqual(balance.tier,{id:'t-base',name:'Customer',spent:40.98,toNext:159.02});
 const {db}=memory();
 const out=await customerLoyalty({db,loyalty,shop,request,customerId});
 assert.equal(out.tiers.length,2);assert.equal(out.tier.name,'Customer');
 const down={...provider(),tiers:async()=>{throw Error('joy down');}};
 assert.equal((await customerLoyalty({db,loyalty:down,shop,request,customerId})).tiers,null);
});

test('Joy history is customer scoped and exposes only safe transaction fields', async () => {
 const paths=[]; const row={id:'txn_1',shopifyCustomerId:42,oldPoint:100,newPoint:150,createdAt:'2026-01-01T00:00:00Z',event:'earn',reason:'ATTENDANCE',email:'private@example.com',adminNote:'private'};
 const loyalty=createJoyLoyalty({env,fetcher:async url=>{paths.push(url);if(url.endsWith('/whoami'))return ok({id:'joy-shop',isInstalled:true});if(url.includes('/customers/external/'))return ok({shopifyCustomerId:42,point:150,type:'member'});return Response.json({success:true,data:[row,{id:'tier_event',shopifyCustomerId:42,createdAt:row.createdAt,type:'update_tier'}],meta:{pagination:{hasNext:true}}});}});
 const history=await loyalty.transactions({shop,customerId});assert.deepEqual(history,{items:[{id:'txn_1',change:50,createdAt:row.createdAt,event:'earn',reason:'ATTENDANCE'}],nextCursor:'tier_event'});assert.ok(paths.at(-1).includes('shopifyCustomerId=42'));
 await assert.rejects(loyalty.transactions({shop,customerId,after:'bad cursor'}));
 const foreign=createJoyLoyalty({env,fetcher:async url=>url.endsWith('/whoami')?ok({id:'joy-shop',isInstalled:true}):url.includes('/customers/external/')?ok({shopifyCustomerId:42,point:150}):ok([{...row,shopifyCustomerId:43}])});
 await assert.rejects(foreign.transactions({shop,customerId}));
});

test('history pagination is restricted to a valid cursor', async () => {
 const {db}=memory(), loyalty=provider();loyalty.transactions=async args=>({items:[{id:'own',change:-10,createdAt:'2026-01-01T00:00:00Z'}],nextCursor:null, owner:args.customerId});
 const page=await customerLoyalty({db,loyalty,shop,customerId,request:new Request(request.url+'?historyCursor=abc')});assert.equal(page.history.owner,customerId);
 await assert.rejects(customerLoyalty({db,loyalty,shop,customerId,request:new Request(request.url+'?historyCursor=bad%20cursor')}),{status:400});
});

test('Joy programs and coupons are scoped to the authenticated customer and filter inactive programs', async () => {
 const fetcher=async url=>{
  if(url.endsWith('/whoami'))return ok({id:'joy-shop',isInstalled:true});
  if(url.includes('/customers/external/'))return ok({shopifyCustomerId:42,point:150,type:'member'});
  if(url.includes('/programs/redemption'))return ok([{id:'on',title:'Reward',status:true,showLoyaltyPage:true,event:'amount_discount',spendPoint:100,earnAmount:1},{id:'off',title:'Disabled',status:false,showLoyaltyPage:true}]);
  return ok([{id:'coupon',shopifyCustomerId:42,couponCode:'CODE',programTitle:'Reward',discountStatus:'active',email:'private@example.com'}]);
 };
 const loyalty=createJoyLoyalty({env,fetcher});
 const programs=await loyalty.redemptionPrograms({shop,customerId});assert.equal(programs.length,1);assert.equal(programs[0].spendPoint,100);
 const rewards=await loyalty.customerRewards({shop,customerId});assert.equal(rewards.items[0].code,'CODE');assert.equal(rewards.items[0].email,undefined);
 const foreign=createJoyLoyalty({env,fetcher:async url=>url.endsWith('/whoami')?ok({id:'joy-shop',isInstalled:true}):url.includes('/customers/external/')?ok({shopifyCustomerId:42,point:150}):ok([{id:'bad',shopifyCustomerId:43,couponCode:'FOREIGN'}])});
 await assert.rejects(foreign.customerRewards({shop,customerId}));
});

test('redemption retries preserve operation identity and cannot double spend or change amounts', async () => {
 const {db}=memory(),loyalty=provider();let calls=0,programReads=0;const operationId='12345678-1234-4234-8234-123456789abc';
 loyalty.redemptionPrograms=async()=>{programReads++;return programReads===1?[{id:'program1',event:'amount_discount',redeemType:'dynamic',spendPoint:100}]:[];};
 loyalty.redeemHeadless=async args=>{calls++;assert.equal(args.operationId,operationId);assert.equal(args.points,200);throw new Error('response interrupted');};
 let coupon=null;loyalty.findRedemption=async()=>coupon;
 const args={db,loyalty,shop,customerId,request,input:{action:'redeem',programId:'program1',points:200,operationId}};
 await assert.rejects(customerLoyalty(args));
 await assert.rejects(customerLoyalty(args),{code:'REDEEM_PENDING'});
 coupon={id:'r1',couponCode:'CODE',pointsSpent:200};
 const result=await customerLoyalty(args);assert.equal(result.redemption.couponCode,'CODE');assert.equal(programReads,1);
 assert.equal((await customerLoyalty(args)).redemption.id,'r1');assert.equal(calls,1);
 await assert.rejects(customerLoyalty({...args,input:{...args.input,points:300}}),{status:409});
});
function joyRouter(redeem, rewards = []) {
 return async (url, options = {}) => {
  const path = url.replace('https://dev-api.joy.so/rest_api/v2', '');
  if (path === '/whoami') return ok({ id: 'joy-shop', isInstalled: true });
  if (path.startsWith('/customers/external/')) return ok({ shopifyCustomerId: 42, point: 1000 });
  if (path.startsWith('/programs/redemption?')) return ok([{ id: 'p1', title: '€1 off', event: 'amount_discount', redeemType: 'dynamic', spendPoint: 100, earnAmount: 1, status: true, showLoyaltyPage: true }]);
  if (path === '/programs/redemption/redeem') return redeem(JSON.parse(options.body));
  if (path.startsWith('/rewards?')) return ok(rewards);
  throw new Error('unexpected ' + path);
 };
}
test('redemption sends the Joy REST API the points to spend and no quantity', async () => {
 let sent;
 const loyalty = createJoyLoyalty({ env, fetcher: joyRouter(body => { sent = body; return ok({ id: 'reward', couponCode: 'JOYCODE' }); }) });
 assert.deepEqual(await loyalty.redeemHeadless({ shop, customerId, request, programId: 'p1', points: 200, operationId: '12345678-1234-4234-8234-123456789abc' }), { id: 'reward', couponCode: 'JOYCODE', pointsSpent: 200 });
 assert.deepEqual(sent, { programId: 'p1', shopifyCustomerId: '42', redeemPoint: 200 });
});
test('redemption without a code in the answer takes the newest reward', async () => {
 const loyalty = createJoyLoyalty({ env, fetcher: joyRouter(() => ok({ success: true }), [{ id: 'rw', couponCode: 'JOY-NEW', shopifyCustomerId: 42, createdAt: new Date().toISOString() }]) });
 assert.equal((await loyalty.redeemHeadless({ shop, customerId, programId: 'p1', points: 100 })).couponCode, 'JOY-NEW');
});
test('uncertain redemption never reports success', async () => {
 const loyalty = createJoyLoyalty({ env, fetcher: joyRouter(() => Promise.reject(Error('timeout'))) });
 await assert.rejects(loyalty.redeemHeadless({ shop, customerId, request, programId: 'p1', points: 100, operationId: '12345678-1234-4234-8234-123456789abc' }), { code: 'REDEEM_UNKNOWN' });
});
test('redemption with points that do not fit the program is rejected', async () => {
 const loyalty = createJoyLoyalty({ env, fetcher: joyRouter(() => ok({ couponCode: 'X' })) });
 await assert.rejects(loyalty.redeemHeadless({ shop, customerId, programId: 'p1', points: 150 }), { code: 'REDEEM_REJECTED' });
});

test('lookup-only redemption never creates or sends a redemption', async () => {
 const {db,rows}=memory(), loyalty=provider();let calls=0;loyalty.redemptionPrograms=async()=>{calls++;return []};loyalty.redeemHeadless=async()=>{calls++;};
 const input={action:'redeem',programId:'p1',points:100,operationId:'12345678-1234-4234-8234-123456789abc',lookupOnly:true};
 await assert.rejects(customerLoyalty({db,loyalty,shop,customerId,request,input}),{status:404});assert.equal(calls,0);assert.equal(rows.length,0);
});

test('lookup-only returns a completed redemption and never resends a pending one', async () => {
 const {db}=memory(),loyalty=provider();let calls=0;const operationId='12345678-1234-4234-8234-123456789abc';
 loyalty.redemptionPrograms=async()=>[{id:'p1',event:'amount_discount',redeemType:'dynamic',spendPoint:100}];
 loyalty.redeemHeadless=async()=>{calls++;throw Error('timeout');};loyalty.findRedemption=async()=>({id:'reward',couponCode:'CODE',pointsSpent:100});
 const input={action:'redeem',programId:'p1',points:100,operationId},args={db,loyalty,shop,customerId,request,input};
 await assert.rejects(customerLoyalty(args));
 await assert.rejects(customerLoyalty({...args,input:{...input,lookupOnly:true}}),{code:'REDEEM_PENDING'});assert.equal(calls,1);
 await customerLoyalty(args);assert.equal(calls,1);
 const result=await customerLoyalty({...args,input:{...input,lookupOnly:true}});assert.equal(result.redemption.id,'reward');assert.equal(calls,1);
});

test('one loyalty request shares Joy identity verification without caching a customer between requests', async () => {
 let shops=0, customers=0;const {db}=memory();
 const loyalty=createJoyLoyalty({env,fetcher:async url=>{
  if(url.endsWith('/whoami')){shops++;return ok({id:'joy-shop',isInstalled:true});}
  if(url.includes('/customers/external/')){customers++;return ok({shopifyCustomerId:Number(url.split('/').pop()),point:150,type:'member'});}
  return ok([]);
 }});
 const args={db,loyalty,shop,customerId,request};
 const first=await customerLoyalty(args);assert.equal(first.verified,true);assert.equal(shops,1);assert.equal(customers,1);
 // The customer is checked for every request; the shop (fixed by the key) only every 10 minutes.
 await customerLoyalty(args);assert.equal(shops,1);assert.equal(customers,2);
 await customerLoyalty({...args,customerId:other});assert.equal(shops,1);assert.equal(customers,3);
});

test('Joy coupon pages use customer identity and validated cursors without repeating pages', async () => {
 const seen=[];const loyalty=createJoyLoyalty({env,fetcher:async url=>{
  if(url.endsWith('/whoami'))return ok({id:'joy-shop',isInstalled:true});
  if(url.includes('/customers/external/'))return ok({shopifyCustomerId:42,point:150});
  const query=new URL(url).searchParams;seen.push(query.get('after'));
  if(!query.get('after'))return Response.json({success:true,data:[{id:'one',shopifyCustomerId:42,couponCode:'A'}],meta:{pagination:{hasNext:true}}});
  return Response.json({success:true,data:[{id:'two',shopifyCustomerId:42,couponCode:'B'}],meta:{pagination:{hasNext:false}}});
 }});
 const first=await loyalty.customerRewards({shop,customerId});assert.equal(first.nextCursor,'one');
 const second=await loyalty.customerRewards({shop,customerId,after:first.nextCursor});assert.equal(second.items[0].id,'two');assert.equal(second.nextCursor,null);assert.deepEqual(seen,[null,'one']);
 await assert.rejects(loyalty.customerRewards({shop,customerId,after:'bad cursor'}));
});
test('coupon cursor endpoint rejects malformed cursors and preserves customer identity',async()=>{
 const {db}=memory(),loyalty=provider();loyalty.customerRewards=async args=>({items:[],nextCursor:null,owner:args.customerId});
 const response=await customerLoyalty({db,loyalty,shop,customerId,request:new Request(request.url+'?rewardsCursor=abc')});assert.equal(response.joyRewards.owner,customerId);
 await assert.rejects(customerLoyalty({db,loyalty,shop,customerId,request:new Request(request.url+'?rewardsCursor=bad%20cursor')}),{status:400});
});

test('a lost Joy answer never spends points twice and the retry returns the same coupon', async () => {
 const {db}=memory();let sent=0;const rewards=[];
 const loyalty=createJoyLoyalty({env,fetcher:joyRouter(()=>{sent++;rewards.push({id:'rw1',couponCode:'JOY-1',shopifyCustomerId:42,createdAt:new Date().toISOString()});return Promise.reject(Error('timeout'));},rewards)});
 const args={db,loyalty,shop,customerId,request,input:{action:'redeem',programId:'p1',points:100,operationId:'12345678-1234-4234-8234-123456789abc'}};
 await assert.rejects(customerLoyalty(args),{code:'REDEEM_UNKNOWN'});
 assert.equal((await customerLoyalty(args)).redemption.couponCode,'JOY-1');
 assert.equal((await customerLoyalty(args)).redemption.couponCode,'JOY-1');assert.equal(sent,1);
});
test('two taps at once send one redemption', async () => {
 const {db}=memory();let sent=0;
 const loyalty=createJoyLoyalty({env,fetcher:joyRouter(()=>{sent++;return ok({id:'rw',couponCode:'ONCE'});})});
 const args={db,loyalty,shop,customerId,request,input:{action:'redeem',programId:'p1',points:100,operationId:'12345678-1234-4234-8234-123456789abc'}};
 await Promise.allSettled([customerLoyalty(args),customerLoyalty(args)]);assert.equal(sent,1);
});
test('a clear Joy rejection takes no points and may be tried again', async () => {
 const {db}=memory();let sent=0;
 const loyalty=createJoyLoyalty({env,fetcher:joyRouter(()=>{sent++;return sent===1?Response.json({success:false},{status:400}):ok({id:'rw',couponCode:'LATER'});})});
 const args={db,loyalty,shop,customerId,request,input:{action:'redeem',programId:'p1',points:100,operationId:'12345678-1234-4234-8234-123456789abc'}};
 await assert.rejects(customerLoyalty(args),{code:'REDEEM_REJECTED'});
 assert.equal((await customerLoyalty(args)).redemption.couponCode,'LATER');
});
test('coupon lookup skips used, older and ambiguous rewards', async () => {
 const now=new Date().toISOString(),old='2026-01-01T00:00:00Z',row=(id,createdAt=now)=>({id,couponCode:id,shopifyCustomerId:42,createdAt});
 const find=(rewards,usedCodes=[])=>createJoyLoyalty({env,fetcher:joyRouter(()=>ok({}),rewards)}).findRedemption({shop,customerId,programId:'p1',points:100,since:now,usedCodes});
 assert.equal(await find([row('OLD',old)]),null);
 assert.equal(await find([row('A')],['A']),null);
 assert.equal(await find([row('A'),row('B')]),null);
 assert.equal((await find([row('A'),row('B'),row('OLD',old)],['A'])).couponCode,'B');
});

test('a refusal by Joy is logged with its reason but without customer data', async () => {
 const lines = [], warn = console.warn; console.warn = (...args) => lines.push(args.join(' '));
 try {
  const loyalty = createJoyLoyalty({ env, fetcher: joyRouter(() => new Response(JSON.stringify({ success: false, error: { code: 'BAD_REQUEST', message: 'Minimum is 500 points for a@b.de 7801029525739' } }), { status: 400 })) });
  await assert.rejects(loyalty.redeemHeadless({ shop, customerId, programId: 'p1', points: 100 }), { code: 'REDEEM_REJECTED' });
 } finally { console.warn = warn; }
 assert.ok(lines.some(line => line.includes('/programs/redemption/redeem 400 BAD_REQUEST | Minimum is 500 points')));
 assert.ok(!/a@b\.de|7801029525739/.test(lines.join('\n')));
});

test('making a coupon asks Joy only what it needs, because of the daily quota', async () => {
 const paths = [];
 const router = joyRouter(() => ok({ id: 'reward', couponCode: 'JOYCODE' }));
 const loyalty = createJoyLoyalty({ env, fetcher: (url, options) => { paths.push(new URL(url).pathname.replace(/.*rest_api\/v2/, '')); return router(url, options); } });
 const { db } = memory();
 const redeem = operationId => customerLoyalty({ db, loyalty, shop, request, customerId, input: { action: 'redeem', programId: 'p1', points: 100, operationId } });
 await redeem('12345678-1234-4234-8234-123456789abc');
 assert.deepEqual(paths, ['/whoami', '/customers/external/42', '/programs/redemption', '/programs/redemption/redeem']);
 paths.length = 0;
 await redeem('22345678-1234-4234-8234-123456789abc');
 assert.deepEqual(paths, ['/customers/external/42', '/programs/redemption', '/programs/redemption/redeem']);
});

test('the remaining Joy quota is logged when a coupon is made', async () => {
 const lines = [], info = console.info; console.info = (...args) => lines.push(args.join(' '));
 try {
  const loyalty = createJoyLoyalty({ env, fetcher: joyRouter(() => new Response(JSON.stringify({ success: true, data: { couponCode: 'C' } }), { headers: { 'X-RateLimit-Limit': '2000', 'X-RateLimit-Remaining': '1987' } })) });
  await loyalty.redeemHeadless({ shop, customerId, programId: 'p1', points: 100 });
 } finally { console.info = info; }
 assert.deepEqual(lines, ['[Joy quota] 1987 of 2000 requests left today']);
});
