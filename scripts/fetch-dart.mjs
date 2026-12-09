// 2026-11-10: DART 공시 중계 — GitHub Actions에서 30분마다 실행한다.
// Cloudflare Worker에서는 OpenDART가 응답하지 않아(시간 초과), Cloudflare 밖(GitHub)에서 받아 data/disclosures.json에 저장하고
// 핑거 IR 대시보드 Worker가 이 파일을 읽는다. 담는 것은 이미 공개된 공시의 접수번호·날짜·제목·제출인뿐이다.
// DART 키는 GitHub 저장소 비밀값(DART_API_KEY)에만 둔다. 화면·로그에 키를 찍지 않는다.
// 원본: finger-ir-dashboard/dart-relay/ (PC 저장소). GitHub youngjoon 저장소에는 같은 파일을 올린다.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {inflateRawSync} from 'node:zlib';

export const COMPANIES=[
 {co:'finger',stock:'163730',corp:'01142075',name:'핑거'},
 {co:'sungho',stock:'043260',corp:'00317210',name:'성호전자'}];
export const DAYS=100;            // Worker가 90일로 다시 자른다
export const HEARTBEAT_MS=3*3600000; // 내용이 같아도 3시간이 지났으면 확인 시각(at)을 새로 저장
// 2026-11-20 평판 지수용 이력 파일: 2026-05-01부터의 공시 전체. 6시간에 한 번만 다시 받는다(하루 3~4회).
export const HISTORY_FROM='20260501';
export const HISTORY_OUT='data/disclosures-history.json';
export const HISTORY_EVERY_MS=6*3600000;
// 2026-11-25 평판 2차 1단계: 상장사 이름 목록(기사 관련도 '다른 상장사 3곳 이상이면 단순 언급' 규칙용). 7일에 한 번.
// OpenDART 고유번호 파일(corpCode.xml, zip)에서 종목코드가 있는 회사 이름만 뽑는다. 담는 것은 공개된 회사 이름뿐이다(개인 정보 없음).
export const LISTED_OUT='data/listed-companies.json';
export const LISTED_EVERY_MS=7*86400000;
const CORP_API='https://opendart.fss.or.kr/api/corpCode.xml';
export function needListed(old,now=Date.now()){return !old||!Array.isArray(old.names)||!(now-Date.parse(old.at||0)<LISTED_EVERY_MS);}
// zip(중앙 디렉터리 기준)에서 첫 파일을 꺼낸다(저장 0 또는 deflate 8).
export function unzipFirst(buf){
 const b=Buffer.from(buf);let e=-1;for(let i=b.length-22;i>=Math.max(0,b.length-70000);i--)if(b.readUInt32LE(i)===0x06054b50){e=i;break;}
 if(e<0)throw Error('zip 끝 표시 없음');
 const cd=b.readUInt32LE(e+16);if(b.readUInt32LE(cd)!==0x02014b50)throw Error('zip 목록 없음');
 const method=b.readUInt16LE(cd+10),size=b.readUInt32LE(cd+20),off=b.readUInt32LE(cd+42);
 if(b.readUInt32LE(off)!==0x04034b50)throw Error('zip 파일 머리 없음');
 const start=off+30+b.readUInt16LE(off+26)+b.readUInt16LE(off+28),data=b.subarray(start,start+size);
 if(method===0)return data;if(method===8)return inflateRawSync(data);throw Error('zip 압축 방식 '+method);
}
export function listedNames(xml){
 const out=new Set();
 for(const m of String(xml).matchAll(/<list>([\s\S]*?)<\/list>/g)){
  const name=(m[1].match(/<corp_name>([^<]*)<\/corp_name>/)||[])[1],code=((m[1].match(/<stock_code>([^<]*)<\/stock_code>/)||[])[1]||'').trim();
  if(name&&/^[0-9A-Z]{6}$/.test(code))out.add(name.trim().replace(/&amp;/g,'&'));
 }
 return [...out].sort();
}
export async function fetchListed(fetchFn,key,now=Date.now()){
 // 2026-11-25 운영 첫 실행: 60초 안에 다 못 받아 실패 → 한 번에 넉넉히(본문까지) 받는다.
 let buf,err;
 try{const res=await fetchFn(CORP_API+'?'+new URLSearchParams({crtfc_key:key}),{signal:AbortSignal.timeout(170000)});if(!res.ok)throw Error('corpCode HTTP '+res.status);buf=await res.arrayBuffer();}catch(e){err=e;}
 if(!buf)throw err;
 const names=listedNames(unzipFirst(buf).toString('utf8'));
 if(names.length<1000)throw Error('상장사 목록이 너무 적음('+names.length+')');
 return {at:new Date(now).toISOString(),source:'OpenDART corpCode(종목코드 있는 회사)',n:names.length,names};
}
// 2026-11-27 평판 v3.1: 정기보고서의 '직원 현황'(OpenDART empSttus) — 대시보드 평판 ⑤ 일터·직원 점수용.
// 회사 합계(직원 수·정규직·계약직·평균 근속·1인 평균 급여)만 저장한다. 부서·성별로 나눈 줄과 비고 글은 버린다(개인 정보 없음).
// 파일이 없거나 마지막으로 받은 지 20시간이 지났으면 그 뒤 첫 실행에서 받는다(2026-12-02: GitHub 예약 실행이 하루 1~3번만 돌아 '밤 22시 실행' 조건으로는 한 번도 못 받았음). 회사당 (올해-2024+1)×4번 요청(올해 사업보고서는 아직 없으니 건너뜀).
export const STAFF_OUT='data/employees.json';
export const STAFF_FROM_YEAR=2024;
export const STAFF_EVERY_MS=20*3600000;
export const STAFF_REPORTS=[['11013','1분기보고서'],['11012','반기보고서'],['11014','3분기보고서'],['11011','사업보고서']];
const STAFF_API='https://opendart.fss.or.kr/api/empSttus.json';
export function needStaff(old,now=Date.now()){
 if(!old||!old.companies||old.from!==STAFF_FROM_YEAR)return true;
 return !(now-Date.parse(old.at||0)<STAFF_EVERY_MS);
}
const staffNum=v=>{const s=String(v??'').replace(/[,\s원명]/g,'');if(!s||s==='-')return null;const x=Number(s);return Number.isFinite(x)?x:null;};
// 평균 근속 연수: '3.5' · '3년 6개월' · '3년6월' · '8개월'
export function tenureYears(v){
 const s=String(v??'').trim();let m=s.match(/(\d+(?:\.\d+)?)\s*년(?:\s*(\d+)\s*(?:개월|월))?/);
 if(m)return Math.round((+m[1]+(m[2]?+m[2]/12:0))*10)/10;
 m=s.match(/^(\d+)\s*(?:개월|월)$/);if(m)return Math.round(+m[1]/12*10)/10;
 return staffNum(s);
}
// 직원 현황 여러 줄(사업부문×성별) → 회사 합계 하나. 합계 줄이 있으면 그것만, 없으면 나눈 줄을 더한다(소계 줄은 뺌).
export function staffSummary(list){
 const rows=(list||[]).filter(Boolean),T=/합\s*계|총\s*계|^\s*계\s*$|전\s*체/,S=/소\s*계/,isT=v=>T.test(String(v||''));
 let use=rows.filter(r=>isT(r.fo_bbm)&&isT(r.sexdstn));
 if(!use.length)use=rows.filter(r=>isT(r.sexdstn)&&!isT(r.fo_bbm)&&!S.test(String(r.fo_bbm||'')));
 if(!use.length)use=rows.filter(r=>isT(r.fo_bbm)&&!S.test(String(r.sexdstn||'')));
 if(!use.length)use=rows.filter(r=>!S.test(String(r.fo_bbm||''))&&!S.test(String(r.sexdstn||'')));
 let total=0,reg=0,con=0,hasReg=false,ten=0,tenW=0,sal=0,salW=0;
 for(const r of use){
  const sm=staffNum(r.sm),rg=staffNum(r.rgllbr_co),ct=staffNum(r.cnttk_co),n=sm??((rg||0)+(ct||0));if(!n)continue;
  total+=n;if(rg!=null||ct!=null){hasReg=true;reg+=rg||0;con+=ct||0;}
  const t=tenureYears(r.avrg_cnwk_sdytrn);if(t!=null){ten+=t*n;tenW+=n;}
  const a=staffNum(r.jan_salary_am);if(a!=null&&a>0){sal+=a*n;salW+=n;}
 }
 return {total,regular:hasReg?reg:null,contract:hasReg?con:null,tenure:tenW?Math.round(ten/tenW*10)/10:null,salaryAvg:salW?Math.round(sal/salW):null};
}
export async function fetchStaff(fetchFn,key,now=Date.now()){
 const thisYear=new Date(now+9*3600000).getUTCFullYear(),companies={};
 for(const c of COMPANIES){
  const reports=[];
  for(let y=STAFF_FROM_YEAR;y<=thisYear;y++)for(const [code,label] of STAFF_REPORTS){
   if(y===thisYear&&code==='11011')continue;
   const q=new URLSearchParams({crtfc_key:key,corp_code:c.corp,bsns_year:String(y),reprt_code:code});
   let res,err;
   for(let t=0;t<2&&!res;t++){try{res=await fetchFn(STAFF_API+'?'+q,{signal:AbortSignal.timeout(15000)});if(!res.ok){err=Error(c.name+' 직원 현황 HTTP '+res.status);res=null;}}catch(e){err=e;}}
   if(!res)throw err;
   const j=await res.json();
   if(j.status==='013')continue;
   if(j.status!=='000')throw Error(`${c.name} 직원 현황 DART status ${j.status} ${j.message||''}`.trim());
   const list=j.list||[],no=String((list.find(r=>/^\d{14}$/.test(String(r.rcept_no||'')))||{}).rcept_no||'');
   const sum=staffSummary(list);if(!no||!sum.total)continue;
   reports.push({no,date:no.slice(0,4)+'-'+no.slice(4,6)+'-'+no.slice(6,8),year:y,code,label:y+'년 '+label,...sum});
  }
  companies[c.stock]={co:c.co,name:c.name,reports:reports.sort((a,b)=>a.date.localeCompare(b.date)||a.no.localeCompare(b.no))};
 }
 return {at:new Date(now).toISOString(),source:'OpenDART empSttus.json(정기보고서 직원 현황 — 회사 합계만)',from:STAFF_FROM_YEAR,companies};
}
const API='https://opendart.fss.or.kr/api/list.json';
const OUT='data/disclosures.json';

