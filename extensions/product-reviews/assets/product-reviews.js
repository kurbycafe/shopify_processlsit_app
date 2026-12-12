(function(){
var C={
de:{empty:'Noch keine Bewertungen. Schreib die erste!',error:'Bewertungen konnten nicht geladen werden.',count:function(n){return n+(n===1?' Bewertung':' Bewertungen');},more:'Mehr anzeigen',photo:'Foto der Bewertung',close:'Schließen',write:'Bewertung schreiben',login:'Anmelden, um eine Bewertung zu schreiben',rating:'Deine Bewertung',star:function(n){return n+' von 5 Sternen';},comment:'Wie hat es dir geschmeckt?',addPhoto:'Foto hinzufügen (optional)',removePhoto:'Foto entfernen',submit:'Bewertung senden',sending:'Wird gesendet…',thanks:'Danke für deine Bewertung!',needRating:'Bitte wähle 1 bis 5 Sterne.',needComment:'Bitte schreib ein paar Worte.',failed:'Die Bewertung konnte nicht gesendet werden. Bitte versuche es erneut.',badPhoto:'Dieses Foto kann nicht verwendet werden.',app:'App',web:'Web'},
en:{empty:'No reviews yet. Be the first!',error:'Could not load reviews.',count:function(n){return n+(n===1?' review':' reviews');},more:'Show more',photo:'Review photo',close:'Close',write:'Write a review',login:'Sign in to write a review',rating:'Your rating',star:function(n){return n+' of 5 stars';},comment:'How did you like it?',addPhoto:'Add a photo (optional)',removePhoto:'Remove photo',submit:'Send review',sending:'Sending…',thanks:'Thanks for your review!',needRating:'Choose 1 to 5 stars.',needComment:'Write a few words.',failed:'Could not send your review. Please try again.',badPhoto:'This photo cannot be used.',app:'App',web:'Web'},
ko:{empty:'아직 리뷰가 없어요. 첫 리뷰를 남겨주세요!',error:'리뷰를 불러오지 못했어요.',count:function(n){return '리뷰 '+n+'개';},more:'더 보기',photo:'리뷰 사진',close:'닫기',write:'리뷰 쓰기',login:'로그인하고 리뷰 쓰기',rating:'별점',star:function(n){return '별 '+n+'개';},comment:'맛은 어떠셨나요?',addPhoto:'사진 추가 (선택)',removePhoto:'사진 삭제',submit:'리뷰 등록',sending:'등록하는 중…',thanks:'리뷰를 남겨주셔서 고마워요!',needRating:'별점을 골라주세요.',needComment:'한두 마디 남겨주세요.',failed:'리뷰를 등록하지 못했어요. 다시 시도해주세요.',badPhoto:'이 사진은 쓸 수 없어요.',app:'앱',web:'웹'}
};
var S='<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L10 14.9l-5.2 2.7 1-5.8L1.6 7.7l5.8-.8z"/></svg>';
var M={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
var q=function(el,s){return el.querySelector(s);},a=function(el,k){return el.getAttribute(k);};
var e=function(v){return String(v==null?'':v).replace(/[&<>"']/g,function(ch){return M[ch];});};
function stars(r){var h='',i=1;for(;i<=5;i++)h+='<span class="dw-star'+(i<=Math.round(r)?' is-on':'')+'">'+S+'</span>';return '<span class="dw-stars" role="img" aria-label="'+r.toFixed(1)+' / 5">'+h+'</span>';}
function safeImg(s){return typeof s==='string'&&(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)||/^https:\/\//.test(s))?s:null;}
function card(r,c){
var img=safeImg(r.image);
return '<article class="dw-review">'+(img?'<button type="button" class="dw-review__photo" data-photo="'+e(img)+'" aria-label="'+e(c.photo)+'"><img src="'+e(img)+'" alt="" loading="lazy" decoding="async"></button>':'')+'<div class="dw-review__body">'+(r.rating?stars(r.rating):'')+'<p class="dw-review__text">'+e(r.comment)+'</p><p class="dw-review__meta">'+e(r.userName)+' · '+e(r.date)+' · '+e(r.source==='web'?c.web:c.app)+'</p></div></article>';
}
function render(root,rows,c){
var list=q(root,'.dw-reviews__list'),sum=q(root,'.dw-reviews__summary'),lim=parseInt(a(root,'data-limit'),10)||6,old=q(root,'.dw-reviews__more');
list.innerHTML='';if(old)old.remove();
if(!rows.length){sum.hidden=true;list.innerHTML='<p class="dw-reviews__empty">'+e(c.empty)+'</p>';return;}
var rated=rows.filter(function(r){return r.rating;});
if(rated.length){var avg=rated.reduce(function(s,r){return s+r.rating;},0)/rated.length;sum.innerHTML='<strong class="dw-reviews__average">'+avg.toFixed(1)+'</strong>'+stars(avg)+'<span>'+e(c.count(rows.length))+'</span>';sum.hidden=false;}
var n=0;
function more(){
list.insertAdjacentHTML('beforeend',rows.slice(n,n+lim).map(function(r){return card(r,c);}).join(''));
n=Math.min(rows.length,n+lim);
var b=q(root,'.dw-reviews__more');if(b)b.remove();
if(n<rows.length){list.insertAdjacentHTML('afterend','<button type="button" class="dw-reviews__more">'+e(c.more)+'</button>');q(root,'.dw-reviews__more').onclick=more;}
}
more();
}
function openPhoto(src,c){
var d=document.createElement('dialog');d.className='dw-reviews__lightbox';
d.innerHTML='<img src="'+e(src)+'" alt=""><button type="button" aria-label="'+e(c.close)+'">×</button>';
d.onclick=function(ev){if(ev.target===d||ev.target.tagName==='BUTTON')d.close();};
d.onclose=function(){d.remove();};
document.body.appendChild(d);if(d.showModal)d.showModal();else d.setAttribute('open','');
}
function shrink(file){
return new Promise(function(res,rej){
var fr=new FileReader();fr.onerror=rej;
fr.onload=function(){
var img=new Image();img.onerror=rej;
img.onload=function(){
var sz=1000,ql=0.8,t=0;
for(;t<6;t++){
var sc=Math.min(1,sz/Math.max(img.width,img.height)),cv=document.createElement('canvas');
cv.width=Math.round(img.width*sc);cv.height=Math.round(img.height*sc);
cv.getContext('2d').drawImage(img,0,0,cv.width,cv.height);
var u=cv.toDataURL('image/jpeg',ql);
if(u.length<190000)return res(u);
sz=Math.round(sz*0.8);ql=Math.max(0.5,ql-0.08);
}
rej(new Error('too large'));
};
img.src=fr.result;
};
fr.readAsDataURL(file);
});
}
function writeForm(root,c,reload){
var box=q(root,'.dw-reviews__write');
if(!a(root,'data-signed-in')){box.innerHTML='<a class="dw-reviews__login" href="'+e(a(root,'data-login-url'))+'">'+e(c.login)+'</a>';return;}
box.innerHTML='<button type="button" class="dw-reviews__open">'+e(c.write)+'</button>';
q(box,'.dw-reviews__open').onclick=function(){
var rating=0,image=null,btns='',i=1;
for(;i<=5;i++)btns+='<button type="button" class="dw-star dw-star--pick" data-value="'+i+'" aria-label="'+e(c.star(i))+'" aria-pressed="false">'+S+'</button>';
box.innerHTML='<form class="dw-reviews__form" novalidate><fieldset class="dw-reviews__rating"><legend>'+e(c.rating)+'</legend>'+btns+'</fieldset><label class="dw-reviews__label">'+e(c.comment)+'<textarea name="comment" rows="4" maxlength="2000" required></textarea></label><div class="dw-reviews__photo-pick"><label class="dw-reviews__file">'+e(c.addPhoto)+'<input type="file" accept="image/jpeg,image/png,image/webp" hidden></label><span class="dw-reviews__preview"></span></div><p class="dw-reviews__error" role="alert" hidden></p><button type="submit" class="dw-reviews__submit">'+e(c.submit)+'</button></form>';
var form=q(box,'form'),err=q(form,'.dw-reviews__error'),showErr=function(m){err.textContent=m;err.hidden=!m;};
var picks=form.querySelectorAll('.dw-star--pick');
picks.forEach(function(b){b.onclick=function(){
rating=Number(a(b,'data-value'));
picks.forEach(function(o){var v=Number(a(o,'data-value'));o.classList.toggle('is-on',v<=rating);o.setAttribute('aria-pressed',String(v===rating));});
showErr('');
};});
var prev=q(form,'.dw-reviews__preview');
q(form,'input[type=file]').onchange=function(ev){
var f=ev.target.files&&ev.target.files[0];if(!f)return;
shrink(f).then(function(u){
image=u;prev.innerHTML='<img src="'+e(u)+'" alt=""><button type="button" aria-label="'+e(c.removePhoto)+'">×</button>';
q(prev,'button').onclick=function(){image=null;prev.innerHTML='';ev.target.value='';};showErr('');
}).catch(function(){showErr(c.badPhoto);});
};
form.onsubmit=function(ev){
ev.preventDefault();var comment=form.comment.value.trim();
if(!rating)return showErr(c.needRating);if(!comment)return showErr(c.needComment);
var sub=q(form,'.dw-reviews__submit'),title=a(root,'data-product-title')||'';
sub.disabled=true;sub.textContent=c.sending;
fetch(a(root,'data-api')+'/reviews',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({productId:a(root,'data-product-id'),productTitle:title,dishName:title.slice(0,200),rating:rating,comment:comment,image:image})})
.then(function(r){return r.json();}).then(function(res){if(!res||res.success!==true)throw new Error('failed');box.innerHTML='<p class="dw-reviews__thanks">'+e(c.thanks)+'</p>';reload();})
.catch(function(){sub.disabled=false;sub.textContent=c.submit;showErr(c.failed);});
};
q(form,'textarea').focus();
};
}
function init(root){
if(a(root,'data-ready'))return;root.setAttribute('data-ready','1');
var c=C[(a(root,'data-lang')||'de').slice(0,2)]||C.de,api=(a(root,'data-api')||'').replace(/\/$/,''),pid=a(root,'data-product-id');
root.addEventListener('click',function(ev){var p=ev.target.closest('[data-photo]');if(p)openPhoto(a(p,'data-photo'),c);});
function load(){
fetch(api+'/reviews?productId='+encodeURIComponent(pid),{headers:{Accept:'application/json'}})
.then(function(r){return r.json();}).then(function(res){
if(!res||res.success!==true)throw new Error('unavailable');
render(root,(res.data&&res.data.reviews||[]).filter(function(r){return r.productId===pid;}),c);
}).catch(function(){q(root,'.dw-reviews__list').innerHTML='<p class="dw-reviews__empty">'+e(c.error)+'</p>';});
}
writeForm(root,c,load);load();
}
function start(){document.querySelectorAll('[data-dw-reviews]').forEach(init);}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();
document.addEventListener('shopify:section:load',start);
})();
