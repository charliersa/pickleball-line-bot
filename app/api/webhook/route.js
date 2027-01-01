// LINE Messaging API Webhook（Vercel Function / Next.js App Router Route Handler）
// - 有人加入群組 → 自動回歡迎訊息並 @ 新成員；機器人被拉進群組 → 自我介紹
// - 群組裡輸入「名單」→ 回最近一場的最新名單卡（週五、週日都有就發合併卡）；一對一聊天不回，避免名單外流
// - 群組裡輸入「取消報名」或「請假」→ 直接取消最新一場的報名（會員則登記本次請假），回覆最新名單卡
// - 機器人回覆的名單卡上「取消報名」按鈕是 postback：在聊天室按一下就取消，不用開網頁
// - 歡迎卡片：每個近期場次各有依程度分開的報名按鈕（例如 3.0+／2.0）、加入行事曆、取消報名
//   報名按鈕是 postback：按一下機器人就直接寫入接龍，回覆 @ 本人 + 最新名單卡，不開網頁
// - 群組裡輸入「3.0」「2.0」（也可以「報名3.0」「+1 2.0」，可加「五」「日」指定時段）→ 直接接龍最近一場對應程度的場地
//   （報名者從網站發的名單卡，LINE 規定按鈕只能開網址，所以一鍵取消只能由機器人的卡片提供）
// 需要在 Vercel 設定環境變數：LINE_CHANNEL_SECRET、LINE_CHANNEL_ACCESS_TOKEN
import crypto from 'node:crypto';

const LIFF_URL = 'https://liff.line.me/2012621364-BTCqnFfK';
// 跟報名系統（pickleball-attack 的 index.js）共用同一個 Firebase 專案
const DB_URL = 'https://pickleball-ad66b-default-rtdb.asia-southeast1.firebasedatabase.app';
const CANCEL_WORDS = ['取消報名', '請假'];
const LIST_WORDS = ['名單', '報名名單', '最新名單', '看名單'];
const RECENT_CHAINS = 6;      // 「取消報名」從最近建立的幾場接龍裡找
const COURT_SIZE = 8;         // 每面上限人數（跟試算表「營運總覽」一致）
const FLEX_MAX_ROWS = 40;
const PLANS = ['季繳', '月繳'];
const DAY_LABEL = { sun: '週日', fri: '週五' };
// 場地固定是鹿角 5、6 號場（跟報名網站 sheet.js 的 COURT_NOS 一致）；其他場地號碼的舊接龍與會員不處理
const COURT_NOS = ['5', '6'];
// 各類場地的圖示與按鈕顏色（跟網站 sheet.js 的 KINDS 對應）
const KIND_STYLE = {
  挑戰: { icon: '🔥', color: '#FF9A1F' },
  車輪戰: { icon: '🎡', color: '#FF9A1F' },
  交流: { icon: '⚔️', color: '#3D7BFF' },
  初學: { icon: '🌱', color: '#1DB446' },
};

// court 有值時網站會直接選那面場並勾好自己（index.js 的 &c= 參數）
const chainUrl = (id, court) => `${LIFF_URL}?e=${encodeURIComponent(id)}${court ? `&c=${encodeURIComponent(court)}` : ''}`;

// ---------- Firebase REST ----------
async function db(path, { method = 'GET', body, query = '' } = {}) {
  const res = await fetch(`${DB_URL}/${path}.json${query}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Firebase ${method} ${path} 失敗：${res.status} ${await res.text()}`);
  return res.json();
}

// 最近建立的接龍（新的在前）
// 優先用 Firebase 依 createdAt 查詢（需要規則 .indexOn: ["createdAt"]）；索引沒設好時改成讀全部接龍自己排序
async function recentChains(limit) {
  let data;
  try {
    data = await db('chains', { query: `?orderBy=${encodeURIComponent('"createdAt"')}&limitToLast=${limit}` });
  } catch (err) {
    console.warn('依 createdAt 查詢失敗，改讀全部接龍', err.message);
    data = await db('chains');
  }
  return Object.entries(data || {})
    .map(([id, c]) => ({ id, ...c }))
    .filter((c) => c && 'price' in c && chainCourts(c).length) // 跳過沒有 4、5 號場的舊接龍
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, limit);
}

