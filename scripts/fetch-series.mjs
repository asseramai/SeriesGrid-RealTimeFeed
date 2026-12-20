#!/usr/bin/env node
/**
* SeriesGrid 公開フィード収集スクリプト（APIキー完全不要 / Node ESM + cheerio のみ）
*
* 収集方針: 特定作品に限定せず、世の中の漫画・アニメのリリース情報を網羅収集する。
* 2026-12-11 実測で成立したキー不要ソースのみを採用（不成立ソースは README 参照）:
*
* A: Bangumi (api.bgm.tv) カレンダー + エピソードAPI
* 今期放送中のアニメ約114作品について、次回話数・サブタイトル（日本語）・
* 放送日を構造化取得できる。既放送話も過去90日分まで遡って取得する。
* 放送局・放送時刻は取れない（time/platform は null）。
* B: Kitsu (kitsu.io/api/edge) upcoming / current
* 続編・新作アニメの開始予定日（日本語タイトル ja_jp あり）と、
* 一部長期放送作品の nextRelease 日時。開始日が月末プレースホルダで
* tba が付くものは date:null + seasonTag として保持する。
* C: BOOK☆WALKER 配信予定 (bookwalker.jp/schedule/?qcat=2)
* マンガ単行本の配信予定を全件（実測1,494件・25ページ）取得。
* 電子配信日であり、紙の発売日と数日ずれる場合がある。
* 配信予定は未来分のみで過去の既刊は取れないため、過去分は既存JSONとの
* 蓄積マージで保持する（Kitsu / PR TIMES の過去分も同様）。
* E: 国立国会図書館サーチ OpenSearch (ndlsearch.ndl.go.jp/api/opensearch)
* NDC 726.1（漫画）で完了月分の既刊を月単位でバックフィルする。
* BOOK☆WALKER 配信予定は未来分のみのため、収集開始前の既刊
* （例: 2026年11月発売分）はこのソースで埋める。発売日は月精度
* （dcterms:issued が YYYY.MM）のため date は月末日 + datePrecision:'month'。
* 対象は過去12か月分。90日より古い分は全件保持せず、シリーズごとの
* 最新巻1件だけを最新刊マーカー（latestMarker）として保持する
* （発売間隔の長い作品、例: HUNTER×HUNTER 39巻 2026年7月発売が
* 保持期間外で永久にヒットしない問題への対策）。
* レート制限が厳しい（実測: 短間隔で HTTP 429）ため、リクエスト開始間隔
* 60秒・直列取得。取得済みの月は出力JSONの meta.ndlFetchedMonths に記録し
* 再取得しない（月末から21日以内だけ登録遅れ対策で再取得する）。
* 1回の実行で使うNDLリクエスト数には上限（既定12件 ≒ 12分）を設け、
* 未取得の古い月は新しい月から順に複数回実行で埋める。
* B2: Kitsu シーズン指定（filter[season]/seasonYear）
* Bangumi カレンダーは今期放送中のみのため、前シーズン終了作品
* （例: 2026年夏 BLACK TORCH、最終話2026-09-19）はカレンダーから外れて
* 欠落する。直近3シーズンの終了作品について最終話（episodeCount +
* endDate）を保持し、保持期限 retainUntil（終了日から210日）まで残す。
* D: PR TIMES キーワードページ（アニメ / マンガ）
* 続編・第N期・放送決定・発売決定などのニュース見出しから、
* 未来の日付または時期（2027年春など）が読み取れるものだけを news として保持。
*
* 出力: public/data/public_series.json
* { updatedAt, items: [{ externalId, mediaType, seriesTitle, displayTitle,
* episodeOrVolume, numericNumber, date, time, platformOrPublisher, seasonTag,
* sourceUrl}]}
* numericNumber は巻数・話数の数値（episodeOrVolume 優先、取れない場合のみ
* displayTitle の巻/話パターンから補助抽出。news は原則 null）。
*
* ルール:
* - 過去90日保持: date が実行日 (JST) - 90日以降のアイテムを保持する。
* 例外として漫画は過去365日まで、シリーズごとの最新巻1件だけを
* 最新刊マーカーとして保持する（date:null の時期のみ判明分は保持、上限あり）
* - date 昇順（null は末尾）、重複は externalId と「種別+正規化タイトル+日付」で統合
* - 一部ソースが失敗しても全体は止めない。既存JSONの保持範囲分とマージして保存
* （未来分のみ取れるソースの過去分は、この蓄積マージで残る）
* - リクエストはドメイン別スロットル（同ドメイン最大3並列・開始間隔180ms）
*/
import * as cheerio from 'cheerio';
import { readFile, writeFile, mkdir} from 'node:fs/promises';
import { existsSync} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = path.join(ROOT, 'public', 'data', 'public_series.json');
const RETAIN_DAYS = 90; // 過去保持期間（日）: date >= 実行日 - RETAIN_DAYS を保持
const MARKER_RETAIN_DAYS = 365; // 漫画の最新刊マーカー保持期間（日）: 90日より古い分はシリーズ最新巻のみ

const UA =
'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 SeriesGridFeedBot/1.0';
const BGM_UA = 'SeriesGridFeedBot/1.0 (https://asseramai-lab.web.app)';

