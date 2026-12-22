/* MoneyTracker v2 features: hero dashboard, month-end forecast, insights, health score,
   upcoming bills, quick-add sheet, transaction search, demo data.
   Loaded with `defer` after the main script; wraps renderAll/updateOverview so everything stays in sync. */
(function(){
'use strict';
const $=id=>document.getElementById(id);
const H=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const EN=()=>state?.settings?.language==='en';
const L=(he,en)=>EN()?en:he;
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const D=s=>new Date(s+'T12:00:00');
const iso=d=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
const addDays=(s,n)=>{const d=D(s);d.setDate(d.getDate()+n);return iso(d)};
const prevMonthOf=m=>{const [y,mo]=m.split('-').map(Number);const d=new Date(y,mo-2,1);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')};
const icons=()=>{try{lucide.createIcons()}catch{}};

/* ---------- translations for the static strings added to index.html ---------- */
const NEW_I18N={
 'ערוך יתרת פתיחה':'Edit opening balance','הוצאות 14 ימים אחרונים':'Spending, last 14 days','הקש לעריכה':'Tap to edit',
 'הוספה מפורטת וסריקת קבלה':'Detailed entry & receipt scan','טופס מלא, משפט חופשי או צילום קבלה':'Full form, a free sentence or a receipt photo',
 'חיפוש תנועה...':'Search transactions...','הכל':'All'
};
try{Object.assign(I18N_HE_EN,NEW_I18N);Object.assign(I18N_EN_HE,Object.fromEntries(Object.entries(NEW_I18N).map(([a,b])=>[b,a])));}catch{}

/* ---------- category look ---------- */
const CAT={'אוכל ומזון':['🍔','#f59e0b'],'מגורים וחשבונות':['🏠','#38bdf8'],'תחבורה':['🚗','#a78bfa'],'פנאי ובילויים':['🎬','#f472b6'],'קניות':['🛍️','#fb7185'],
 'משכורת':['💼','#34d399'],'עבודה/פרילנס':['💻','#2dd4bf'],'השקעות':['📈','#4ade80'],'שונות':['✨','#94a3b8']};
window.catColor=c=>(CAT[c]||[0,'#64748b'])[1];
window.catEmoji=(c,type)=>(CAT[c]||[type==='income'?'💰':'🧾'])[0];

/* ---------- numbers for the current month ---------- */
function monthStats(m=currentMonth()){
  const [y,mo]=m.split('-').map(Number),dim=new Date(y,mo,0).getDate();
  const tx=effectiveMonthTx(m);
  const fixed=sum(tx.filter(t=>t.type==='expense'&&t.virtual));
  const variable=sum(tx.filter(t=>t.type==='expense'&&!t.virtual));
  const td=today(),isCur=td.slice(0,7)===m,day=isCur?Number(td.slice(8,10)):dim;
  const budget=Number(getMonthlyBudget(m))||0,income=incomeTotal(m);
  const projected=fixed+(isCur&&day>0?variable/day*dim:variable);
  return {m,dim,day,isCur,budget,income,fixed,variable,expense:fixed+variable,projected,daysLeft:Math.max(0,dim-day),tx};
}
const actualExpenses=()=>state.transactions.filter(t=>t.type==='expense');
const hasData=()=>state.transactions.length>0||Number(state.settings.monthlyBudgetTarget)>0||Number(state.settings.initialBalance)!==0||(state.recurring||[]).length>0;


/* ---------- dynamic colour: the whole UI follows how much of the monthly limit is used ---------- */
const MOOD_KEY='mt_dynamic_color';
const moodOn=()=>{try{return localStorage.getItem(MOOD_KEY)!=='0'}catch{return true}};
const MC={good:[52,211,153],warn:[251,191,36],bad:[251,113,133]};
const mix=(a,b,t)=>a.map((v,i)=>Math.round(v+(b[i]-v)*t));
function moodFor(p){
  if(p<=.55)return {k:'good',rgb:MC.good};
  if(p<=.85)return {k:'good',rgb:mix(MC.good,MC.warn,(p-.55)/.30)};
  if(p<1)return {k:'warn',rgb:mix(MC.warn,MC.bad,(p-.85)/.15)};
  return {k:'bad',rgb:MC.bad};
}
let lastMood=null,lastSpent=null,pendingBurst=false;
function applyMood(st){
  const b=document.body;
  if(!moodOn()||!(st.budget>0)){b.style.removeProperty('--accent');b.dataset.mood='none';const pill=$('hero-mood');if(pill)pill.classList.add('hidden');lastMood=null;return}
  const p=st.expense/st.budget,m=moodFor(p),css=`rgb(${m.rgb.join(',')})`;
  b.style.setProperty('--accent',css);
  const key=p>=1?'bad':p>=.85?'warn':p>=.55?'ok':'good';
  b.dataset.mood=key;
  const pill=$('hero-mood');
  if(pill){
    const txt={good:L('במסלול מצוין','Well within budget'),ok:L('במסלול','On track'),warn:L('קרוב לתקרה','Near the limit'),bad:L('חריגה מהתקציב','Over budget')}[key];
    const left=st.budget-st.expense;
    pill.classList.remove('hidden');
    pill.innerHTML=`<i></i>${H(txt)}${p<1?` · ${H(money(Math.round(left)))} ${L('נשארו','left')}`:` · ${H(money(Math.round(-left)))} ${L('מעל','over')}`}`;
  }
  if(lastMood&&lastMood!==key)pendingBurst=true;
  lastMood=key;
  if(lastSpent!==null&&st.expense!==lastSpent){const c=document.querySelector('.hero-chips .chip.out');if(c){c.classList.remove('flash');void c.offsetWidth;c.classList.add('flash')}}
  lastSpent=st.expense;
}
function burst(){
  const ring=$('hero-ring');if(!ring||matchMedia('(prefers-reduced-motion:reduce)').matches)return;
  for(let i=0;i<2;i++){const d=document.createElement('span');d.className='mood-burst';d.style.animationDelay=(i*.18)+'s';ring.appendChild(d);setTimeout(()=>d.remove(),1700)}
  if(navigator.vibrate)navigator.vibrate(12);
}

/* ---------- hero ---------- */
function ringSVG(pct,color){
  const r=40,C=2*Math.PI*r,off=C*(1-clamp(pct,0,1));
  return `<svg viewBox="0 0 100 100"><circle class="trk" cx="50" cy="50" r="${r}" fill="none" stroke-width="9"/><circle class="bar" cx="50" cy="50" r="${r}" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-dasharray="${C.toFixed(1)}" data-off="${off.toFixed(1)}" stroke-dashoffset="${C.toFixed(1)}" style="color:${color}"/></svg>`;
}
function renderHero(){
  const st=monthStats();
  applyMood(st);
  const pct=st.budget>0?st.expense/st.budget:0;
  const color=(moodOn()||!st.budget)?'var(--accent)':pct<.75?'var(--accent)':pct<1?'var(--neo-warn)':'var(--neo-bad)';
  const ring=$('hero-ring');
  if(ring){
    const key=[Math.round(pct*100),color,EN()].join('|');
    if(ring.dataset.key!==key){
      ring.dataset.key=key;
      ring.innerHTML=ringSVG(pct,color)+`<div class="mid"><b class="amount">${st.budget>0?Math.round(pct*100)+'%':'—'}</b><small>${L('מהתקציב','of budget')}</small></div>`;
      const bar=ring.querySelector('.bar');requestAnimationFrame(()=>requestAnimationFrame(()=>{if(bar)bar.style.strokeDashoffset=bar.dataset.off}));
    }
  }
  // 14-day spending bars
  const td=today(),days=[];for(let i=13;i>=0;i--)days.push(addDays(td,-i));
  const byDay={};actualExpenses().forEach(t=>{byDay[t.date]=(byDay[t.date]||0)+Number(t.amount||0)});
  const vals=days.map(d=>byDay[d]||0),mx=Math.max(...vals,1);
  const sp=$('hero-spark');
  if(sp){const key=vals.join(',');if(sp.dataset.key!==key){sp.dataset.key=key;
    sp.innerHTML=vals.map((v,i)=>`<i class="${v?'':'zero'} ${i===13?'today':''}" style="height:${v?Math.max(10,v/mx*100):0}%;animation-delay:${i*28}ms" title="${days[i]}: ${H(money(v))}"></i>`).join('');}}
  const cap=$('hero-spark-from');if(cap)cap.textContent=days[0].slice(8)+'/'+days[0].slice(5,7);
  const spent=Math.round(byDay[td]||0),allowed=Math.round(Number(getDailyBudgetSnapshot())||0);
  const ht=$('hero-today');
  if(ht)ht.textContent=allowed>0?L(`היום: ${money(spent)} מתוך ${money(allowed)} מומלץ`,`Today: ${money(spent)} of ${money(allowed)} suggested`):L(`היום: ${money(spent)}`,`Today: ${money(spent)}`);
  if(pendingBurst){pendingBurst=false;burst()}
}

/* ---------- forecast ---------- */
function renderForecast(){
  const el=$('forecast-card');if(!el)return;
  const st=monthStats();
  if(!st.budget){
    el.innerHTML=`<div class="card-head"><h2><i data-lucide="trending-up"></i>${L('תחזית לסוף החודש','End-of-month forecast')}</h2></div>
    <p class="fc-note">${L('הגדר תקציב חודשי כדי לראות לאן אתה בדרך.','Set a monthly budget to see where you are heading.')}</p>
    <div class="btn-row" style="justify-content:flex-start;margin-top:12px"><button class="btn-neo primary" onclick="openOverviewModal()" type="button">${L('הגדר תקציב','Set budget')}</button></div>`;
    return;
  }
  const over=st.projected-st.budget,ratio=st.projected/st.budget;
  const tone=ratio<=.92?'good':ratio<=1.02?'warn':'bad';
  const tagTxt=tone==='good'?L('בקצב טוב','On track'):tone==='warn'?L('על הגבול','Close to limit'):L('חריגה צפויה','Over budget');
  const scale=Math.max(st.budget,st.projected,st.expense)*1.06;
  const fill=st.expense/scale*100,proj=st.projected/scale*100,bud=st.budget/scale*100;
  const perDay=st.daysLeft>0?Math.max(0,st.budget-st.expense)/st.daysLeft:0;
  const note=tone==='bad'
    ?L(`בקצב הנוכחי תחרוג בכ-${money(Math.round(over))}. כדי להישאר בתקציב: עד ${money(Math.round(perDay))} ליום ב-${st.daysLeft} הימים הקרובים.`,`At this pace you will overshoot by about ${money(Math.round(over))}. To stay on budget: up to ${money(Math.round(perDay))}/day for the next ${st.daysLeft} days.`)
    :L(`בקצב הנוכחי תסיים כ-${money(Math.round(-over))} מתחת לתקציב. נשארו ${st.daysLeft} ימים, עד ${money(Math.round(perDay))} ליום.`,`At this pace you will finish about ${money(Math.round(-over))} under budget. ${st.daysLeft} days left, up to ${money(Math.round(perDay))}/day.`);
  el.innerHTML=`<div class="card-head"><h2><i data-lucide="trending-up"></i>${L('תחזית לסוף החודש','End-of-month forecast')}</h2><span class="tag ${tone}">${tagTxt}</span></div>
  <div class="fc-row"><div><div class="fc-big amount">${money(Math.round(st.projected))}</div><div class="fc-note">${L('הוצאה צפויה מתוך','projected, of')} ${money(st.budget)}</div></div>
  <div style="text-align:end"><div class="small-stat">${L('כבר הוצא','spent so far')}</div><div class="amount" style="font-weight:800;font-size:16px">${money(Math.round(st.expense))}</div></div></div>
  <div class="fc-track"><div class="fc-fill" style="width:${fill.toFixed(1)}%"></div><div class="fc-proj ${over>0?'over':''}" style="inset-inline-start:calc(${proj.toFixed(1)}% - 1px)"></div><div style="position:absolute;inset-block:-3px;width:2px;background:rgba(255,255,255,.35);inset-inline-start:${bud.toFixed(1)}%"></div></div>
  <div class="fc-scale"><span>₪0</span><span>${L('תקציב','Budget')} ${money(st.budget)}</span></div>
  <p class="fc-note">${note}</p>`;
}

/* ---------- daily tag ---------- */
function renderDailyTag(){
  const tag=$('daily-tag');if(!tag)return;
  const allowed=Number(getDailyBudgetSnapshot())||0,spent=sum(actualExpenses().filter(t=>t.date===today()));
  const da=$('daily-budget-allowed');if(da&&allowed>0&&!/•/.test(da.textContent))da.textContent=money(Math.round(allowed));
  if(allowed<=0){tag.textContent='';tag.className='tag';return}
  const left=allowed-spent;
  tag.className='tag '+(left>=0?'good':'bad');
  tag.textContent=left>=0?L(`נשארו ${money(Math.round(left))}`,`${money(Math.round(left))} left`):L(`חריגה ${money(Math.round(-left))}`,`Over by ${money(Math.round(-left))}`);
}

/* ---------- insights ---------- */
function buildInsights(){
  const out=[],st=monthStats(),exp=st.tx.filter(t=>t.type==='expense');
  const byCat={};exp.forEach(t=>{byCat[t.cat]=(byCat[t.cat]||0)+Number(t.amount||0)});
  const cats=Object.entries(byCat).sort((a,b)=>b[1]-a[1]);
  if(cats.length&&st.expense>0){
    const [c,v]=cats[0];out.push({tone:window.catColor(c),icon:'target',t:L('הקטגוריה הגדולה','Biggest category'),p:L(`${translatedCategory(c)}: ${money(Math.round(v))} (${Math.round(v/st.expense*100)}% מההוצאות החודש).`,`${translatedCategory(c)}: ${money(Math.round(v))} (${Math.round(v/st.expense*100)}% of this month's spending).`)});
  }
  const pm=prevMonthOf(st.m),td=today();
  const prevSame=actualExpenses().filter(t=>t.date.slice(0,7)===pm&&Number(t.date.slice(8,10))<=st.day);
  const prevVar=sum(prevSame);
  if(prevVar>0&&st.isCur&&st.variable>0){
    const ch=(st.variable-prevVar)/prevVar*100;
    out.push({tone:ch>10?'#fb7185':ch<-10?'#34d399':'#94a3b8',icon:ch>0?'trending-up':'trending-down',t:L('לעומת החודש שעבר','Vs last month'),
      p:ch>=0?L(`ההוצאות המשתנות גבוהות ב-${Math.round(ch)}% מאותה נקודה בחודש שעבר.`,`Variable spending is ${Math.round(ch)}% higher than at this point last month.`)
             :L(`ההוצאות המשתנות נמוכות ב-${Math.round(-ch)}% מאותה נקודה בחודש שעבר. כל הכבוד!`,`Variable spending is ${Math.round(-ch)}% lower than at this point last month. Nice!`)});
  }
  const actualMonth=exp.filter(t=>!t.virtual);
  if(actualMonth.length>=3){
    const big=actualMonth.reduce((a,b)=>Number(b.amount)>Number(a.amount)?b:a);
    out.push({tone:'#fbbf24',icon:'sparkles',t:L('ההוצאה הגדולה','Largest purchase'),p:L(`${displayUserText(big.desc)}: ${money(big.amount)} ב-${big.date.slice(8)}/${big.date.slice(5,7)}.`,`${displayUserText(big.desc)}: ${money(big.amount)} on ${big.date.slice(5,7)}/${big.date.slice(8)}.`)});
  }
  if(state.transactions.length>=5){
    let streak=0;const spendDays=new Set(actualExpenses().map(t=>t.date));
    for(let i=0;i<31;i++){if(spendDays.has(addDays(td,-i)))break;streak++}
    if(streak>=2)out.push({tone:'#34d399',icon:'flame',t:L('רצף ללא הוצאות','No-spend streak'),p:L(`${streak} ימים ברצף בלי הוצאה. המשך כך!`,`${streak} days in a row with no spending. Keep it up!`)});
  }
  if(st.income>0&&st.isCur){
    const rate=(st.income-st.projected)/st.income*100;
    out.push({tone:rate>=20?'#34d399':rate>=0?'#38bdf8':'#fb7185',icon:'piggy-bank',t:L('שיעור חיסכון צפוי','Projected savings rate'),
      p:rate>=0?L(`בקצב הנוכחי תחסוך כ-${Math.round(rate)}% מההכנסה החודש${rate>=20?' (מעל היעד המקובל של 20%)':''}.`,`At this pace you will save about ${Math.round(rate)}% of income this month${rate>=20?' (above the usual 20% target)':''}.`)
              :L('בקצב הנוכחי ההוצאות גבוהות מההכנסה החודש.','At this pace spending exceeds income this month.')});
  }
  return out;
}
function renderInsights(){
  const row=$('insights-row');if(!row)return;
  const list=hasData()?buildInsights():[];
  row.classList.toggle('hidden',!list.length);
  row.innerHTML=list.map(i=>`<div class="insight" style="--tone:${i.tone}"><div class="ico"><i data-lucide="${i.icon}"></i></div><div><b>${H(i.t)}</b><p>${H(i.p)}</p></div></div>`).join('');
}

/* ---------- financial health ---------- */
function renderHealth(){
  const el=$('health-card');if(!el)return;
  const st=monthStats();
  if(!hasData()||(!st.budget&&!st.income)){el.classList.add('hidden');return}
  el.classList.remove('hidden');
  const ratio=st.budget>0?st.projected/st.budget:null;
  const sBudget=ratio==null?.5:ratio<=.9?1:ratio<=1?.85:clamp(1-(ratio-1)*2,0,1);
  const rate=st.income>0?(st.income-st.projected)/st.income:0;
  const sSave=clamp(rate/.2,0,1);
  const pockets=sum((state.pockets||[]).map(p=>({amount:p.current})));
  const monthly=st.budget||st.projected||1;
  const cover=pockets/monthly;const sSafe=clamp(cover/3,0,1);
  const td=today(),act=new Set(state.transactions.map(t=>t.date));let tracked=0;for(let i=0;i<14;i++)if(act.has(addDays(td,-i)))tracked++;
  const sHabit=clamp(tracked/8,0,1);
  const score=Math.round(sBudget*40+sSave*30+sSafe*20+sHabit*10);
  const tone=score>=80?'#34d399':score>=60?'#38bdf8':score>=40?'#fbbf24':'#fb7185';
  const label=score>=80?L('מצוין','Excellent'):score>=60?L('טוב','Good'):score>=40?L('סביר','Fair'):L('דורש שיפור','Needs work');
  const part=(n,v,c)=>`<div class="part" style="--c:${c}"><div><span>${n}</span><b>${Math.round(v*100)}%</b></div><i><u style="width:${Math.round(v*100)}%"></u></i></div>`;
  const key=[score,Math.round(sBudget*100),Math.round(sSave*100),Math.round(sSafe*100),Math.round(sHabit*100),EN()].join('|');
  if(el.dataset.key===key)return;el.dataset.key=key;
  el.innerHTML=`<div class="card-head"><h2><i data-lucide="shield-check"></i>${L('בריאות פיננסית','Financial health')}</h2><span class="tag" style="color:${tone};border-color:${tone}55">${label}</span></div>
  <div class="health"><div class="hring">${ringSVG(score/100,tone)}<div class="mid"><b class="amount">${score}</b><small>/100</small></div></div>
  <div class="parts">${part(L('עמידה בתקציב','Budget'),sBudget,'#38bdf8')}${part(L('חיסכון','Savings'),sSave,'#34d399')}${part(L('כרית ביטחון','Safety net'),sSafe,'#a78bfa')}${part(L('עקביות','Tracking'),sHabit,'#fbbf24')}</div></div>
  <p class="fc-note">${L(`כרית הביטחון מכסה ${cover.toFixed(1)} חודשי הוצאות (היעד: 3).`,`Your safety net covers ${cover.toFixed(1)} months of spending (target: 3).`)}</p>`;
  const bar=el.querySelector('.bar');if(bar)requestAnimationFrame(()=>requestAnimationFrame(()=>{bar.style.strokeDashoffset=bar.dataset.off}));
}

/* ---------- upcoming bills ---------- */
function renderUpcoming(){
  const el=$('upcoming-card');if(!el)return;
  const td=today(),[ty,tm,tdn]=td.split('-').map(Number);
  const list=(state.recurring||[]).filter(r=>r.active!==false).map(r=>{
    const day=parseInt(String(r.date).replace(/\D/g,''),10);if(!(day>=1&&day<=31))return null;
    let y=ty,m=tm;if(day<tdn){m++;if(m>12){m=1;y++}}
    const dim=new Date(y,m,0).getDate(),d=new Date(y,m-1,Math.min(day,dim),12);
    return {r,d,days:Math.round((d-D(td))/86400000)};
  }).filter(Boolean).filter(x=>x.days<=14).sort((a,b)=>a.days-b.days).slice(0,4);
  el.classList.toggle('hidden',!list.length);
  if(!list.length)return;
  const mon=d=>d.toLocaleDateString(EN()?'en-US':'he-IL',{month:'short'});
  el.innerHTML=`<div class="card-head"><h2><i data-lucide="calendar"></i>${L('חיובים קרובים','Upcoming bills')}</h2><span class="tag">${money(Math.round(sum(list.map(x=>x.r))))}</span></div>
  <div class="bills">${list.map(x=>`<div class="bill ${x.days<=3?'soon':''}"><div class="d"><b>${x.d.getDate()}</b><small>${mon(x.d)}</small></div><div class="n"><b>${H(displayUserText(x.r.name))}</b><small>${x.days===0?L('היום','Today'):x.days===1?L('מחר','Tomorrow'):L(`בעוד ${x.days} ימים`,`in ${x.days} days`)}</small></div><div class="a amount">${money(x.r.amount)}</div></div>`).join('')}</div>`;
}

/* ---------- onboarding (empty account) ---------- */
function renderOnboarding(){
  const el=$('onboard-card');if(!el)return;
  const empty=!hasData();
  el.classList.toggle('hidden',!empty);
  ['forecast-card','daily-card'].forEach(id=>$(id)?.classList.toggle('hidden',empty));
  if(!empty){return}
  $('health-card')?.classList.add('hidden');$('upcoming-card')?.classList.add('hidden');$('insights-row')?.classList.add('hidden');
  el.innerHTML=`<div class="onboard"><div class="orb"><i data-lucide="sparkles"></i></div><h2>${L('ברוך הבא!','Welcome!')}</h2>
  <p>${L('בוא נתחיל: הגדר יתרת פתיחה ותקציב חודשי, או הוסף את ההוצאה הראשונה שלך בלחיצה על +. אפשר גם לראות איך הכול נראה עם נתוני דוגמה.','Let\'s start: set an opening balance and a monthly budget, or add your first expense with +. You can also look around with sample data.')}</p>
  <div class="btn-row"><button class="btn-neo primary" type="button" onclick="openOverviewModal()">${L('הגדר יתרה ותקציב','Set balance & budget')}</button><button class="btn-neo" type="button" onclick="openQuickAdd()"><i data-lucide="plus"></i>${L('הוסף הוצאה','Add expense')}</button><button class="btn-neo" type="button" onclick="loadDemoData()">${L('נתוני דוגמה','Sample data')}</button></div></div>`;
}

/* ---------- wiring ---------- */
let neoRender=function(){
  if(typeof state==='undefined'||!state||!$('hero-ring'))return;
  renderHero();renderForecast();renderDailyTag();renderInsights();renderHealth();renderUpcoming();renderOnboarding();icons();
}
const _renderAll=window.renderAll;
window.renderAll=function(){const r=_renderAll.apply(this,arguments);try{neoRender()}catch(e){console.warn('neo render failed',e)}return r};
const _updateOverview=window.updateOverview;
window.updateOverview=function(){const r=_updateOverview.apply(this,arguments);try{renderHero()}catch(e){}return r};

/* ---------- transaction search / filter ---------- */
window.txFilter={q:'',type:'all'};
window.setTxFilter=function(type){
  if(typeof type==='string')window.txFilter.type=type;
  window.txFilter.q=$('tx-search')?.value||'';
  document.querySelectorAll('#tx-seg button').forEach(b=>b.classList.toggle('on',b.dataset.f===window.txFilter.type));
  renderTransactions();try{attachSwipeEvents()}catch{}
};

/* ---------- toast ---------- */
function toast(msg){
  let t=$('neo-toast');
  if(!t){t=document.createElement('div');t.id='neo-toast';t.style.cssText='position:fixed;left:50%;bottom:112px;transform:translate(-50%,20px);z-index:9000;padding:11px 18px;border-radius:99px;background:rgba(10,16,32,.96);border:1px solid color-mix(in srgb,var(--accent) 45%,transparent);color:#fff;font-size:13px;font-weight:700;box-shadow:0 14px 34px rgba(0,0,0,.6);opacity:0;transition:.3s;pointer-events:none';document.body.appendChild(t)}
  t.textContent=msg;requestAnimationFrame(()=>{t.style.opacity='1';t.style.transform='translate(-50%,0)'});
  clearTimeout(t._h);t._h=setTimeout(()=>{t.style.opacity='0';t.style.transform='translate(-50%,20px)'},2200);
}
window.neoToast=toast;

/* ---------- quick-add sheet ---------- */
const CATS={expense:['אוכל ומזון','מגורים וחשבונות','תחבורה','פנאי ובילויים','קניות','שונות'],income:['משכורת','עבודה/פרילנס','השקעות','שונות']};
let qa={type:'expense',cat:'auto'};
function buildSheet(){
  if($('qa-sheet'))return;
  const back=document.createElement('div');back.className='sheet-back';back.id='qa-back';back.onclick=()=>closeQuickAdd();
  const sh=document.createElement('div');sh.className='sheet';sh.id='qa-sheet';sh.setAttribute('role','dialog');sh.setAttribute('aria-modal','true');
  document.body.append(back,sh);
  document.addEventListener('keydown',e=>{if(e.key==='Escape')closeQuickAdd()});
}
function paintSheet(){
  const sh=$('qa-sheet');
  const cats=CATS[qa.type];
  sh.innerHTML=`<div class="grab"></div>
  <div class="card-head"><h3>${L('תנועה חדשה','New entry')}</h3>
   <div class="seg" id="qa-type"><button type="button" data-t="expense" class="${qa.type==='expense'?'on':''}">${L('הוצאה','Expense')}</button><button type="button" data-t="income" class="${qa.type==='income'?'on':''}">${L('הכנסה','Income')}</button></div></div>
  <div style="display:flex;justify-content:center;align-items:baseline;direction:ltr"><span class="cur">₪</span><input id="qa-amount" class="amount-input" inputmode="decimal" placeholder="0" autocomplete="off" enterkeyhint="next"></div>
  <label class="lbl" for="qa-desc">${L('במה?','What for?')}</label>
  <input id="qa-desc" class="field" placeholder="${L('למשל: קפה, סופר, דלק','e.g. coffee, groceries, fuel')}" autocomplete="off">
  <div class="chips" id="qa-recent" style="margin-top:8px"></div>
  <label class="lbl">${L('קטגוריה','Category')}</label>
  <div class="chips" id="qa-cats"><button type="button" class="chipbtn ${qa.cat==='auto'?'on':''}" data-c="auto">✨ ${L('אוטומטי','Auto')}</button>${cats.map(c=>`<button type="button" class="chipbtn ${qa.cat===c?'on':''}" data-c="${H(c)}">${catEmoji(c,qa.type)} ${H(translatedCategory(c))}</button>`).join('')}</div>
  <label class="lbl" for="qa-date">${L('תאריך','Date')}</label>
  <input id="qa-date" type="date" class="field" value="${today()}">
  <label class="lbl" for="qa-nl">${L('או כתוב במשפט','Or type a sentence')}</label>
  <input id="qa-nl" class="field" placeholder="${L('המבורגר -70 שקל','Burger -70 shekels')}" autocomplete="off">
  <div class="nl-preview" id="qa-nl-prev"></div>
  <div class="btn-row" style="margin-top:16px"><button class="btn-neo" type="button" id="qa-cancel" style="flex:0 0 auto">${L('ביטול','Cancel')}</button><button class="btn-neo primary" type="button" id="qa-save" style="flex:1">${L('שמור תנועה','Save')}</button></div>`;
  $('qa-type').onclick=e=>{const b=e.target.closest('button');if(!b)return;qa.type=b.dataset.t;qa.cat='auto';const keep={a:$('qa-amount').value,d:$('qa-desc').value,dt:$('qa-date').value};paintSheet();$('qa-amount').value=keep.a;$('qa-desc').value=keep.d;$('qa-date').value=keep.dt};
  $('qa-cats').onclick=e=>{const b=e.target.closest('button');if(!b)return;qa.cat=b.dataset.c;document.querySelectorAll('#qa-cats .chipbtn').forEach(x=>x.classList.toggle('on',x===b))};
  $('qa-cancel').onclick=closeQuickAdd;$('qa-save').onclick=saveQuickAdd;
  $('qa-nl').oninput=parseSentence;
  [$('qa-amount'),$('qa-desc')].forEach(i=>i.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();saveQuickAdd()}}));
  // frequent descriptions for this type
  const freq={};state.transactions.filter(t=>t.type===qa.type).slice(0,120).forEach(t=>{const k=String(t.desc||'').trim();if(k)(freq[k]=freq[k]||{n:0,t})&&freq[k].n++});
  const top=Object.entries(freq).sort((a,b)=>b[1].n-a[1].n).slice(0,5);
  $('qa-recent').innerHTML=top.map(([k,v])=>`<button type="button" class="chipbtn" data-d="${H(k)}" data-c="${H(v.t.cat)}" data-a="${v.t.amount}">${H(displayUserText(k))}</button>`).join('');
  $('qa-recent').onclick=e=>{const b=e.target.closest('button');if(!b)return;$('qa-desc').value=b.dataset.d;if(!$('qa-amount').value)$('qa-amount').value=b.dataset.a;
    if(CATS[qa.type].includes(b.dataset.c)){qa.cat=b.dataset.c;document.querySelectorAll('#qa-cats .chipbtn').forEach(x=>x.classList.toggle('on',x.dataset.c===qa.cat))}};
}
function parseSentence(){
  const v=$('qa-nl').value,p=typeof parseQuickExpense==='function'?parseQuickExpense(v):null,prev=$('qa-nl-prev');
  if(!p){prev.textContent=v?L('לא זוהה סכום עדיין…','No amount found yet…'):'';return}
  if(p.type&&p.type!==qa.type){qa.type=p.type;qa.cat='auto';const keep=$('qa-nl').value;paintSheet();$('qa-nl').value=keep;$('qa-nl').focus()}
  $('qa-amount').value=p.amount;$('qa-desc').value=p.desc||'';if(p.date)$('qa-date').value=p.date;
  $('qa-nl-prev').textContent='✓ '+(p.desc||'')+' · '+money(p.amount)+(p.category?' · '+translatedCategory(p.category):'');
}
window.openQuickAdd=function(preset){
  buildSheet();qa={type:'expense',cat:'auto',...(preset||{})};paintSheet();
  requestAnimationFrame(()=>{$('qa-back').classList.add('open');$('qa-sheet').classList.add('open')});
  setTimeout(()=>$('qa-amount')?.focus(),380);
};
window.closeQuickAdd=function(){$('qa-back')?.classList.remove('open');$('qa-sheet')?.classList.remove('open');document.activeElement?.blur?.()};
async function saveQuickAdd(){
  const amount=Number(String($('qa-amount').value).replace(',','.')),desc=$('qa-desc').value.trim(),date=$('qa-date').value||today();
  if(!(amount>0)){$('qa-amount').focus();toast(L('הזן סכום','Enter an amount'));return}
  const d=desc||(qa.type==='income'?L('הכנסה','Income'):L('הוצאה','Expense'));
  let cat=qa.cat;
  if(cat==='auto'){
    cat=autoCategory(d,qa.type);
    if(qa.type==='expense'&&typeof classifyDescriptionAsync==='function'){try{const r=await classifyDescriptionAsync(d,'expense',{loadModel:false});if(r?.category)cat=r.category}catch{}}
  }else if(qa.type==='expense'&&cat!=='שונות'){try{window.localCategoryAI?.remember(d,cat)}catch{}}
  state.transactions.unshift({id:Date.now(),desc:d,amount,type:qa.type,cat,date});
  save();closeQuickAdd();renderAll();try{generateSmartNotifications()}catch{}
  toast((qa.type==='income'?'+':'−')+money(amount)+' · '+translatedCategory(cat));
}