// 接龍只存「1/3（日）」：依建立時間推年份（例如 11 月開 1 月的團算成隔年）
function chainIso(c) {
  const m = String(c.date || '').match(/(\d{1,2})\/(\d{1,2})/);
  if (!m) return '';
  const created = new Date((c.createdAt || Date.now()) + 8 * 3600e3); // 台灣時間
  let y = created.getUTCFullYear();
  const mo = Number(m[1]);
  if (mo < created.getUTCMonth() + 1 - 6) y += 1;
  return `${y}-${String(mo).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
}

const todayIso = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

// 歡迎訊息用的報名場次：還沒打的場次，週五、週日各取最近的一場（同一天開了好幾次團取最後建立的）
// 都沒有就退回最新建立的一場；再沒有（或查詢失敗）回傳空陣列，卡片改放主連結
async function upcomingChains() {
  try {
    const list = await recentChains(12);
    const today = todayIso();
    const pick = {};
    for (const c of list) { // list 是新建立的在前，同日期保留第一個（最新建立）
      const iso = chainIso(c);
      if (!iso || iso < today) continue;
      const d = chainDay(c);
      if (!pick[d] || iso < pick[d].iso) pick[d] = { ...c, iso };
    }
    const upcoming = Object.values(pick).sort((a, b) => a.iso.localeCompare(b.iso));
    return upcoming.length ? upcoming : list.slice(0, 1);
  } catch (err) {
    console.error('查詢接龍失敗', err);
    return [];
  }
}

// ---------- 跟網站相同的名額邏輯（index.js） ----------
function normalizeMember(key, m) {
  const court = String(m?.court);
  if (!m || !PLANS.includes(m.plan) || !COURT_NOS.includes(court) || !DAY_LABEL[m.day]) return null;
  if (key !== `${key.split('_')[0]}_${m.day}`) return null; // key 結尾要跟時段一致
  return {
    key,
    lineId: key.split('_')[0],
    name: String(m.name || '會員'),
    plan: m.plan,
    day: m.day,
    court,
  };
}

function cleanMembers(val) {
  return Object.entries(val || {}).map(([k, m]) => normalizeMember(k, m)).filter(Boolean);
}

const chainDay = (c) => (DAY_LABEL[c.day] ? c.day : 'sun');

function memberOf(uid, day, members) {
  return members.find((m) => m.key === `${uid}_${day}`) || null;
}

// 只取 4、5 號場；沒存 courts 的舊接龍回傳空陣列
function chainCourts(c) {
  const src = c.courts || {};
  return Object.keys(src).filter((no) => COURT_NOS.includes(no)).sort((a, b) => a - b)
    .map((no) => ({ no, kind: src[no].kind, name: src[no].name, level: src[no].level }));
}

const friendList = (e) => Object.values(e?.friends || {}).filter(Boolean);
const headsOf = (e) => (e.self === false ? 0 : 1) + (e.guests || 0);
const friendDuprs = (e) => Array.from({ length: e?.guests || 0 }, (_, i) => e.friendDupr?.[i] || null);
const withDupr = (name, d) => (d ? `${name} ${d}` : name);

function personLabel(e) {
  const fd = friendDuprs(e);
  const names = friendList(e).map((n, i) => withDupr(n, fd[i]));
  if (e.self === false) return names.length ? `${names.join('、')}（${e.name} 代報）` : `${e.name} 代報 ${e.guests} 位`;
  const me = withDupr(e.name, e.dupr);
  if (!e.guests) return me;
  return `${me} +${e.guests}${names.length ? `（${names.join('、')}）` : ''}`;
}

function splitEntries(list, capacity) {
  const sorted = [...list].sort((a, b) => (a.ts - b.ts) || a.uid.localeCompare(b.uid));
  const confirmed = [];
  const waitlist = [];
  let used = 0;
  for (const e of sorted) {
    const need = headsOf(e);
    if (!waitlist.length && used + need <= capacity) { confirmed.push(e); used += need; } else waitlist.push(e);
  }
  return { confirmed, waitlist, used };
}

function courtData(c, court, members) {
  const day = chainDay(c);
  const ms = members.filter((m) => m.day === day && m.court === court.no)
    .map((m) => ({ ...m, leave: !!c.leaves?.[m.key] }));
  const active = ms.filter((m) => !m.leave).length;
  const cap = Math.max(0, COURT_SIZE - active);
  const entries = Object.entries(c.entries || {}).filter(([, e]) => e.court === court.no).map(([uid, e]) => ({ uid, ...e }));
  const s = splitEntries(entries, cap);
  return { ...court, members: ms, active, cap, ...s, total: active + s.used };
}

// ---------- 共用接龍（兩面場程度一樣時，例如週五兩面都 3.0+；跟網站 index.js 的 poolData 一致） ----------
// 兩面場合成一條名單：名額相加、依報名時間先來先排、額滿一起候補，場地到現場再分。
// 資料格式不變（每筆報名仍存 court），只是算正取／候補和顯示時兩面一起算
const isPooled = (c) => { const cs = chainCourts(c); return cs.length > 1 && sameLevel(cs); };

function poolData(c, members) {
  const cds = chainCourts(c).map((court) => courtData(c, court, members));
  const nos = cds.map((x) => x.no);
  const active = cds.reduce((sum, x) => sum + x.active, 0);
  const cap = Math.max(0, COURT_SIZE * cds.length - active);
  const entries = Object.entries(c.entries || {}).filter(([, e]) => nos.includes(String(e.court))).map(([uid, e]) => ({ uid, ...e }));
  const s = splitEntries(entries, cap);
  return {
    ...cds[0], no: nos.join('、'), nos, name: '共用接龍', kind: null, pooled: true, size: COURT_SIZE * cds.length,
    members: cds.flatMap((x) => x.members), active, cap, ...s, total: active + s.used,
  };
}

const courtsFor = (c, members) => (isPooled(c) ? [poolData(c, members)] : chainCourts(c).map((court) => courtData(c, court, members)));
const sizeOf = (cd) => cd.size || COURT_SIZE;

// 共用接龍時新報名存到人數較少的那面場
function lighterCourt(c, members) {
  return chainCourts(c).map((court) => courtData(c, court, members))
    .sort((a, b) => a.total - b.total || Number(a.no) - Number(b.no))[0];
}

function memberLine(cd) {
  const on = cd.members.filter((m) => !m.leave).map((m) => m.name);
  const off = cd.members.filter((m) => m.leave).map((m) => m.name);
  return `👑 會員 ${on.length}/${cd.members.length}：${on.join('、') || '—'}${off.length ? `（${off.join('、')} 請假）` : ''}`;
}

// ---------- 名單卡（跟網站的卡片相同，但「取消報名」是一鍵 postback） ----------
// 名單卡「指令」列：依這場的場地列出要打的數字（打字接龍會配到建議程度最接近的場地）
// 兩面場程度一樣（例如週五都是 3.0+）時，數字分不出場地，改成打「5號」「6號」選場
const levelKey = (lv) => levelNum(lv).toFixed(1);
const sameLevel = (courts) => new Set(courts.map((cd) => levelKey(cd.level))).size < courts.length;
const courtTag = (cd, courts) => (sameLevel(courts) ? `${cd.no}號 ` : '');

function commandText(courts) {
  if (sameLevel(courts)) {
    const nos = courts.map((cd) => `「${cd.no}號」`).join('');
    return `群組輸入${nos}選場地，輸入「${levelKey(courts[0].level)}」排還有空位的場\n輸入「取消報名」取消，會員輸入「請假」`;
  }
  const nums = courts.map((cd) => `「${levelKey(cd.level)}」報 ${cd.no}號場`);
  return `群組輸入${nums.join('、')}\n輸入「取消報名」取消，會員輸入「請假」`;
}

function infoRow(label, value) {
  return {
    type: 'box', layout: 'baseline', spacing: 'sm',
    contents: [
      { type: 'text', text: label, color: '#aaaaaa', size: 'sm', flex: 1 },
      { type: 'text', text: String(value || '—'), color: '#666666', size: 'sm', flex: 4, wrap: true },
    ],
  };
}

// 名單區（每面場：標題、會員、單次正取、候補），一團一張和合併卡共用同一套排法
function chainListRows(courts, maxRows = FLEX_MAX_ROWS) {
  const rows = [];
  let budget = maxRows;
  const addList = (label, color, list) => {
    rows.push({ type: 'text', text: label, weight: 'bold', size: 'sm', color, margin: 'sm' });
    list.slice(0, budget).forEach((e, i) => rows.push({ type: 'text', text: `${i + 1}. ${personLabel(e)}`, size: 'sm', wrap: true }));
    if (list.length > budget) rows.push({ type: 'text', text: `…還有 ${list.length - budget} 位`, size: 'xs', color: '#aaaaaa' });
    budget = Math.max(0, budget - list.length);
  };
  for (const cd of courts) {
    rows.push({ type: 'separator', margin: 'lg' });
    rows.push({ type: 'text', text: `${cd.no}號場｜${cd.name}（${cd.level}）　${cd.total}/${sizeOf(cd)}`, weight: 'bold', size: 'md', margin: 'lg', wrap: true });
    rows.push({ type: 'text', text: memberLine(cd), size: 'sm', color: '#555555', wrap: true });
    addList(`單次正取 ${cd.used}/${cd.cap}`, '#1DB446', cd.confirmed);
    if (!cd.confirmed.length) rows.push({ type: 'text', text: '（還沒有人報名）', size: 'sm', color: '#aaaaaa' });
    if (cd.waitlist.length) addList(`候補 ${cd.waitlist.length} 組`, '#FF8C00', cd.waitlist);
  }
  return rows;
}

// 一團的標題區
function chainHeadRows(c, courts) {
  const day = DAY_LABEL[chainDay(c)];
  return [
    { type: 'text', text: c.week ? `🏓 進擊的匹克團｜${day}第 ${c.week} 場` : `🏓 進擊的匹克團｜${day}`, size: 'xs', color: '#1DB446', weight: 'bold' },
    { type: 'text', text: c.title, weight: 'bold', size: 'xl', wrap: true },
    infoRow('日期', c.date),
    infoRow('時間', c.time),
    infoRow('地點', c.place),
    infoRow('單次', `${typeof c.price === 'number' ? c.price : 180} 元／人`),
    ...(c.note ? [infoRow('備註', c.note)] : []),
    infoRow('指令', commandText(courts)),
  ];
}

// 一團的按鈕；dayTag 有值時按鈕前面加上「週日」「週五」
function chainButtonRows(c, courts, dayTag = '') {
  const pre = dayTag ? `${dayTag} ` : '';
  if (courts.length === 1 && courts[0].pooled) {
    const cd = courts[0];
    const b = (style, label, action, color) => ({ type: 'button', style, height: 'sm', flex: 1, adjustMode: 'shrink-to-fit', ...(color ? { color } : {}), action: { ...action, label: label.slice(0, 40) } });
    return [
      {
        type: 'box', layout: 'horizontal', spacing: 'sm',
        contents: [
          b('primary', `${pre}🏓 ${cd.level} +1`, { type: 'postback', data: `a=join&e=${c.id}`, displayText: `+1 ${c.date} ${cd.level}`.slice(0, 300) }, '#1DB446'),
          b('secondary', `${pre}取消報名`, { type: 'postback', data: `a=cancel&e=${c.id}`, displayText: `取消報名 ${c.date}`.slice(0, 300) }),
        ],
      },
      {
        type: 'box', layout: 'horizontal', spacing: 'sm',
        contents: [
          b('secondary', `${pre}帶朋友 / 修改`, { type: 'uri', uri: chainUrl(c.id) }),
          ...(calendarUrl(c) ? [b('secondary', '📆 加入行事曆', { type: 'uri', uri: calendarUrl(c) })] : []),
        ],
      },
    ];
  }
  return [
    // 一鍵接龍：postback，機器人直接寫入報名（跟歡迎卡片的程度按鈕相同）
    {
      type: 'box', layout: 'horizontal', spacing: 'sm',
      contents: courts.map((cd) => {
        const st = KIND_STYLE[cd.kind] || { icon: '🏓', color: '#1DB446' };
        return {
          type: 'button', style: 'primary', height: 'sm', color: st.color, flex: 1, adjustMode: 'shrink-to-fit',
          action: {
            type: 'postback',
            label: `${pre}${st.icon} ${courtTag(cd, courts)}${cd.level} +1`.slice(0, 40),
            data: `a=join&e=${c.id}&c=${cd.no}`,
            displayText: `+1 ${c.date} ${courtTag(cd, courts)}${cd.level}`.slice(0, 300),
          },
        };
      }),
    },
    // 依場地分開取消：只取消那面場的報名（會員按自己的場＝請假）
    {
      type: 'box', layout: 'horizontal', spacing: 'sm',
      contents: courts.map((cd) => ({
        type: 'button', style: 'secondary', height: 'sm', flex: 1, adjustMode: 'shrink-to-fit',
        action: { type: 'postback', label: `${pre}取消 ${courtTag(cd, courts)}${cd.level}`.slice(0, 40), data: `a=cancel&e=${c.id}&c=${cd.no}`, displayText: `取消報名 ${c.date} ${courtTag(cd, courts)}${cd.level}`.slice(0, 300) },
      })),
    },
    {
      type: 'box', layout: 'horizontal', spacing: 'sm',
      contents: [
        { type: 'button', style: 'secondary', height: 'sm', flex: 1, adjustMode: 'shrink-to-fit', action: { type: 'uri', label: `${pre}帶朋友 / 修改`.slice(0, 40), uri: chainUrl(c.id) } },
        ...(calendarUrl(c) ? [{ type: 'button', style: 'secondary', height: 'sm', flex: 1, adjustMode: 'shrink-to-fit', action: { type: 'uri', label: '📆 加入行事曆', uri: calendarUrl(c) } }] : []),
      ],
    },
  ];
}

function buildChainFlex(c, members) {
  const courts = courtsFor(c, members);
  const alt = courts.map((cd) => `${cd.no}號 ${cd.total}/${sizeOf(cd)}`).join('、');
  return {
    type: 'flex',
    altText: `【接龍】${c.title} ${alt}`,
    contents: {
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [...chainHeadRows(c, courts), ...chainListRows(courts)] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: chainButtonRows(c, courts) },
    },
  };
}

// ---------- 週五＋週日合併名單卡（跟網站 index.js 的 buildWeekFlex 對應） ----------
// 一張卡放兩團，每團的名單排法跟一團一張完全一樣，按鈕放在各自那團的名單下面（週日、週五分開）
const WEEK_CARD = true;     // 關掉就回到一團一張卡

function buildWeekFlex(list, members) {
  const parts = list.map((c) => ({ c, courts: courtsFor(c, members) }));
  const alt = parts.map(({ c, courts }) => `${c.date} ${courts.map((cd) => `${cd.no}號 ${cd.total}/${sizeOf(cd)}`).join('、')}`).join('｜');
  const perDay = Math.floor(FLEX_MAX_ROWS / parts.length);
  const blocks = parts.map(({ c, courts }, i) => ({
    type: 'box', layout: 'vertical', spacing: 'md',
    ...(i ? { margin: 'xxl' } : {}),
    contents: [
      ...(i ? [{ type: 'separator', margin: 'none', color: '#1DB446' }] : []),
      ...chainHeadRows(c, courts),
      ...chainListRows(courts, perDay),
      { type: 'separator', margin: 'lg' },
      { type: 'box', layout: 'vertical', spacing: 'sm', margin: 'lg', contents: chainButtonRows(c, courts, DAY_LABEL[chainDay(c)]) },
    ],
  }));
  return {
    type: 'flex',
    altText: `【本週名單】${alt}`.slice(0, 400),
    contents: { type: 'bubble', body: { type: 'box', layout: 'vertical', spacing: 'md', contents: blocks } },
  };
}

// 機器人回覆用的名單卡：找得到另一個時段還沒打的最近一場就發合併卡，否則發原本一團一張
async function listCard(c, members) {
  if (!WEEK_CARD) return buildChainFlex(c, members);
  try {
    const partner = (await upcomingChains()).find((x) => chainDay(x) !== chainDay(c) && x.id !== c.id && x.iso >= todayIso());
    if (!partner) return buildChainFlex(c, members);
    const list = [{ ...c, iso: chainIso(c) }, partner].sort((a, b) => a.iso.localeCompare(b.iso));
    return buildWeekFlex(list, members);
  } catch (err) {
    console.error('合併名單卡失敗，改發單張', err);
    return buildChainFlex(c, members);
  }
}

// ---------- 取消報名 ----------
// 報名 key 是「LINE ID_場地」
const myEntryKeys = (c, uid) => Object.keys(c.entries || {}).filter((k) => k.startsWith(`${uid}_`));

// 取消 uid 的報名：有單次報名 → 全部取消；沒有但是會員 → 本次請假。
// onlyChainId 有值（按卡片按鈕）只處理那一場；沒有（打字）就從最近幾場找最新一筆有關的
// court 有值（名單卡上依場地分開的取消按鈕）只處理那面場
async function cancelFor(uid, onlyChainId, court) {
  const [chains, membersRaw] = await Promise.all([
    onlyChainId ? db(`chains/${onlyChainId}`).then((c) => (c && 'price' in c ? [{ id: onlyChainId, ...c }] : [])) : recentChains(RECENT_CHAINS),
    db('pkclub/members'),
  ]);
  const members = cleanMembers(membersRaw);
  for (const c of chains) {
    const keys = myEntryKeys(c, uid).filter((k) => !court || k === `${uid}_${court}`);
    const m = memberOf(uid, chainDay(c), members);
    const member = m && (!court || m.court === court) ? m : null;
    if (keys.length) {
      const removed = keys.map((k) => c.entries[k]);
      await db(`chains/${c.id}/entries`, { method: 'PATCH', body: Object.fromEntries(keys.map((k) => [k, null])) });
      const detail = removed.map((e) => `${e.court}號場 ${headsOf(e)} 人`).join('、');
      return { c, members, text: `已取消 ${c.date} ${c.title} 的報名（${detail}）` };
    }
    if (member && !c.leaves?.[member.key]) {
      await db(`chains/${c.id}/leaves/${member.key}`, { method: 'PUT', body: true });
      return { c, members, text: `已登記 ${c.date} ${c.title} 請假，${member.court}號場會員名額釋出給單次接龍` };
    }
    if (member && onlyChainId) return { c, members, text: `你 ${c.date} 已經請假了`, noChange: true };
    if (court && onlyChainId) return { c, members, text: `你沒有報名 ${c.date} ${court}號場，不需要取消 🙂`, noChange: true };
  }
  return null;
}

// 文字用 textV2 + mention，讓大家知道是誰取消的
function mentionText(uid, text) {
  return { type: 'textV2', text: `{me} ${text}`, substitution: { me: { type: 'mention', mentionee: { type: 'user', userId: uid } } } };
}

async function handleCancel(event, onlyChainId, court) {
  const uid = event.source?.userId;
  if (!uid) return;
  try {
    const result = await cancelFor(uid, onlyChainId, court);
    if (!result) {
      await reply(event.replyToken, [mentionText(uid, '你目前沒有報名最近的場次，不需要取消 🙂')]);
      return;
    }
    // 重新讀一次，名單卡顯示取消後的最新狀態（候補自動遞補）
    const fresh = result.noChange ? result.c : { id: result.c.id, ...(await db(`chains/${result.c.id}`)) };
    await reply(event.replyToken, [mentionText(uid, `${result.noChange ? '' : '✅ '}${result.text}`), await listCard(fresh, result.members)]);
  } catch (err) {
    console.error('取消報名失敗', err);
    await reply(event.replyToken, [mentionText(uid, '取消失敗，請稍後再試，或點名單卡上的「帶朋友 / 修改」進報名頁取消')]);
  }
}

// ---------- 「名單」指令：只在群組、多人聊天室回，不在一對一聊天回（名單上是報名者名字） ----------
async function handleList(event) {
  if (event.source?.type !== 'group' && event.source?.type !== 'room') return;
  try {
    const [chains, membersRaw] = await Promise.all([upcomingChains(), db('pkclub/members')]);
    if (!chains.length) {
      await reply(event.replyToken, [{ type: 'text', text: `目前還沒有開放報名的場次 🙂\n發起接龍請點：\n${LIFF_URL}` }]);
      return;
    }
    const c = chains[0];
    const fresh = { id: c.id, ...(await db(`chains/${c.id}`)) };
    await reply(event.replyToken, [await listCard(fresh, cleanMembers(membersRaw))]);
  } catch (err) {
    console.error('名單指令失敗', err);
    await reply(event.replyToken, [{ type: 'text', text: '名單讀取失敗，請稍後再試一次' }]);
  }
}

// ---------- 一鍵接龍 ----------
// 報名者的 LINE 名稱：群組／多人聊天室用成員資料 API（不用先加機器人好友），1 對 1 用個人資料 API
async function displayName(source) {
  const uid = source.userId;
  const path = source.type === 'group' ? `group/${source.groupId}/member/${uid}`
    : source.type === 'room' ? `room/${source.roomId}/member/${uid}` : `profile/${uid}`;
  try {
    const res = await fetch(`https://api.line.me/v2/bot/${path}`, { headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (res.ok) return String((await res.json()).displayName || '').slice(0, 50) || '球友';
    console.warn('取得 LINE 名稱失敗', res.status, await res.text());
  } catch (err) {
    console.warn('取得 LINE 名稱失敗', err);
  }
  return '球友';
}