const log = (...a) => console.log('[fetch-series]',...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function todayJst() {
return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo'}).format(new Date());
}
function nowJstIso() {
const parts = new Intl.DateTimeFormat('en-CA', {
timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}).formatToParts(new Date()).reduce((o, p) => ((o[p.type] = p.value), o), {});
return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+09:00`;
}
function pad(n) { return String(n).padStart(2, '0');}
function toYmd(y, m, d) {
const dt = new Date(Date.UTC(y, m - 1, d));
if (dt.getUTCFullYear()!== y || dt.getUTCMonth()!== m - 1 || dt.getUTCDate()!== d) return null;
return `${y}-${pad(m)}-${pad(d)}`;
}
function addDaysYmd(ymd, n) {
const dt = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) + n));
return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}
function normalize(str) {
return String(str?? '')
.normalize('NFKC')
.toLowerCase()
.replace(/[\s　・/／\-‐ー:：!！?？.。,、~〜]/g, '');
}
function cleanTitle(str) {
// 出力JSONに角括弧の注記記号を残さない（電子特典などの注記は丸括弧化）
return String(str ?? '').replace(/\s+/g, ' ').trim()
.replaceAll('\u3010', '（').replaceAll('\u3011', '）')
.replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'");
}
function seasonTagOf(ymd) {
if (!ymd) return null;
const y = ymd.slice(0, 4);
const m = +ymd.slice(5, 7);
const s = m <= 3? '冬': m <= 6? '春': m <= 9? '夏': '秋';
return `${y}年${s}`;
}
function zenToHan(str) {
return String(str).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

// ---------------------------------------------------------------------------
// numericNumber: 巻数・話数の数値抽出
// episodeOrVolume を優先し、取れない場合のみ displayTitle の巻/話パターンで
// 補助抽出する。年号・第N期・seasonTag・日付の数字は拾わない。
// news は原則 null（単行本N巻発売のような明確な表記のみ例外）。
// ---------------------------------------------------------------------------
function validNumber(n, { bare = false} = {}) {
if (!Number.isInteger(n) || n < 1 || n > 9999) return null;
// 素の数字・括弧数字の年号（2027等）を巻数・話数と誤認しない
if (bare && n >= 1900 && n <= 2099) return null;
return n;
}
function numberFromEpisodeOrVolume(ev) {
if (!ev) return null;
const t = zenToHan(String(ev));
const patterns = [
{ re: /第\s*([0-9]{1,4})\s*話/},
{ re: /第\s*([0-9]{1,3})\s*巻/},
{ re: /([0-9]{1,3})\s*巻/},
{ re: /#\s*([0-9]{1,4})/},
{ re: /vol\.?\s*([0-9]{1,4})/i},
{ re: /[（(]\s*([0-9]{1,4})\s*[）)]/, bare: true},
{ re: /^\s*([0-9]{1,4})\s*$/, bare: true},
];
for (const { re, bare} of patterns) {
const m = t.match(re);
if (m) return validNumber(+m[1], { bare: !!bare});
}
return null;
}
function numberFromTitle(title, mediaType) {
const t = zenToHan(String(title ?? ''));
if (mediaType === 'news') {
const m = t.match(/(?:単行本|コミックス?)[^0-9]{0,12}?第?\s*([0-9]{1,3})\s*巻/)
|| t.match(/(?:第|最終)\s*([0-9]{1,3})\s*巻.{0,20}?(?:発売|配信)/);
return m ? validNumber(+m[1]) : null;
}
// 範囲表記（1巻〜3巻等）は単一の巻数を特定できないため拾わない
if (/(?:第\s*)?[0-9]{1,3}\s*巻\s*[〜~～\-]\s*(?:第\s*)?[0-9]{1,3}\s*巻/.test(t)) return null;
const epRe = /第\s*([0-9]{1,4})\s*話/g;
const volRe = /(?:第\s*)?([0-9]{1,3})\s*巻/g;
const order = mediaType === 'manga' ? [volRe, epRe] : [epRe, volRe];
for (const re of order) {
for (const m of t.matchAll(re)) {
const before = t.slice(Math.max(0, m.index - 2), m.index);
if (before.includes('全')) continue; // 全3巻 / 全12話 は総数であり巻数・話数ではない
const after = t.slice(m.index + m[0].length, m.index + m[0].length + 3);
if (after.startsWith('セット')) continue; // 3巻セットも総数
const n = validNumber(+m[1]);
if (n != null) return n;
}
}
return null;
}
export function extractNumericNumber(item) {
return numberFromEpisodeOrVolume(item.episodeOrVolume)
?? numberFromTitle(item.displayTitle, item.mediaType);
}
function finalizeItem(it) {
const out = {
externalId: it.externalId,
mediaType: it.mediaType,
seriesTitle: it.seriesTitle,
displayTitle: it.displayTitle,
episodeOrVolume: it.episodeOrVolume ?? null,
numericNumber: extractNumericNumber(it),
date: it.date ?? null,
time: it.time ?? null,
platformOrPublisher: it.platformOrPublisher ?? null,
seasonTag: it.seasonTag ?? null,
sourceUrl: it.sourceUrl,
};
// 月精度の日付（NDL既刊）と保持期限付き最終話マーカー（Kitsu終了作品）
if (it.datePrecision) out.datePrecision = it.datePrecision;
if (it.retainUntil) out.retainUntil = it.retainUntil;
if (it.latestMarker) out.latestMarker = true;
return out;
}

// ---------------------------------------------------------------------------
// ドメイン別スロットル付き fetch（LiveGrid 踏襲: 同ドメイン最大3並列・間隔180ms）
// ---------------------------------------------------------------------------
const DOMAIN_MAX_CONCURRENT = 3;
const DOMAIN_MIN_INTERVAL_MS = 180;
const domainState = new Map();
async function throttledFetch(url, opts = {}) {
const host = new URL(url).hostname;
let st = domainState.get(host);
if (!st) { st = { running: 0, lastStart: 0, queue: []}; domainState.set(host, st);}
await new Promise((resolve) => { st.queue.push(resolve); pump(st);});
try {
const wait = st.lastStart + DOMAIN_MIN_INTERVAL_MS - Date.now();
if (wait > 0) await sleep(wait);
st.lastStart = Date.now();
return await fetch(url, {
...opts,
headers: { 'User-Agent': UA, Accept: '*/*',...(opts.headers || {})},
redirect: 'follow',
signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
});
} finally {
st.running--;
pump(st);
}
function pump(s) {
while (s.running < DOMAIN_MAX_CONCURRENT && s.queue.length > 0) {
s.running++;
s.queue.shift()();
}
}
}
async function fetchText(url, opts) {
const r = await throttledFetch(url, opts);
if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
return await r.text();
}
async function fetchJson(url, opts) {
const r = await throttledFetch(url, opts);
if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
return await r.json();
}

// ---------------------------------------------------------------------------
// A: Bangumi カレンダー + 次回エピソード
// ---------------------------------------------------------------------------
async function fetchBangumi(today, cutoff) {
const cal = await fetchJson('https://api.bgm.tv/calendar', {
headers: { 'User-Agent': BGM_UA, Accept: 'application/json'},
});
const subjects = [];
const seen = new Set();
for (const day of cal) {
for (const it of day.items || []) {
if (seen.has(it.id)) continue;
seen.add(it.id);
subjects.push(it);
}
}
log(`bangumi calendar: ${subjects.length} subjects`);
const items = [];
let withNext = 0;
let pastCount = 0;
await Promise.all(subjects.map(async (s) => {
try {
const eps = await bangumiEpisodes(s.id);
const dated = eps
.filter((e) => e.type === 0 && /^\d{4}-\d{2}-\d{2}$/.test(e.airdate || ''))
.sort((a, b) => a.airdate.localeCompare(b.airdate) || (a.ep || 0) - (b.ep || 0));
// 過去90日分の既放送話は全話、未来分は従来どおり次回話のみ
const past = dated.filter((e) => e.airdate >= cutoff && e.airdate < today);
const next = dated.find((e) => e.airdate >= today && e.airdate <= addDaysYmd(today, 370));
const chosen = next ? [...past, next] : past;
if (!chosen.length) return;
if (next) withNext++;
pastCount += past.length;
const title = cleanTitle(s.name);
for (const e of chosen) {
const epLabel = e.ep? `第${e.ep}話`: null;
const sub = cleanTitle(e.name || '');
items.push({
externalId: `bgm_${s.id}_ep${e.ep?? e.airdate}`,
mediaType: 'anime',
seriesTitle: title,
displayTitle: sub? `${title} ${epLabel?? ''}「${sub}」`.replace(/\s+/g, ' ').trim(): title,
episodeOrVolume: epLabel,
date: e.airdate,
time: null,
platformOrPublisher: null,
seasonTag: seasonTagOf(s.air_date),
sourceUrl: `https://bgm.tv/subject/${s.id}`,
});
}
} catch (e) {
log(`bangumi subject ${s.id} failed: ${e.message}`);
}
}));
log(`bangumi: next episode found for ${withNext}/${subjects.length}, past episodes in ${RETAIN_DAYS}d: ${pastCount}`);
return items;
}
async function bangumiEpisodes(subjectId) {
const head = { headers: { 'User-Agent': BGM_UA, Accept: 'application/json'}};
const first = await fetchJson(
`https://api.bgm.tv/v0/episodes?subject_id=${subjectId}&type=0&limit=100&offset=0`, head);
const data = first.data || [];
const total = first.total?? data.length;
if (total > 100) {
// 長期放送作品は末尾も取得（未来話は末尾側にある）
const tail = await fetchJson(
`https://api.bgm.tv/v0/episodes?subject_id=${subjectId}&type=0&limit=20&offset=${Math.max(0, total - 20)}`, head);
const ids = new Set(data.map((e) => e.id));
for (const e of tail.data || []) if (!ids.has(e.id)) data.push(e);
}
return data;
}

