#!/usr/bin/env node
/**
* SeriesGrid 公開フィード収集スクリプト（APIキー完全不要 / Node ESM + cheerio のみ）
*
* 収集方針: 特定作品に限定せず、世の中の漫画・アニメのリリース情報を網羅収集する。
* 2026-12-11 実測で成立したキー不要ソースのみを採用（不成立ソースは README 参照）:
*
* A: Bangumi (api.bgm.tv) カレンダー + エピソードAPI
* 今期放送中のアニメ約114作品について、次回話数・サブタイトル（日本語）・
* 放送日を構造化取得できる。放送局・放送時刻は取れない（time/platform は null）。
* B: Kitsu (kitsu.io/api/edge) upcoming / current
* 続編・新作アニメの開始予定日（日本語タイトル ja_jp あり）と、
* 一部長期放送作品の nextRelease 日時。開始日が月末プレースホルダで
* tba が付くものは date:null + seasonTag として保持する。
* C: BOOK☆WALKER 配信予定 (bookwalker.jp/schedule/?qcat=2)
* マンガ単行本の配信予定を全件（実測1,494件・25ページ）取得。
* 電子配信日であり、紙の発売日と数日ずれる場合がある。
* D: PR TIMES キーワードページ（アニメ / マンガ）
* 続編・第N期・放送決定・発売決定などのニュース見出しから、
* 未来の日付または時期（2027年春など）が読み取れるものだけを news として保持。
*
* 出力: public/data/public_series.json
* { updatedAt, items: [{ externalId, mediaType, seriesTitle, displayTitle,
* episodeOrVolume, date, time, platformOrPublisher, seasonTag, sourceUrl}]}
*
* ルール:
* - 実行日 (JST) より過去の日付は除外（date:null の時期のみ判明分は保持）
* - date 昇順（null は末尾）、重複は externalId と「種別+正規化タイトル+日付」で統合
* - 一部ソースが失敗しても全体は止めない。既存JSONの未来分とマージして保存
* - リクエストはドメイン別スロットル（同ドメイン最大3並列・開始間隔180ms）
*/
import * as cheerio from 'cheerio';
import { readFile, writeFile, mkdir} from 'node:fs/promises';
import { existsSync} from 'node:fs';
import path from 'node:path';
import { fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = path.join(ROOT, 'public', 'data', 'public_series.json');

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
signal: AbortSignal.timeout(30000),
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
async function fetchBangumi(today) {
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
await Promise.all(subjects.map(async (s) => {
try {
const eps = await bangumiEpisodes(s.id);
const next = eps
.filter((e) => e.type === 0 && /^\d{4}-\d{2}-\d{2}$/.test(e.airdate || '') && e.airdate >= today && e.airdate <= addDaysYmd(today, 370))
.sort((a, b) => a.airdate.localeCompare(b.airdate) || (a.ep || 0) - (b.ep || 0))[0];
if (!next) return;
withNext++;
const title = cleanTitle(s.name);
const epLabel = next.ep? `第${next.ep}話`: null;
const sub = cleanTitle(next.name || '');
items.push({
externalId: `bgm_${s.id}_ep${next.ep?? next.airdate}`,
mediaType: 'anime',
seriesTitle: title,
displayTitle: sub? `${title} ${epLabel?? ''}「${sub}」`.replace(/\s+/g, ' ').trim(): title,
episodeOrVolume: epLabel,
date: next.airdate,
time: null,
platformOrPublisher: null,
seasonTag: seasonTagOf(s.air_date),
sourceUrl: `https://bgm.tv/subject/${s.id}`,
});
} catch (e) {
log(`bangumi subject ${s.id} failed: ${e.message}`);
}
}));
log(`bangumi: next episode found for ${withNext}/${subjects.length}`);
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
const KITSU_FIELDS = 'titles,canonicalTitle,status,subtype,startDate,nextRelease,tba,slug';
async function kitsuPage(params) {
const qs = new URLSearchParams(params).toString();
return fetchJson(`https://kitsu.io/api/edge/anime?${qs}`, {
headers: { Accept: 'application/vnd.api+json'},
});
}
function kitsuTitle(a) {
return cleanTitle(a.titles?.ja_jp || a.canonicalTitle || a.titles?.en_jp || '');
}
async function fetchKitsu(today) {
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
const date =!placeholder && a.startDate && a.startDate >= today? a.startDate: null;
const seasonTag = a.tba
? normalizeSeasonTag(a.tba) || seasonTagOf(a.startDate)
: seasonTagOf(a.startDate);
if (!date &&!seasonTag) continue;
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
return items;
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
async function fetchBookWalker(today) {
const firstHtml = await fetchText('https://bookwalker.jp/schedule/?qcat=2&qnot_bnst=2');
const total = parseBwTotal(firstHtml);
const pages = Math.min(BW_MAX_PAGES, Math.max(1, Math.ceil((total || 60) / 60)));
log(`bookwalker manga schedule: total=${total} pages=${pages}`);
const items = parseBwPage(firstHtml, today);
const rest = [];
for (let p = 2; p <= pages; p++) rest.push(p);
await Promise.all(rest.map(async (p) => {
try {
const html = await fetchText(`https://bookwalker.jp/schedule/?qcat=2&qnot_bnst=2&page=${p}`);
items.push(...parseBwPage(html, today));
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
function parseBwPage(html, today) {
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
if (!date || date < today) return;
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
function splitVolume(title) {
let t = title.replace(/（[^）]*）\s*$/g, '').trim();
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
async function loadExisting(today) {
if (!existsSync(OUT_PATH)) return [];
try {
const d = JSON.parse(await readFile(OUT_PATH, 'utf8'));
return (d.items || []).filter((i) =>!i.date || i.date >= today);
} catch {
return [];
}
}
function dedupe(items, today) {
const byId = new Map();
for (const it of items) {
if (it.date && it.date < today) continue;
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
return out;
}

async function main() {
const started = Date.now();
const today = todayJst();
log(`start today(JST)=${today}`);
const existing = await loadExisting(today);
log(`existing future items: ${existing.length}`);

const results = await Promise.allSettled([
fetchBangumi(today),
fetchKitsu(today),
fetchBookWalker(today),
fetchPrTimes(today),
]);
const names = ['bangumi', 'kitsu', 'bookwalker', 'prtimes'];
const fresh = [];
results.forEach((r, i) => {
if (r.status === 'fulfilled') {
log(`source ${names[i]}: ${r.value.length} items`);
fresh.push(...r.value);
} else {
log(`source ${names[i]} FAILED: ${r.reason?.message || r.reason}`);
}
});
if (fresh.length === 0 && existing.length === 0) {
throw new Error('all sources failed and no existing data');
}
const items = dedupe([...existing,...fresh], today);
const counts = {};
for (const i of items) counts[i.mediaType] = (counts[i.mediaType] || 0) + 1;
await mkdir(path.dirname(OUT_PATH), { recursive: true});
await writeFile(OUT_PATH, JSON.stringify({ updatedAt: nowJstIso(), items}, null, 1) + '\n', 'utf8');
log(`saved ${items.length} items ${JSON.stringify(counts)} in ${((Date.now() - started) / 1000).toFixed(1)}s -> ${OUT_PATH}`);
}

main().catch((e) => {
console.error('[fetch-series] fatal:', e);
process.exit(1);
});