// 依時段與程度找場地：輸入的程度跟場地建議程度最接近的那面（例如週日沒有 2.0 場，「2.0」就配到 2.5～2.99）
// 兩面場一樣接近（例如週五兩面都是 3.0+）時，排進還有空位的那面（都有空位或都滿就取號碼小的）
function courtByLevel(c, level, members = []) {
  const list = chainCourts(c);
  if (!list.length) return null;
  const gap = (x) => Math.abs(levelNum(x.level) - level);
  const min = Math.min(...list.map(gap));
  const tied = list.filter((x) => gap(x) === min);
  if (tied.length === 1) return tied[0];
  return tied.find((x) => courtData(c, x, members).total < COURT_SIZE) || tied[0];
}

// 寫入一筆單次報名（自己 1 人、不帶朋友），規則跟網站 index.js 的 desiredEntry 相同；ts 用伺服器時間排隊
async function joinFor(event, chainId, courtNo) {
  const uid = event.source?.userId;
  const [raw, membersRaw] = await Promise.all([db(`chains/${chainId}`), db('pkclub/members')]);
  const c = raw && 'price' in raw ? { id: chainId, ...raw } : null;
  const members = cleanMembers(membersRaw);
  const pooled = c && isPooled(c);
  if (pooled) { // 共用接龍：會員任一面都算保留；報過任一面就算已接龍；新報名放人數較少的那面
    const m = memberOf(uid, chainDay(c), members);
    if (m) courtNo = m.court;
    else {
      const mine = myEntryKeys(c, uid);
      if (mine.length) return { c, members, text: `你已經接龍 ${c.date} 了，要改人數或帶朋友請按名單卡的「帶朋友 / 修改」` };
      courtNo = lighterCourt(c, members).no;
    }
  }
  const court = c && chainCourts(c).find((x) => x.no === courtNo);
  if (!court) return { text: '找不到這個場次或場地，可能已經過期了' };
  const label = pooled ? `${c.date}（${court.level}）` : `${c.date} ${court.no}號場（${court.level}）`;
  const member = memberOf(uid, chainDay(c), members);
  if (member && member.court === court.no) {
    if (!c.leaves?.[member.key]) return { c, members, text: `你是 ${court.no}號場會員，${c.date} 已經保留名額，不用再接龍 🙂` };
    await db(`chains/${c.id}/leaves/${member.key}`, { method: 'DELETE' });
    return { c, members, text: `已取消 ${c.date} 的請假，恢復 ${court.no}號場會員名額`, changed: true };
  }
  const key = `${uid}_${court.no}`;
  if (c.entries?.[key]) return { c, members, text: `你已經接龍 ${label} 了，要改人數或帶朋友請按名單卡的「帶朋友 / 修改」` };
  const name = await displayName(event.source);
  await db(`chains/${c.id}/entries/${key}`, {
    method: 'PUT',
    body: { name, guests: 0, court: court.no, ts: { '.sv': 'timestamp' }, pay: 'cash' },
  });
  const fresh = { id: c.id, ...(await db(`chains/${c.id}`)) };
  const cd = pooled ? poolData(fresh, members) : courtData(fresh, court, members);
  const pos = cd.confirmed.findIndex((e) => e.uid === key);
  const wait = cd.waitlist.findIndex((e) => e.uid === key);
  const where = pos >= 0 ? `正取第 ${pos + 1} 位` : wait >= 0 ? `額滿，排候補第 ${wait + 1} 組，有人取消會自動遞補` : '';
  return { c: fresh, members, text: `已接龍 ${label}${where ? `，${where}` : ''}`, changed: true, fresh: true };
}