// ---------------------------------------------------------------------------
// B: Kitsu upcoming（続編・新作の開始予定）+ current nextRelease 補完
// ---------------------------------------------------------------------------
const KITSU_FIELDS = 'titles,canonicalTitle,status,subtype,startDate,endDate,episodeCount,nextRelease,tba,slug';
async function kitsuPage(params) {
const qs = new URLSearchParams(params).toString();
return fetchJson(`https://kitsu.io/api/edge/anime?${qs}`, {
headers: { Accept: 'application/vnd.api+json'},
});
}
function kitsuTitle(a) {
return cleanTitle(a.titles?.ja_jp || a.canonicalTitle || a.titles?.en_jp || '');
}
async function fetchKitsu(today, cutoff) {
const items = [];
// upcoming: TV / ONA / movie を人気順に全件
for (const subtype of ['TV', 'ONA', 'movie']) {
let offset = 0;
for (;;) {
const d = await kitsuPage({
'filter[status]': 'upcoming', 'filter[subtype]': subtype,
sort: 'popularityRank', 'page[limit]': '20', 'page[offset]': String(offset),
'fields[anime]': KITSU_FIELDS,
});
for (const x of d.data || []) {
const a = x.attributes;
const title = kitsuTitle(a);
if (!title) continue;
// tba 付きの月末日はプレースホルダなので日付確定として扱わない
const placeholder = a.tba && a.startDate && /-(01-31|02-28|02-29|03-31|04-30|05-31|06-30|07-31|08-31|09-30|10-31|11-30|12-31)$/.test(a.startDate);
const date =!placeholder && a.startDate && a.startDate >= cutoff? a.startDate: null;
const seasonTag = a.tba
? normalizeSeasonTag(a.tba) || seasonTagOf(a.startDate)
: seasonTagOf(a.startDate);
if (!date &&!seasonTag) continue;
// 開始日が保持範囲より古く時期情報も無いものは陳腐化として落とす
if (a.startDate && a.startDate < cutoff && !a.tba) continue;
items.push({
externalId: `kitsu_${x.id}_start`,
mediaType: 'anime',
seriesTitle: title,
displayTitle: title,
episodeOrVolume: null,
date,
time: null,
platformOrPublisher: subtype === 'movie'? '劇場版': subtype === 'ONA'? '配信': 'TV',
seasonTag,
sourceUrl: `https://kitsu.io/anime/${a.slug || x.id}`,
});
}
offset += (d.data || []).length;
if (!(d.data || []).length || offset >= (d.meta?.count?? 0)) break;
}
}
log(`kitsu upcoming: ${items.length} items`);
// current: nextRelease が未来のものだけ補完（話数は取れない）
let currentCount = 0;
for (let offset = 0; offset < 160; offset += 20) {
const d = await kitsuPage({
'filter[status]': 'current', 'filter[subtype]': 'TV',
sort: 'popularityRank', 'page[limit]': '20', 'page[offset]': String(offset),
'fields[anime]': KITSU_FIELDS,
});
if (!(d.data || []).length) break;
for (const x of d.data) {
const a = x.attributes;
if (!a.nextRelease) continue;
const dt = new Date(a.nextRelease);
const jst = new Intl.DateTimeFormat('en-CA', {
timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
hour: '2-digit', minute: '2-digit', hour12: false,
}).formatToParts(dt).reduce((o, p) => ((o[p.type] = p.value), o), {});
const date = `${jst.year}-${jst.month}-${jst.day}`;
if (date < today) continue;
const title = kitsuTitle(a);
if (!title) continue;
currentCount++;
items.push({
externalId: `kitsu_${x.id}_next_${date}`,
mediaType: 'anime',
seriesTitle: title,
displayTitle: title,
episodeOrVolume: null,
date,
time: `${jst.hour}:${jst.minute}`,
platformOrPublisher: 'TV',
seasonTag: seasonTagOf(a.startDate && a.startDate >= addDaysYmd(today, -200)? a.startDate: date),
sourceUrl: `https://kitsu.io/anime/${a.slug || x.id}`,
});
}
}
log(`kitsu current nextRelease: ${currentCount} items`);
// 終了作品の最終話マーカー: Bangumiカレンダー（今期のみ）から外れた
// 前シーズン終了作品が欠落しないよう、直近3シーズン分を補完する。
// 最終話の日付は endDate、話数は episodeCount（Kitsuのエピソード一覧は
// 403のため個別話の日付・サブタイトルは取れない）。
let latestCount = 0;
const latestCutoff = addDaysYmd(today, -210);
for (const { season, year } of recentSeasons(today, 3)) {
for (const subtype of ['TV', 'ONA']) {
let offset = 0;
for (;;) {
let d;
try {
d = await kitsuPage({
'filter[season]': season, 'filter[seasonYear]': String(year),
'filter[subtype]': subtype, 'filter[status]': 'finished',
'page[limit]': '20', 'page[offset]': String(offset),
'fields[anime]': KITSU_FIELDS,
});
} catch (e) {
log(`kitsu season ${season} ${year} ${subtype} failed: ${e.message}`);
break;
}
for (const x of d.data || []) {
const a = x.attributes;
if (!a.endDate || a.endDate < latestCutoff || a.endDate > today) continue;
if (!a.episodeCount || a.episodeCount < 1) continue;
const title = kitsuTitle(a);
if (!title) continue;
latestCount++;
items.push({
externalId: `kitsu_${x.id}_latest`,
mediaType: 'anime',
seriesTitle: title,
displayTitle: `${title} 第${a.episodeCount}話`,
episodeOrVolume: `第${a.episodeCount}話`,
date: a.endDate,
time: null,
platformOrPublisher: subtype === 'ONA' ? '配信' : 'TV',
seasonTag: seasonTagOf(a.startDate),
sourceUrl: `https://kitsu.io/anime/${a.slug || x.id}`,
retainUntil: addDaysYmd(a.endDate, 210),
});
}
offset += (d.data || []).length;
if (!(d.data || []).length || offset >= (d.meta?.count ?? 0)) break;
}
}
}
log(`kitsu finished latest-episode markers: ${latestCount} items`);
return items;
}
// 実行日を含むシーズンから遡って n シーズン分（Kitsuの season 名）
function recentSeasons(today, n) {
const names = ['winter', 'spring', 'summer', 'fall'];
let idx = Math.floor((+today.slice(5, 7) - 1) / 3);
let year = +today.slice(0, 4);
const out = [];
for (let i = 0; i < n; i++) {
out.push({ season: names[idx], year });
idx--;
if (idx < 0) { idx = 3; year--; }
}
return out;
}
function normalizeSeasonTag(tba) {
const s = String(tba).trim();
const m = s.match(/(Spring|Summer|Fall|Winter)\s+(\d{4})/i);
if (m) {
const map = { spring: '春', summer: '夏', fall: '秋', winter: '冬'};
return `${m[2]}年${map[m[1].toLowerCase()]}`;
}
if (/^\d{4}$/.test(s)) return `${s}年`;
return null;
}