const kstDate=(ms)=>new Date(ms+9*3600000).toISOString().slice(0,10).replaceAll('-','');

// 회사 하나의 최근 공시 목록(여러 쪽이면 최대 5쪽). status 013 = 공시 없음.
export async function fetchCompany(fetchFn,key,c,now=Date.now(),{from='',maxPages=5,extra={}}={}){
 const rows=[];
 for(let page=1;page<=maxPages;page++){
  const q=new URLSearchParams({crtfc_key:key,corp_code:c.corp,bgn_de:from||kstDate(now-DAYS*86400000),end_de:kstDate(now),page_no:String(page),page_count:'100',...extra});
  let res,err;
  for(let t=0;t<2&&!res;t++){try{res=await fetchFn(API+'?'+q,{signal:AbortSignal.timeout(15000)});if(!res.ok){err=Error(c.name+' HTTP '+res.status);res=null;}}catch(e){err=e;}}
  if(!res)throw err;
  const j=await res.json();
  if(j.status==='013')break;
  if(j.status!=='000')throw Error(`${c.name} DART status ${j.status} ${j.message||''}`.trim());
  for(const r of j.list||[])rows.push({rcept_no:String(r.rcept_no||''),rcept_dt:String(r.rcept_dt||''),report_nm:String(r.report_nm||'').replace(/\s+/g,' ').trim(),flr_nm:String(r.flr_nm||'').trim(),rm:String(r.rm||'').trim()});
  if(page>=Number(j.total_page||1))break;
 }
 return rows.sort((a,b)=>b.rcept_no.localeCompare(a.rcept_no));
}