async function handleJoin(event, chainId, courtNo) {
  const uid = event.source?.userId;
  if (!uid) return;
  try {
    const r = await joinFor(event, chainId, courtNo);
    const msgs = [mentionText(uid, `${r.changed ? '✅ ' : ''}${r.text}`)];
    if (r.c) msgs.push(await listCard(r.fresh ? r.c : { id: r.c.id, ...(await db(`chains/${r.c.id}`)) }, r.members));
    await reply(event.replyToken, msgs);
  } catch (err) {
    console.error('接龍失敗', err);
    await reply(event.replyToken, [mentionText(uid, '接龍失敗，請稍後再試，或點名單卡上的「帶朋友 / 修改」進報名頁')]);
  }
}

// 打字接龍：「3.0」「2.0」「3.0 日」「五 2.0」，前面也可以加「報名」「+1」「接龍」；沒寫時段就找最近一場
// 沒加前綴時數字一定要有小數點（3.0），避免聊天打到單一數字就被當成報名
const JOIN_PREFIX = /^(?:\+1|報名|接龍)\s*/;
const JOIN_BODY = /^(?:(?:週|星期|禮拜)?([五日天])\s*)?(\d(?:\.\d+)?)\+?\s*(?:(?:週|星期|禮拜)?([五日天]))?$/;
// 依場地號碼接龍：「5號」「6號場」「五 5號」（一定要有「號」，避免聊天打數字被當成報名）
const JOIN_COURT = /^(?:(?:週|星期|禮拜)?([五日天])\s*)?(\d{1,2})\s*號場?\s*(?:(?:週|星期|禮拜)?([五日天]))?$/;
const dayOfChar = (ch) => (ch ? (ch === '五' ? 'fri' : 'sun') : null);