/* ---------- demo data ---------- */
function rng(seed){return()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
window.loadDemoData=function(){
  if(hasData()&&!confirm(L('זה יחליף את הנתונים הקיימים בנתוני דוגמה. להמשיך?','This replaces your current data with sample data. Continue?')))return;
  const r=rng(7),td=today(),tx=[];let id=Date.now();
  const pick=a=>a[Math.floor(r()*a.length)],between=(a,b)=>Math.round(a+r()*(b-a));
  const kinds=[['סופרמרקט','אוכל ומזון',90,420],['קפה','אוכל ומזון',14,28],['מסעדה','אוכל ומזון',85,260],['וולט','אוכל ומזון',60,130],['דלק','תחבורה',210,330],['רב-קו','תחבורה',50,100],['מונית','תחבורה',32,75],['סרט','פנאי ובילויים',45,90],['בר','פנאי ובילויים',70,190],['בגדים','קניות',120,480],['אמזון','קניות',40,260],['בית מרקחת','שונות',25,110]];
  for(let back=0;back<48;back++){
    const date=addDays(td,-back),n=r()<.22?0:r()<.55?1:2;
    for(let k=0;k<n;k++){const [desc,cat,a,b]=pick(kinds);tx.push({id:id++,desc,amount:between(a,b),type:'expense',cat,date})}
  }
  tx.push({id:id++,desc:'פרילנס — אתר',amount:2200,type:'income',cat:'עבודה/פרילנס',date:addDays(td,-9)});
  tx.push({id:id++,desc:'החזר מס',amount:640,type:'income',cat:'משכורת',date:addDays(td,-3)});
  state.settings={...state.settings,initialBalance:18500,monthlyBudgetTarget:9000,monthlySalary:15500};
  state.transactions=tx.sort((a,b)=>b.date.localeCompare(a.date));
  state.recurring=[{id:1,name:'שכר דירה',amount:4200,date:'1 לחודש',active:true},{id:2,name:'נטפליקס',amount:55,date:'10 לחודש',active:true},{id:3,name:'מנוי כושר',amount:190,date:'15 לחודש',active:true},{id:4,name:'ביטוח רכב',amount:310,date:'24 לחודש',active:true},{id:5,name:'ארנונה',amount:420,date:'28 לחודש',active:true}];
  state.pockets=[{id:1,name:'חופשה',current:4500,target:8000},{id:2,name:'קרן חירום',current:15000,target:20000},{id:3,name:'מחשב חדש',current:2300,target:6500}];
  state.trip={budget:6000,start:addDays(td,40),end:addDays(td,48),expenses:[{id:1,desc:'מלון',amount:320,currency:'EUR',rate:4.05,date:addDays(td,40)},{id:2,desc:'מסעדה',amount:58,currency:'EUR',rate:4.05,date:addDays(td,41)}]};
  state.history={dailySnapshots:{},monthlySnapshots:{}};
  save();try{initializePeriodHistory(true)}catch{}renderAll();toast(L('נטענו נתוני דוגמה','Sample data loaded'));
};

/* ---------- Settings: sample-data card ---------- */
function addSettingsCard(){
  const tab=$('tab-settings');if(!tab||$('demo-card'))return;
  const c=document.createElement('section');c.className='glass-card neo-card';c.id='demo-card';
  c.innerHTML=`<div class="card-head"><h3><i data-lucide="sparkles"></i>${L('נתוני דוגמה','Sample data')}</h3></div>
  <p class="fc-note" style="margin:0 0 12px">${L('טען נתונים לדוגמה כדי לראות איך האפליקציה נראית, ואז התחל מאפס עם הנתונים שלך.','Load sample data to explore the app, then start fresh with your own numbers.')}</p>
  <div class="btn-row" style="justify-content:flex-start"><button class="btn-neo" type="button" onclick="loadDemoData()">${L('טען נתוני דוגמה','Load sample data')}</button></div>`;
  tab.insertBefore(c,tab.children[1]||null);
  const m=document.createElement('section');m.className='glass-card neo-card';m.id='mood-card';
  m.innerHTML=`<div class="card-head"><h3><i data-lucide="palette"></i>${L('צבע דינמי','Dynamic colour')}</h3></div>
  <label class="switch-row"><span><b>${L('הצבעים משתנים לפי התקציב','Colours follow your budget')}</b><small>${L('ירוק כשאתה רחוק מהתקרה, כתום כשמתקרבים, אדום בחריגה.','Green while you are far from the limit, amber as you approach it, red when over.')}</small></span><input type="checkbox" id="mood-toggle" ${moodOn()?'checked':''}><i class="sw"></i></label>`;
  tab.insertBefore(m,tab.children[1]||null);
  $('mood-toggle').onchange=e=>{try{localStorage.setItem(MOOD_KEY,e.target.checked?'1':'0')}catch{}renderHero();renderForecast()};
  icons();
}
document.addEventListener('DOMContentLoaded',()=>{setTimeout(()=>{addSettingsCard();try{neoRender()}catch(e){console.warn(e)}},60)});

/* ================= Interactivity ================= */

/* count-up numbers */
const numState={};
function animateNum(id){
  const el=$(id);if(!el)return;
  const txt=el.textContent||'';const m=txt.match(/-?[\d,]+(\.\d+)?/);
  if(!m||/•/.test(txt))return;                       // discrete mode or no number
  const target=parseFloat(m[0].replace(/,/g,''));if(!isFinite(target))return;
  const from=numState[id]?.v??0;
  if(numState[id]?.target===target&&numState[id]?.text===txt)return;
  const dec=(m[0].split('.')[1]||'').length;
  const pre=txt.slice(0,m.index),post=txt.slice(m.index+m[0].length);
  const loc=EN()?'en-US':'he-IL';
  cancelAnimationFrame(numState[id]?.raf);
  const t0=performance.now(),dur=from===0?900:550;
  const st=numState[id]={v:from,target,text:txt};
  if(matchMedia('(prefers-reduced-motion:reduce)').matches){st.v=target;return}
  const tick=now=>{
    const k=clamp((now-t0)/dur,0,1),e=1-Math.pow(1-k,4),v=from+(target-from)*e;
    st.v=v;
    el.textContent=pre+v.toLocaleString(loc,{minimumFractionDigits:dec,maximumFractionDigits:dec})+post;
    if(k<1)st.raf=requestAnimationFrame(tick);else{st.v=target;el.textContent=txt}
  };
  st.raf=requestAnimationFrame(tick);
}
const NUM_IDS=['overview-balance','overview-income','overview-expense','overview-left','daily-budget-allowed'];
const _neoRender=neoRender;
neoRender=function(){_neoRender();NUM_IDS.forEach(animateNum);bindHero()};

/* hero: tap a bar to inspect a day, tap ring for budget, tap balance for opening-balance */
function bindHero(){
  const sp=$('hero-spark');if(sp&&!sp._b){sp._b=1;
    sp.style.cursor='pointer';
    sp.addEventListener('click',e=>{
      const bars=[...sp.children],i=bars.indexOf(e.target.closest('i'));if(i<0)return;
      bars.forEach(b=>b.classList.remove('sel'));bars[i].classList.add('sel');
      const day=addDays(today(),-(13-i)),amt=actualExpenses().filter(t=>t.date===day).reduce((a,t)=>a+Number(t.amount||0),0);
      const ht=$('hero-today');if(ht){ht.classList.remove('pop');void ht.offsetWidth;ht.classList.add('pop');
        const d=D(day).toLocaleDateString(EN()?'en-US':'he-IL',{weekday:'long',day:'numeric',month:'short'});
        ht.textContent=`${d}: ${amt?money(amt):L('ללא הוצאות','no spending')}`}
      if(navigator.vibrate)navigator.vibrate(8);
    });
  }
  const ring=$('hero-ring');if(ring&&!ring._b){ring._b=1;ring.style.cursor='pointer';ring.onclick=()=>openOverviewModal()}
}

/* tab transitions + FAB visibility */
const _switchTab=window.switchTab;
window.switchTab=function(tab){
  const r=_switchTab.apply(this,arguments);
  const el=$('tab-'+tab);if(el){el.classList.remove('neo-reveal');void el.offsetWidth;el.classList.add('neo-reveal')}
  $('fab-add')?.classList.toggle('gone',tab!=='dashboard'&&tab!=='analytics');
  window.scrollTo({top:0,behavior:'smooth'});
  if(navigator.vibrate)navigator.vibrate(6);
  return r;
};
let lastY=0;
addEventListener('scroll',()=>{const y=scrollY,f=$('fab-add');if(!f)return;
  f.classList.toggle('hide',y>lastY+6&&y>240);if(y<lastY-6||y<240)f.classList.remove('hide');lastY=y;
  document.querySelector('header.sticky')?.classList.toggle('scrolled',y>12)},{passive:true});

/* spotlight glow that follows the finger / cursor on cards */
document.addEventListener('pointermove',e=>{
  const c=e.target.closest?.('.glass-card,.neo-hero,.insight,.bill');if(!c)return;
  const r=c.getBoundingClientRect();c.style.setProperty('--mx',(e.clientX-r.left)+'px');c.style.setProperty('--my',(e.clientY-r.top)+'px');
},{passive:true});

/* category filter bar on the transaction list */
function renderCatBar(){
  const bar=$('tx-catbar');if(!bar)return;
  const by={};effectiveMonthTx(($('month-filter')?.value)||currentMonth()).forEach(t=>{by[t.cat]=(by[t.cat]||0)+Number(t.amount||0)});
  const cats=Object.entries(by).sort((a,b)=>b[1]-a[1]).map(x=>x[0]);
  bar.style.display=cats.length>1?'flex':'none';
  const cur=window.txFilter.cat||'';
  bar.innerHTML=cats.map(c=>`<button type="button" class="chipbtn ${cur===c?'on':''}" data-c="${H(c)}">${catEmoji(c)} ${H(translatedCategory(c))}</button>`).join('');
  if(!bar._b){bar._b=1;bar.onclick=e=>{const b=e.target.closest('button');if(!b)return;window.txFilter.cat=window.txFilter.cat===b.dataset.c?'':b.dataset.c;setTxFilter()}}
}
const _setTxFilter=window.setTxFilter;
window.setTxFilter=function(){_setTxFilter.apply(this,arguments);renderCatBar()};
const _neoRender2=neoRender;neoRender=function(){_neoRender2();renderCatBar()};

/* quick-add: amount chips + swipe-down to dismiss */
const _paintSheet=paintSheet;
paintSheet=function(){
  _paintSheet();
  const amt=$('qa-amount');if(!amt)return;
  const row=document.createElement('div');row.className='chips';row.style.cssText='justify-content:center;margin-top:2px';
  row.innerHTML=[10,20,50,100,200].map(n=>`<button type="button" class="chipbtn" data-n="${n}">+${n}</button>`).join('');
  row.onclick=e=>{const b=e.target.closest('button');if(!b)return;amt.value=String((Number(amt.value)||0)+Number(b.dataset.n));if(navigator.vibrate)navigator.vibrate(5);amt.focus()};
  amt.parentElement.after(row);
  amt.addEventListener('input',()=>{amt.style.fontSize=amt.value.length>7?'36px':amt.value.length>5?'44px':''});
  const sh=$('qa-sheet'),grab=sh.querySelector('.grab');let y0=null,dy=0;
  const start=e=>{y0=(e.touches?e.touches[0]:e).clientY;dy=0;sh.style.transition='none'};
  const move=e=>{if(y0==null)return;dy=Math.max(0,(e.touches?e.touches[0]:e).clientY-y0);sh.style.transform=`translateY(${dy}px)`};
  const end=()=>{if(y0==null)return;sh.style.transition='';sh.style.transform='';if(dy>110)closeQuickAdd();y0=null};
  grab.style.cssText+=';padding:10px 0;background-clip:content-box;touch-action:none;cursor:grab';
  grab.addEventListener('touchstart',start,{passive:true});grab.addEventListener('touchmove',move,{passive:true});grab.addEventListener('touchend',end);
  grab.addEventListener('mousedown',e=>{start(e);const mm=ev=>move(ev),mu=()=>{end();removeEventListener('mousemove',mm);removeEventListener('mouseup',mu)};addEventListener('mousemove',mm);addEventListener('mouseup',mu)});
};

/* delete with undo */
const _deleteTx=window.deleteTransaction;
if(typeof _deleteTx==='function'){
  window.deleteTransaction=function(id){
    const t=state.transactions.find(x=>x.id===id);
    const r=_deleteTx.apply(this,arguments);
    // original may show a confirm(); only offer undo if it was actually removed
    if(t&&!state.transactions.find(x=>x.id===id)){
      toastAction(L('התנועה נמחקה','Entry deleted'),L('בטל','Undo'),()=>{state.transactions.unshift(t);state.transactions.sort((a,b)=>String(b.date).localeCompare(String(a.date)));save();renderAll()});
    }
    return r;
  };
}
function toastAction(msg,label,fn){
  let t=$('neo-toast2');
  if(!t){t=document.createElement('div');t.id='neo-toast2';t.className='toast-act';document.body.appendChild(t)}
  t.innerHTML=`<span>${H(msg)}</span><button type="button">${H(label)}</button>`;
  t.querySelector('button').onclick=()=>{fn();t.classList.remove('show')};
  requestAnimationFrame(()=>t.classList.add('show'));clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('show'),5000);
}
})();