// ---------------------------------------------------------------------------
// C: BOOK☆WALKER 配信予定（マンガ）
// ---------------------------------------------------------------------------
const BW_MAX_PAGES = 40;
async function fetchBookWalker(today, cutoff) {
const firstHtml = await fetchText('https://bookwalker.jp/schedule/?qcat=2&qnot_bnst=2');
const total = parseBwTotal(firstHtml);
const pages = Math.min(BW_MAX_PAGES, Math.max(1, Math.ceil((total || 60) / 60)));
log(`bookwalker manga schedule: total=${total} pages=${pages}`);
const items = parseBwPage(firstHtml, today, cutoff);
const rest = [];
for (let p = 2; p <= pages; p++) rest.push(p);
await Promise.all(rest.map(async (p) => {
try {
const html = await fetchText(`https://bookwalker.jp/schedule/?qcat=2&qnot_bnst=2&page=${p}`);
items.push(...parseBwPage(html, today, cutoff));
} catch (e) {
log(`bookwalker page ${p} failed: ${e.message}`);
}
}));
log(`bookwalker: ${items.length} items`);
return items;
}
function parseBwTotal(html) {
const m = html.match(/全\s*([\d,]+)\s*件/);
return m? +m[1].replaceAll(',', ''): null;
}
function parseBwPage(html, today, cutoff) {
const $ = cheerio.load(html);
const items = [];
// カード単位: タイトルリンクを持つ h3 から近傍のレーベル・日付を拾う
$('h3 a[href*="bookwalker.jp/de"]').each((_, el) => {
const a = $(el);
const href = a.attr('href') || '';
const idm = href.match(/\/de([0-9a-f-]{36})\//);
if (!idm) return;
const scope = a.closest('article.t-c-tile-card');
if (!scope.length) return;
const title = cleanTitle(a.attr('title') || a.text());
if (!title) return;
const dateText = scope.find('.t-c-card-action-parts-date').first().text();
const dm = zenToHan(dateText).match(/(\d{1,2})\/(\d{1,2})/);
if (!dm) return;
const date = inferYearDate(+dm[1], +dm[2], today);
if (!date || date < cutoff) return;
const label = cleanTitle(scope.find('.t-c-tile-card__info.--label').first().text());
const { seriesTitle, volume} = splitVolume(title);
items.push({
externalId: `bw_de${idm[1]}`,
mediaType: 'manga',
seriesTitle,
displayTitle: title,
episodeOrVolume: volume,
date,
time: null,
platformOrPublisher: label || null,
seasonTag: null,
sourceUrl: href,
});
});
return items;
}
function inferYearDate(month, day, today) {
const y = +today.slice(0, 4);
let date = toYmd(y, month, day);
if (!date) return null;
// 配信予定は未来のみのはず。大きく過去なら翌年分
if (date < addDaysYmd(today, -60)) date = toYmd(y + 1, month, day);
return date;
}
export function splitVolume(title) {
let t = title.trim();
// 末尾の注記括弧（電子特典等）を剥がす。ただし（13）のような数字括弧は巻数なので残す
while (/（[^）]*）\s*$/.test(t) && !/（[0-9０-９]+）\s*$/.test(t)) {
t = t.replace(/（[^）]*）\s*$/, '').trim();
}
const patterns = [
/^(.*?)[\s　]*第\s*([0-9０-９]+)\s*巻\s*$/,
/^(.*?)[\s　]*[（(]\s*([0-9０-９]+)\s*[）)]\s*$/,
/^(.*?)[\s　]+vol\.?\s*([0-9０-９]+)\s*$/i,
/^(.*?)[\s　]*([0-9０-９]+)\s*巻\s*$/,
/^(.*?)[\s　]+([0-9０-９]{1,3})\s*$/,
/^(.*?[^\d０-９])([0-9０-９]{1,3})\s*$/,
];
for (const re of patterns) {
const m = t.match(re);
if (m && m[1].trim().length >= 2) {
return { seriesTitle: m[1].trim(), volume: `${zenToHan(m[2])}巻`};
}
}
return { seriesTitle: t, volume: null};
}

// ---------------------------------------------------------------------------
// E: 国立国会図書館サーチ OpenSearch（漫画の既刊バックフィル）
// NDC 726.1 + 発売月範囲で完了月分を全件取得する。発売日は月精度のため
// date は月末日、datePrecision:'month' を付ける（アプリは年月表示）。
// 巻数が数値化できるものだけ保持（キャッチアップ判定に必要なため）。
// レート制限対策: 直列・開始間隔20秒以上・429時は35秒待って1回だけ再試行。
// 取得済みの月は既存JSON蓄積で保持し、月末から21日以内だけ再取得する。
// ---------------------------------------------------------------------------
const NDL_MIN_INTERVAL_MS = 60000;
// OpenSearch は1クエリ最大500件しか返さない（月間総数1,255件でも先頭
// 500件まで。cnt=500 は2026-12-20実測で429が続いたため cnt=200 で
// ページングする）。全体クエリ（タイトル順の先頭500件）に加え、
// 主要出版社別クエリで残りを補う（1か月あたり約12件）。
const NDL_PUBLISHERS = [
'KADOKAWA', '講談社', '集英社', '小学館',
'秋田書店', 'スクウェア・エニックス', '双葉社', '一迅社',
];
let ndlLastStart = 0;
async function fetchNdlPage(url) {
for (let attempt = 0; attempt < 3; attempt++) {
const wait = ndlLastStart + NDL_MIN_INTERVAL_MS - Date.now();
if (wait > 0) await sleep(wait);
ndlLastStart = Date.now();
try {
return await fetchText(url, {
headers: { 'User-Agent': BGM_UA, Accept: 'application/xml' },
timeoutMs: 90000,
});
} catch (e) {
if (attempt < 2 && /HTTP 429/.test(e.message)) {
log(`ndl 429: wait 75s and retry (${attempt + 1}/2)`);
await sleep(75000);
continue;
}
throw e;
}
}
throw new Error('ndl unreachable');
}
function xmlTag(block, tag) {
const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`));
return m ? decodeXml(m[1].trim()) : null;
}
function decodeXml(s) {
return s.replaceAll('&lt;', '<').replaceAll('&gt;', '>')
.replaceAll('&quot;', '"').replaceAll('&apos;', "'")
.replaceAll('&amp;', '&');
}
function ndlVolumeNumber(v) {
if (!v) return null;
const t = zenToHan(String(v).trim());
// NDLの巻表示は出版社により表記が異なる（実測: 39 / 第39巻 / 巻115 / NO.39）
const m = t.match(/^第?\s*([0-9]{1,3})\s*巻?$/)
|| t.match(/^巻\s*([0-9]{1,3})$/)
|| t.match(/^NO\.?\s*([0-9]{1,3})$/i)
|| t.match(/^vol\.?\s*([0-9]{1,3})$/i);
return m ? validNumber(+m[1]) : null;
}
// NDLの題名表記が一般的な表記（BOOK☆WALKER等）と異なる作品の名寄せ。
// アプリの照合は正規化部分一致のため、表記が違うとヒットしない。
const NDL_TITLE_ALIASES = {
'ハンター×ハンター': 'HUNTER×HUNTER',
};
async function fetchNdl(today, cutoff, existing, fetchedMonths) {
const markerCutoff = addDaysYmd(today, -MARKER_RETAIN_DAYS);
// 対象月: markerCutoff を含む月から先月まで（完了月のみ。当月はBOOK☆WALKER担当）
const months = [];
let y = +markerCutoff.slice(0, 4);
let m = +markerCutoff.slice(5, 7);
const curY = +today.slice(0, 4);
const curM = +today.slice(5, 7);
while (y < curY || (y === curY && m < curM)) {
const monthStart = toYmd(y, m, 1);
const monthEnd = addDaysYmd(toYmd(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1), -1);
if (monthEnd >= markerCutoff) months.push({ y, m, monthStart, monthEnd });
m++;
if (m > 12) { m = 1; y++; }
}
const existingByMonth = new Map();
for (const it of existing) {
if (!it.externalId?.startsWith('ndl_') || !it.date) continue;
const key = it.date.slice(0, 7);
existingByMonth.set(key, (existingByMonth.get(key) || 0) + 1);
}
// 処理順: 直近（90日以内）の月を先に、古い月は新しい順に埋める
const recent = months.filter((mo) => mo.monthEnd >= cutoff);
const old = months.filter((mo) => mo.monthEnd < cutoff).reverse();
const ordered = [...recent, ...old];
// 1実行あたりのNDLリクエスト上限（開始間隔60秒のため12件で約12分。
// 2026-12-20実測: このIPでは25秒間隔だと429が頻発し、60秒前後でも
// 時々429になるため、間隔と上限を保守的に設定）。
// ローカルで一括シードする場合は環境変数で引き上げる（0でNDL取得を省略）。
const requestBudget = process.env.NDL_REQUEST_BUDGET === undefined
? 12 : Math.max(0, Number(process.env.NDL_REQUEST_BUDGET) || 0);
let requestsUsed = 0;
const items = [];
const fetched = new Set(fetchedMonths);
for (const mo of ordered) {
const key = mo.monthStart.slice(0, 7);
const have = existingByMonth.get(key) || 0;
const refetchWindow = today <= addDaysYmd(mo.monthEnd, 21);
if (fetched.has(key) && !(mo.monthEnd >= cutoff && refetchWindow && have < 700)) {
log(`ndl ${key}: skip (already fetched, existing ${have})`);
continue;
}
if (!fetched.has(key) && (have >= 700 || (have >= 350 && !refetchWindow))) {
// meta導入前の既存データから取得済みとみなす
fetched.add(key);
log(`ndl ${key}: skip (existing ${have} items, marked fetched)`);
continue;
}
if (requestsUsed >= requestBudget) {
log(`ndl ${key}: deferred (request budget ${requestBudget} reached)`);
continue;
}
let total = null;
let got = 0;
let monthFailed = false;
// 全体クエリ取得済みの月は再取得しない（マーカー集約後の件数で判定）。出版社別は全対象月で補う
// （全体クエリはタイトル順先頭500件までしか返らないため）。
const queries = [
...(have >= 200 ? [] : [null]),
...NDL_PUBLISHERS,
];
for (const publisher of queries) {
if (requestsUsed >= requestBudget) { monthFailed = true; break; }
let qTotal = null;
for (let idx = 1; idx <= 501; idx += 200) {
const params = {
ndc: '726.1', from: mo.monthStart, until: mo.monthEnd,
cnt: '200', idx: String(idx),
};
if (publisher) params.publisher = publisher;
const qs = new URLSearchParams(params).toString();
let xml;
requestsUsed++;
try {
xml = await fetchNdlPage(`https://ndlsearch.ndl.go.jp/api/opensearch?${qs}`);
} catch (e) {
log(`ndl ${key} ${publisher ?? 'all'} idx=${idx} failed: ${e.message}`);
monthFailed = true;
if (qTotal === null) break; // 先頭ページ失敗時はこのクエリを諦める（次回再取得）
continue; // 途中ページは欠けても残りを取りに行く
}
if (qTotal === null) {
const tm = xml.match(/totalResults>(\d+)</);
qTotal = tm ? +tm[1] : 0;
if (!publisher) total = qTotal;
}
const blocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
for (const block of blocks) {
if (xmlTag(block, 'dcndl:genre') !== '漫画') continue;
const vol = ndlVolumeNumber(xmlTag(block, 'dcndl:volume'));
if (vol === null) continue;
let title = cleanTitle(xmlTag(block, 'dc:title') || '');
title = title.split(/\s+[:=]\s+/)[0].trim();
title = NDL_TITLE_ALIASES[title] || title;
if (!title) continue;
const bibId = (block.match(/NDLBibID">([^<]+)</) || [])[1];
const isbn = (block.match(/dcndl:ISBN">([^<]+)</) || [])[1];
const link = xmlTag(block, 'link');
got++;
items.push({
externalId: `ndl_${bibId || (isbn || '').replaceAll('-', '') || `${key}_${normalize(title)}_${vol}`}`,
mediaType: 'manga',
seriesTitle: title,
displayTitle: `${title} ${vol}巻`,
episodeOrVolume: `${vol}巻`,
date: mo.monthEnd,
datePrecision: 'month',
time: null,
platformOrPublisher: cleanTitle(xmlTag(block, 'dc:publisher') || '') || null,
seasonTag: null,
sourceUrl: link || 'https://ndlsearch.ndl.go.jp/',
});
}
if (!blocks.length || idx + 199 >= Math.min(qTotal ?? 0, 500)) break;
}
}
if (!monthFailed) fetched.add(key);
log(`ndl ${key}: total=${total} kept=${got} (existing ${have}${monthFailed ? ', FAILED - retry next run' : ''})`);
}
// 対象範囲外になった古い月の記録は落とす
const validKeys = new Set(months.map((mo) => mo.monthStart.slice(0, 7)));
const fetchedMonthsOut = [...fetched].filter((k) => validKeys.has(k)).sort();
log(`ndl backfill: ${items.length} items, requests=${requestsUsed}, fetchedMonths=${fetchedMonthsOut.join(',')}`);
return { items, fetchedMonths: fetchedMonthsOut };
}

// ---------------------------------------------------------------------------
// D: PR TIMES キーワード（続編・決定ニュース）
// ---------------------------------------------------------------------------
const NEWS_KEYWORDS = ['アニメ', 'マンガ', 'アニメ化', '続編'];
const NEWS_SIGNAL = /(続編|第[0-9０-９]+期|Season\s*[0-9０-９]|2nd\s*Season|放送決定|放送開始|アニメ化|劇場版|公開決定|発売決定|発売！|巻が|配信決定|配信開始|制作決定|上映決定)/;
const NEWS_EXCLUDE = /(フィギュア|あらすじ|先行カット|先行場面|ポップアップ|コラボレーション|グッズ|くじ|カフェ|展覧会|原画展)/;
async function fetchPrTimes(today) {
const items = [];
for (const kw of NEWS_KEYWORDS) {
try {
const html = await fetchText(`https://prtimes.jp/topics/keywords/${encodeURIComponent(kw)}`);
const got = parsePrTimes(html, today); log(`prtimes ${kw}: html=${html.length}B got=${got.length}`); items.push(...got);
} catch (e) {
log(`prtimes ${kw} failed: ${e.message}`);
}
}
log(`prtimes news: ${items.length} items`);
return items;
}
function parsePrTimes(html, today) {
const $ = cheerio.load(html);
const items = [];
const seen = new Set();
$('a.link-title-item').each((_, el) => {
const a = $(el);
const href = a.attr('href') || '';
const idm = href.match(/\/rd\/p\/([\d.]+)\.html/);
if (!idm || seen.has(idm[1])) return;
seen.add(idm[1]);
const title = cleanTitle(a.text());
if (!NEWS_SIGNAL.test(title) || NEWS_EXCLUDE.test(title)) return;
const { date, seasonTag} = extractFutureTiming(title, today);
if (!date &&!seasonTag) return;
const quoted = title.match(/『([^』]{2,60})』/) || title.match(/「([^」]{2,60})」/);
const seriesTitle = quoted? quoted[1].trim(): title.slice(0, 40);
const article = a.closest('article');
const company = cleanTitle(article.find('a.link-name-company').first().attr('title') || '').replace(/のプレスリリース$/, '');
items.push({
externalId: `prtimes_${idm[1]}`,
mediaType: 'news',
seriesTitle,
displayTitle: title,
episodeOrVolume: null,
date,
time: null,
platformOrPublisher: company || null,
seasonTag,
sourceUrl: `https://prtimes.jp${href}`,
});
});
return items;
}
function extractFutureTiming(title, today) {
const t = zenToHan(title);
const y = +today.slice(0, 4);
// 2027年1月20日 / 2027年1月 / 1月20日
let m = t.match(/(20\d\d)年\s*(\d{1,2})月\s*(\d{1,2})日/);
if (m) {
const date = toYmd(+m[1], +m[2], +m[3]);
// 年付きで過去の日付は過去の発表として扱い、月日だけの再解釈をしない
if (date && date >= today) return { date, seasonTag: seasonTagOf(date)};
if (date) return { date: null, seasonTag: null};
}
m = t.match(/(20\d\d)年\s*(春|夏|秋|冬)/);
if (m) {
const order = { '冬': 0, '春': 1, '夏': 2, '秋': 3 };
const cur = order[seasonTagOf(today).slice(5)];
if (+m[1] > y || (+m[1] === y && order[m[2]] >= cur)) return { date: null, seasonTag: `${m[1]}年${m[2]}`};
return { date: null, seasonTag: null};
}
m = t.match(/(20\d\d)年\s*(\d{1,2})月/);
if (m && +m[1] >= y) {
const date = toYmd(+m[1], +m[2], 1);
return { date: null, seasonTag: seasonTagOf(date)};
}
m = t.match(/(20\d\d)年/);
if (m && +m[1] > y) return { date: null, seasonTag: `${m[1]}年`};
m = t.match(/(\d{1,2})月\s*(\d{1,2})日/);
if (m) {
const date = inferYearDate(+m[1], +m[2], today);
if (date && date >= today && date <= addDaysYmd(today, 370)) {
return { date, seasonTag: seasonTagOf(date)};
}
}
return { date: null, seasonTag: null};
}

// ---------------------------------------------------------------------------
// 統合
// ---------------------------------------------------------------------------
async function loadExisting(cutoff, today, markerCutoff) {
if (!existsSync(OUT_PATH)) return { items: [], fetchedMonths: [] };
try {
const d = JSON.parse(await readFile(OUT_PATH, 'utf8'));
// 過去90日分も含め保持範囲内をマージ対象にする（蓄積で過去分が残る）。
// retainUntil 付き（終了アニメ最終話マーカー）は期限まで保持する。
// 漫画は最新刊マーカー候補として過去365日分まで保持し、統合時に
// シリーズごとの最新巻1件へ集約する。
const items = (d.items || []).filter(
(i) => !i.date || i.date >= cutoff || (i.retainUntil && i.retainUntil >= today)
|| (i.mediaType === 'manga' && i.date >= markerCutoff && extractNumericNumber(i) != null)
);
const fetchedMonths = Array.isArray(d.meta?.ndlFetchedMonths) ? d.meta.ndlFetchedMonths : [];
return { items, fetchedMonths };
} catch {
return { items: [], fetchedMonths: [] };
}
}
export function dedupe(items, cutoff, today, markerCutoff) {
const byId = new Map();
for (const it of items) {
if (it.date && it.date < cutoff && !(it.retainUntil && it.retainUntil >= today)
&& !(it.mediaType === 'manga' && it.date >= markerCutoff && extractNumericNumber(it) != null)) continue;
byId.set(it.externalId, it); // 後勝ち（新規取得を後に渡す）
}
const byKey = new Map();
for (const it of byId.values()) {
const key = it.date
? `${it.mediaType}|${normalize(it.seriesTitle)}|${it.date}|${it.episodeOrVolume?? ''}`
: `${it.mediaType}|${normalize(it.seriesTitle)}|null|${it.seasonTag?? ''}|${it.externalId}`;
const prev = byKey.get(key);
// 情報量が多い方（話数・時刻あり）を優先
const score = (x) => (x.episodeOrVolume? 2: 0) + (x.time? 1: 0) + (x.platformOrPublisher? 1: 0);
if (!prev || score(it) > score(prev)) byKey.set(key, it);
}
let out = [...byKey.values()];
// 月精度（NDL既刊）と日精度（BOOK☆WALKER）が同じ巻で重なる場合は日精度を残す。
// Kitsu最終話マーカーと Bangumi の同話が重なる場合は Bangumi を残す。
const exactMangaKeys = new Set(
out.filter((i) => i.mediaType === 'manga' && i.datePrecision !== 'month')
.map((i) => `${normalize(i.seriesTitle)}|${extractNumericNumber(i)}`)
);
const bangumiAnimeKeys = new Set(
out.filter((i) => i.mediaType === 'anime' && !i.externalId.endsWith('_latest'))
.map((i) => `${normalize(i.seriesTitle)}|${extractNumericNumber(i)}`)
);
out = out.filter((i) => {
if (i.mediaType === 'manga' && i.datePrecision === 'month') {
return !exactMangaKeys.has(`${normalize(i.seriesTitle)}|${extractNumericNumber(i)}`);
}
if (i.mediaType === 'anime' && i.externalId.endsWith('_latest')) {
return !bangumiAnimeKeys.has(`${normalize(i.seriesTitle)}|${extractNumericNumber(i)}`);
}
return true;
});
// 90日より古い漫画はシリーズごとの最新巻1件だけを最新刊マーカーとして残す。
// 保持範囲内（90日以内・未来）に同等以上の巻があるシリーズはマーカー不要。
const newerMangaMax = new Map();
for (const i of out) {
if (i.mediaType !== 'manga' || !i.date || i.date < cutoff) continue;
const n = extractNumericNumber(i);
if (n == null) continue;
const k = normalize(i.seriesTitle);
if (n > (newerMangaMax.get(k) ?? 0)) newerMangaMax.set(k, n);
}
const markerBySeries = new Map();
for (const i of out) {
if (i.mediaType !== 'manga' || !i.date || i.date >= cutoff) continue;
const n = extractNumericNumber(i);
if (n == null) continue;
const k = normalize(i.seriesTitle);
const prev = markerBySeries.get(k);
if (!prev || n > extractNumericNumber(prev)
|| (n === extractNumericNumber(prev) && i.date > prev.date)) {
markerBySeries.set(k, i);
}
}
out = out.filter((i) => {
if (i.mediaType !== 'manga' || !i.date || i.date >= cutoff) return true;
const k = normalize(i.seriesTitle);
if (markerBySeries.get(k) !== i) return false;
return extractNumericNumber(i) > (newerMangaMax.get(k) ?? 0);
});
for (const i of out) {
if (i.mediaType === 'manga' && i.date && i.date < cutoff) {
i.latestMarker = true;
i.retainUntil = addDaysYmd(i.date, MARKER_RETAIN_DAYS);
}
}
// date:null ニュースの無制限蓄積を防ぐ（externalId 降順で最大200件）
const nullNews = out.filter((i) =>!i.date && i.mediaType === 'news')
.sort((a, b) => b.externalId.localeCompare(a.externalId));
if (nullNews.length > 200) {
const drop = new Set(nullNews.slice(200).map((i) => i.externalId));
out = out.filter((i) =>!drop.has(i.externalId));
}
out.sort((a, b) => {
if (a.date && b.date) return a.date.localeCompare(b.date) || a.seriesTitle.localeCompare(b.seriesTitle, 'ja');
if (a.date) return -1;
if (b.date) return 1;
return (a.seasonTag || '').localeCompare(b.seasonTag || '') || a.seriesTitle.localeCompare(b.seriesTitle, 'ja');
});
// 既存JSON由来のアイテムにも numericNumber を付与し、フィールド順を揃える
return out.map(finalizeItem);
}

async function main() {
const started = Date.now();
const today = todayJst();
const cutoff = addDaysYmd(today, -RETAIN_DAYS);
const markerCutoff = addDaysYmd(today, -MARKER_RETAIN_DAYS);
log(`start today(JST)=${today} retain from ${cutoff} (${RETAIN_DAYS}d), manga markers from ${markerCutoff}`);
const { items: existing, fetchedMonths } = await loadExisting(cutoff, today, markerCutoff);
log(`existing retained items: ${existing.length}, ndl fetched months: ${fetchedMonths.join(',') || 'none'}`);

const results = await Promise.allSettled([
fetchBangumi(today, cutoff),
fetchKitsu(today, cutoff),
fetchBookWalker(today, cutoff),
fetchPrTimes(today),
fetchNdl(today, cutoff, existing, fetchedMonths),
]);
const names = ['bangumi', 'kitsu', 'bookwalker', 'prtimes', 'ndl'];
const fresh = [];
let ndlFetchedMonths = fetchedMonths;
results.forEach((r, i) => {
if (r.status === 'fulfilled') {
if (names[i] === 'ndl') {
log(`source ndl: ${r.value.items.length} items`);
fresh.push(...r.value.items);
ndlFetchedMonths = r.value.fetchedMonths;
} else {
log(`source ${names[i]}: ${r.value.length} items`);
fresh.push(...r.value);
}
} else {
log(`source ${names[i]} FAILED: ${r.reason?.message || r.reason}`);
}
});
if (fresh.length === 0 && existing.length === 0) {
throw new Error('all sources failed and no existing data');
}
const items = dedupe([...existing,...fresh], cutoff, today, markerCutoff);
const counts = {};
for (const i of items) counts[i.mediaType] = (counts[i.mediaType] || 0) + 1;
await mkdir(path.dirname(OUT_PATH), { recursive: true});
await writeFile(OUT_PATH, JSON.stringify(
{ updatedAt: nowJstIso(), meta: { ndlFetchedMonths }, items }, null, 1) + '\n', 'utf8');
const pastItems = items.filter((i) => i.date && i.date < today);
const numericCount = items.filter((i) => i.numericNumber != null).length;
const markerCount = items.filter((i) => i.latestMarker).length;
log(`past items retained: ${pastItems.length} (oldest ${pastItems[0]?.date ?? 'none'}), manga latest markers: ${markerCount}, numericNumber: ${numericCount}/${items.length}`);
log(`saved ${items.length} items ${JSON.stringify(counts)} in ${((Date.now() - started) / 1000).toFixed(1)}s -> ${OUT_PATH}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
main().catch((e) => {
console.error('[fetch-series] fatal:', e);
process.exit(1);
});
}