function parseJoinText(text) {
  const t = String(text || '').trim();
  const mc = t.replace(JOIN_PREFIX, '').match(JOIN_COURT);
  if (mc && COURT_NOS.includes(mc[2])) return { court: mc[2], day: dayOfChar(mc[1] || mc[3]) };
  const prefixed = JOIN_PREFIX.test(t);
  const m = t.replace(JOIN_PREFIX, '').match(JOIN_BODY);
  if (!m || (!prefixed && !m[2].includes('.'))) return null;
  const level = Number(m[2]);
  if (level < 1 || level > 8) return null;
  return { level, day: dayOfChar(m[1] || m[3]) };
}

async function handleJoinText(event, { level, court: courtNo, day }) {
  const uid = event.source?.userId;
  if (!uid) return;
  const chains = (await upcomingChains()).filter((c) => !day || chainDay(c) === day);
  const c = chains[0];
  let court = null;
  if (c && isPooled(c)) court = chainCourts(c)[0]; // 共用接龍：joinFor 會自己挑場
  else if (c && courtNo) court = chainCourts(c).find((x) => x.no === courtNo) || null;
  else if (c) court = courtByLevel(c, level, cleanMembers(await db('pkclub/members').catch(() => null)));
  if (!court) {
    await reply(event.replyToken, [mentionText(uid, `目前沒有${day ? DAY_LABEL[day] : ''}可以接龍的場次`)]);
    return;
  }
  await handleJoin(event, c.id, court.no);
}