// 내용이 같고 마지막 확인이 3시간 안이면 null(저장·커밋 안 함). 그 외에는 새 파일 내용.
export function buildOutput(old,companies,now=Date.now()){
 if(old&&JSON.stringify(old.companies)===JSON.stringify(companies)&&now-Date.parse(old.at)<HEARTBEAT_MS)return null;
 return {at:new Date(now).toISOString(),source:'OpenDART list.json',days:DAYS,companies};
}

// 이력 파일을 다시 받을 때인지: 파일이 없거나, 시작일이 바뀌었거나, 마지막 확인이 6시간을 넘었을 때.
export function needHistory(old,now=Date.now()){
 return !old||old.from!==HISTORY_FROM||!Date.parse(old.at)||now-Date.parse(old.at)>=HISTORY_EVERY_MS;
}
export async function fetchHistory(fetchFn,key,now=Date.now()){
 const companies={};
 for(const c of COMPANIES){
  const rows=await fetchCompany(fetchFn,key,c,now,{from:HISTORY_FROM,maxPages:20});
  companies[c.stock]={co:c.co,name:c.name,corp_code:c.corp,rows};
 }
 return {at:new Date(now).toISOString(),source:'OpenDART list.json',from:HISTORY_FROM,companies};
}

// 2026-12-07 회사 홈페이지 재무정보 '정기보고서'(연도 버튼 + 분기 카드)용: 핑거 정기공시(사업·반기·분기보고서) 목록.
// OpenDART list.json pblntf_ty=A(정기공시)·last_reprt_at=Y(정정이 있으면 최종본만), 2020-01-01부터. 6시간에 한 번 다시 받는다(요청 1~2번).
// 홈페이지가 raw 주소로 이 파일을 읽어 새 보고서를 저절로 보여 준다. 담는 것은 공개된 접수번호·날짜·보고서 이름뿐이다.
export const PERIODIC_OUT='data/periodic-reports.json';
export const PERIODIC_FROM='20200101';
export const PERIODIC_EVERY_MS=6*3600000;
export function needPeriodic(old,now=Date.now()){return !old||old.from!==PERIODIC_FROM||!Array.isArray(old.rows)||!(now-Date.parse(old.at||0)<PERIODIC_EVERY_MS);}
// '분기보고서 (2026.03)' → Q1 · '반기보고서 (2026.06)' → H1 · '분기보고서 (2026.09)' → Q3 · '사업보고서 (2025.12)' → FY. '[기재정정]…'이면 amended.
export function periodicKind(nm){
 const s=String(nm||''),m=s.match(/(사업|반기|분기)보고서\s*\((\d{4})\.(\d{2})\)/);if(!m)return null;
 const k=m[1]==='사업'?'FY':m[1]==='반기'?'H1':m[3]==='03'?'Q1':m[3]==='09'?'Q3':null;
 return k?{year:+m[2],k,amended:/^\[[^\]]*정정\]/.test(s.trim())}:null;
}
export async function fetchPeriodic(fetchFn,key,now=Date.now()){
 const c=COMPANIES[0],best=new Map();
 for(const r of await fetchCompany(fetchFn,key,c,now,{from:PERIODIC_FROM,maxPages:5,extra:{pblntf_ty:'A',last_reprt_at:'Y'}})){
  const p=periodicKind(r.report_nm);if(!p)continue;
  const id=p.year+p.k,prev=best.get(id);
  if(!prev||r.rcept_no>prev.rcept_no)best.set(id,{rcept_no:r.rcept_no,rcept_dt:r.rcept_dt,report_nm:r.report_nm,...p}); // 같은 보고서가 둘이면 최신 접수
 }
 const rows=[...best.values()].sort((a,b)=>b.rcept_no.localeCompare(a.rcept_no));
 return {at:new Date(now).toISOString(),source:'OpenDART list.json(정기공시·최종본)',from:PERIODIC_FROM,stock:c.stock,corp_code:c.corp,rows};
}