// ---------- LINE ----------
// 驗證請求真的來自 LINE（用 Channel secret 對原始內容做 HMAC-SHA256）
function isValidSignature(rawBody, signature) {
  if (!signature) return false;
  const expected = crypto
    .createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(rawBody)
    .digest();
  const given = Buffer.from(signature, 'base64');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

async function reply(replyToken, messages) {
  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ replyToken, messages }),
  });
  if (!res.ok) console.error('reply failed', res.status, await res.text());
}

// ---------- 歡迎卡片 ----------
// 橫幅圖放在報名網站（GitHub Pages）：新 logo + 背景的鹿，20:13
const WELCOME_HERO = 'https://charliersa.github.io/pickleball-attack/assets/welcome-hero.jpg';
const W = { bg: '#0b1a3a', panel: '#13254d', gold: '#FFC83D', orange: '#FF9A1F', text: '#EEF2FF', muted: '#AAB6D3' };

const featureRow = (icon, text) => ({
  type: 'box', layout: 'baseline', spacing: 'md',
  contents: [
    { type: 'text', text: icon, size: 'sm', flex: 0 },
    { type: 'text', text, size: 'sm', color: W.text, wrap: true, flex: 1 },
  ],
});

// Google 日曆「新增活動」連結：時間欄像「19:00 - 21:00」；只有開始時間就算 2 小時，沒有時間就當整天
function calendarUrl(c) {
  const iso = c.iso || chainIso(c);
  if (!iso) return null;
  const d = iso.replace(/-/g, '');
  const t = String(c.time || '').match(/(\d{1,2}):(\d{2})(?:\D+(\d{1,2}):(\d{2}))?/);
  let dates;
  if (t) {
    const startMin = Number(t[1]) * 60 + Number(t[2]);
    const endMin = t[3] ? Number(t[3]) * 60 + Number(t[4]) : startMin + 120;
    const hm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}${String(m % 60).padStart(2, '0')}00`;
    dates = `${d}T${hm(startMin)}/${d}T${hm(Math.max(endMin, startMin + 30))}`;
  } else {
    const next = new Date(`${iso}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    dates = `${d}/${next.toISOString().slice(0, 10).replace(/-/g, '')}`;
  }
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: `🏓 進擊的匹克團｜${c.title}`,
    dates,
    ctz: 'Asia/Taipei',
    location: `鹿角匹克球場 ${String(c.place || '').replace('鹿角', '').trim()}`.trim(),
    details: `報名／修改：${chainUrl(c.id)}\n要取消報名，在群組輸入「取消報名」`,
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}

const levelNum = (lv) => Number(String(lv || '').match(/\d+(\.\d+)?/)?.[0] || 0);

// 一個場次的區塊：日期標題 → 依程度分開的報名按鈕（高程度在左）→ 加入行事曆／取消報名
// 歡迎卡片裡每一場的報名名單（排法跟名單卡一樣：每面場標題、會員、一行一位、候補；配色用歡迎卡的深色底）
function welcomeListRows(c, members) {
  const rows = [];
  const cds = isPooled(c) ? [poolData(c, members)]
    : chainCourts(c).sort((a, b) => levelNum(b.level) - levelNum(a.level)).map((court) => courtData(c, court, members));
  for (const cd of cds) {
    rows.push({ type: 'separator', margin: 'md', color: '#2a3d6b' });
    rows.push({ type: 'text', text: `${cd.no}號場｜${cd.name}（${cd.level}）　${cd.total}/${sizeOf(cd)}`, size: 'sm', color: W.gold, weight: 'bold', wrap: true, margin: 'md' });
    if (cd.members.length) rows.push({ type: 'text', text: memberLine(cd), size: 'xs', color: W.muted, wrap: true });
    if (!cd.confirmed.length) rows.push({ type: 'text', text: '（還沒有人報名）', size: 'xs', color: W.muted });
    cd.confirmed.slice(0, 16).forEach((e, i) => rows.push({ type: 'text', text: `${i + 1}. ${personLabel(e)}`, size: 'sm', color: W.text, wrap: true }));
    if (cd.confirmed.length > 16) rows.push({ type: 'text', text: `…還有 ${cd.confirmed.length - 16} 位`, size: 'xs', color: W.muted });
    if (cd.waitlist.length) rows.push({ type: 'text', text: `候補 ${cd.waitlist.length} 組：${cd.waitlist.slice(0, 10).map(personLabel).join('、')}`, size: 'xs', color: W.orange, wrap: true });
  }
  return rows;
}

function sessionBlock(c, members) {
  const pooled = isPooled(c);
  const courts = chainCourts(c).sort((a, b) => levelNum(b.level) - levelNum(a.level));
  const courtButtons = pooled ? [{
    type: 'button', style: 'primary', height: 'sm', color: '#1DB446', flex: 1, adjustMode: 'shrink-to-fit',
    action: { type: 'postback', label: `🏓 ${courts[0].level} 報名`.slice(0, 40), data: `a=join&e=${c.id}`, displayText: `+1 ${c.date} ${courts[0].level}`.slice(0, 300) },
  }] : courts.map((court) => {
    const st = KIND_STYLE[court.kind] || { icon: '🏓', color: W.orange };
    return {
      type: 'button', style: 'primary', height: 'sm', color: st.color, flex: 1, adjustMode: 'shrink-to-fit',
      action: {
        type: 'postback',
        label: `${st.icon} ${courtTag(court, courts)}${court.level || court.name} 報名`.slice(0, 40),
        data: `a=join&e=${c.id}&c=${court.no}`,
        displayText: `+1 ${c.date} ${courtTag(court, courts)}${court.level || court.name}`.slice(0, 300),
      },
    };
  });
  const cal = calendarUrl(c);
  const smallBtn = (action) => ({ type: 'button', style: 'primary', height: 'sm', color: '#24396b', flex: 1, adjustMode: 'shrink-to-fit', action });
  const courtNames = pooled ? `${courts.map((x) => x.no).join('、')}號場共用接龍` : courts.map((x) => `${x.no}號 ${x.name}`).join('｜');
  return {
    type: 'box', layout: 'vertical', spacing: 'sm', margin: 'lg', paddingAll: '12px',
    backgroundColor: W.panel, cornerRadius: '10px',
    contents: [
      {
        type: 'box', layout: 'baseline', spacing: 'sm',
        contents: [
          { type: 'text', text: '📅', size: 'sm', flex: 0 },
          { type: 'text', text: `${c.date} ${c.time || ''}`.trim(), size: 'sm', color: W.gold, weight: 'bold', wrap: true, flex: 1 },
        ],
      },
      { type: 'text', text: c.title, size: 'sm', color: W.text, weight: 'bold', wrap: true },
      // 有會員資料就列名單（名單裡已有場名），讀不到名單才只列場名
      ...(members ? welcomeListRows(c, members) : courtNames ? [{ type: 'text', text: courtNames, size: 'xxs', color: W.muted, wrap: true }] : []),
      {
        type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'md',
        contents: courtButtons.length ? courtButtons
          : [{ type: 'button', style: 'primary', height: 'sm', color: W.orange, action: { type: 'uri', label: '立即報名', uri: chainUrl(c.id) } }],
      },
      {
        type: 'box', layout: 'horizontal', spacing: 'sm',
        contents: [
          ...(cal ? [smallBtn({ type: 'uri', label: '📆 加入行事曆', uri: cal })] : []),
          smallBtn({ type: 'postback', label: '取消報名', data: `a=cancel&e=${c.id}`, displayText: '取消報名' }),
        ],
      },
    ],
  };
}