async function main(){
 const key=process.env.DART_API_KEY;
 // 키를 넣기 전에는 실패 메일이 30분마다 쌓이지 않게 경고만 남기고 끝낸다.
 if(!key){console.log('::warning::DART_API_KEY 비밀값이 없습니다(저장소 Settings → Secrets and variables → Actions). 넣은 뒤 Run workflow로 실행하세요.');return;}
 const companies={};
 for(const c of COMPANIES){
  const rows=await fetchCompany(fetch,key,c);
  companies[c.stock]={co:c.co,name:c.name,corp_code:c.corp,rows};
  console.log(`${c.name}: ${rows.length}건`);
 }
 // 이력 파일(평판 지수용): 실패해도 '최근 공시' 파일 갱신은 그대로 한다.
 try{
  let oldH=null;try{oldH=JSON.parse(await readFile(HISTORY_OUT,'utf8'));}catch{}
  if(needHistory(oldH)){
   const h=await fetchHistory(fetch,key);
   await mkdir('data',{recursive:true});
   await writeFile(HISTORY_OUT,JSON.stringify(h,null,1)+'\n');
   console.log('이력 저장: '+HISTORY_OUT+' ('+Object.values(h.companies).map(c=>c.name+' '+c.rows.length+'건').join(', ')+')');
  }
 }catch(e){console.log('::warning::이력 파일을 만들지 못했습니다: '+String(e.message||e).replaceAll(key,'***'));}
 // 정기보고서 목록(홈페이지용): 실패해도 '최근 공시' 파일 갱신은 그대로 한다.
 try{
  let oldP=null;try{oldP=JSON.parse(await readFile(PERIODIC_OUT,'utf8'));}catch{}
  if(needPeriodic(oldP)){
   const p=await fetchPeriodic(fetch,key);
   if(!p.rows.length)throw Error('정기보고서가 0건');
   await mkdir('data',{recursive:true});
   await writeFile(PERIODIC_OUT,JSON.stringify(p,null,1)+'\n');
   console.log('정기보고서 저장: '+PERIODIC_OUT+' ('+p.rows.length+'건)');
  }
 }catch(e){console.log('::warning::정기보고서 목록을 만들지 못했습니다: '+String(e.message||e).replaceAll(key,'***'));}
 let old=null;try{old=JSON.parse(await readFile(OUT,'utf8'));}catch{}
 const out=buildOutput(old,companies);
 if(!out)console.log('변경 없음');
 else{await mkdir('data',{recursive:true});await writeFile(OUT,JSON.stringify(out,null,1)+'\n');console.log('저장: '+OUT);}
 // 직원 현황(평판 ⑤ 일터·직원) — 실패해도 공시 갱신에는 영향 없음
 try{
  let oldS=null;try{oldS=JSON.parse(await readFile(STAFF_OUT,'utf8'));}catch{}
  if(needStaff(oldS)){const st=await fetchStaff(fetch,key);await mkdir('data',{recursive:true});await writeFile(STAFF_OUT,JSON.stringify(st,null,1)+'\n');console.log('직원 현황 저장: '+Object.values(st.companies).map(c=>c.name+' 보고서 '+c.reports.length+'개').join(', '));}
 }catch(e){console.log('::warning::직원 현황을 받지 못했습니다: '+String(e.message||e).replaceAll(key,'***'));}
 // 상장사 이름 목록(7일에 한 번) — 공시 파일을 먼저 저장한 뒤 맨 끝에(받는 데 오래 걸림). 7일이 지나면 그 뒤 첫 실행에서 받는다(2026-12-02: '밤 22시 실행' 조건은 GitHub가 그 시간 실행을 자주 건너뛰어 없앰). 실패해도 공시 갱신에는 영향 없음.
 try{
  let oldL=null;try{oldL=JSON.parse(await readFile(LISTED_OUT,'utf8'));}catch{}
  if(needListed(oldL)){const l=await fetchListed(fetch,key);await mkdir('data',{recursive:true});await writeFile(LISTED_OUT,JSON.stringify(l)+'\n');console.log('상장사 목록 저장: '+l.n+'곳');}
 }catch(e){console.log('::warning::상장사 목록을 만들지 못했습니다: '+String(e.message||e).replaceAll(key,'***'));}
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href)main().catch(e=>{console.error(String(e.message||e).replaceAll(process.env.DART_API_KEY||'\u0000','***'));process.exit(1);});