function welcomeFlex(chains, { altText = '👋 歡迎加入進擊的匹克團！點卡片按鈕直接報名', roster = null } = {}) {
  return {
    type: 'flex',
    altText,
    contents: {
      type: 'bubble',
      hero: {
        type: 'image', url: WELCOME_HERO, size: 'full', aspectRatio: '20:13', aspectMode: 'cover',
        action: { type: 'uri', uri: chains[0] ? chainUrl(chains[0].id) : LIFF_URL },
      },
      body: {
        type: 'box', layout: 'vertical', spacing: 'md', backgroundColor: W.bg, paddingAll: '18px',
        contents: [
          { type: 'text', text: 'WELCOME', size: 'xs', color: W.orange, weight: 'bold' },
          { type: 'text', text: '歡迎加入進擊的匹克團！', size: 'lg', color: W.gold, weight: 'bold', wrap: true },
          { type: 'text', text: '週五・週日雙時段｜鹿角 5、6 號場分級包場', size: 'xs', color: W.muted, wrap: true },
          { type: 'separator', color: '#2a3d6b', margin: 'md' },
          {
            type: 'box', layout: 'vertical', spacing: 'sm', margin: 'md',
            contents: [
              featureRow('🌱', '歡樂友善、同級交流、跨級挑戰，依程度分場'),
              featureRow('💰', '1～2 月體驗期單次 160 元／人，3 月起推出會員方案'),
              featureRow('⏳', '額滿自動排候補，有人取消就遞補'),
            ],
          },
          ...chains.map((c) => sessionBlock(c, roster)),
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', spacing: 'sm', backgroundColor: W.bg, paddingAll: '14px', paddingTop: '0px',
        contents: [
          ...(chains.length ? [] : [{ type: 'button', style: 'primary', height: 'sm', color: W.orange, action: { type: 'uri', label: '打開報名網站', uri: LIFF_URL } }]),
          {
            type: 'text', size: 'xxs', color: W.muted, align: 'center', margin: 'md', wrap: true,
            text: '💬 也可以在群組輸入程度（例如「3.0」）或場地（「5號」「6號」）直接接龍，輸入「名單」看最新名單，輸入「取消報名」或「請假」取消',
          },
        ],
      },
    },
  };
}

// 歡迎訊息：先一則 textV2 用 {m0}、{m1}… @ 每位新成員（Flex 卡片不能 @ 人），再接歡迎卡片
async function welcomeMessages(members) {
  const users = members.filter((m) => m.type === 'user').slice(0, 20);
  if (!users.length) return null;
  const substitution = {};
  users.forEach((m, i) => {
    substitution[`m${i}`] = { type: 'mention', mentionee: { type: 'user', userId: m.userId } };
  });
  const names = users.map((_, i) => `{m${i}}`).join(' ');
  const [chains, roster] = await Promise.all([upcomingChains(), db('pkclub/members').then(cleanMembers).catch(() => null)]);
  return [
    { type: 'textV2', text: `👋 歡迎 ${names} 加入！報名請點下面卡片的按鈕 👇`, substitution },
    welcomeFlex(chains, { roster }),
  ];
}

async function handleEvent(event) {
  if (event.type === 'memberJoined') {
    const msgs = await welcomeMessages(event.joined?.members || []);
    if (msgs) await reply(event.replyToken, msgs);
  } else if (event.type === 'join') {
    await reply(event.replyToken, [{
      type: 'text',
      text: `大家好，我是匹克球小幫手 🏓\n有新朋友加入時我會打招呼；輸入「3.0」「2.0」可以直接接龍最近一場，輸入「名單」可以看最新名單，輸入「取消報名」可以直接取消最新一場的報名。\n\n發起接龍請點：\n${LIFF_URL}`,
    }]);
  } else if (event.type === 'message' && event.message?.type === 'text' && LIST_WORDS.includes(event.message.text.trim())) {
    await handleList(event);
  } else if (event.type === 'message' && event.message?.type === 'text' && CANCEL_WORDS.includes(event.message.text.trim())) {
    await handleCancel(event);
  } else if (event.type === 'message' && event.message?.type === 'text' && parseJoinText(event.message.text)) {
    await handleJoinText(event, parseJoinText(event.message.text));
  } else if (event.type === 'postback') {
    const p = new URLSearchParams(event.postback?.data || '');
    if (p.get('a') === 'cancel' && p.get('e')) await handleCancel(event, p.get('e'), p.get('c') || undefined);
    else if (p.get('a') === 'join' && p.get('e')) await handleJoin(event, p.get('e'), p.get('c') || '');
  }
}

export async function POST(request) {
  const rawBody = await request.text();
  if (!isValidSignature(rawBody, request.headers.get('x-line-signature'))) {
    return new Response('invalid signature', { status: 401 });
  }
  const { events = [] } = JSON.parse(rawBody);
  // LINE 後台按「Verify」時 events 是空陣列，直接回 200 即可
  await Promise.all(events.map((e) => handleEvent(e).catch((err) => console.error(err))));
  return new Response('ok');
}

export function GET() {
  return new Response('pickleball line bot is running');
}
