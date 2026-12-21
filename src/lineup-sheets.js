const sheetsModule = require('./sheets');
const config = require('../config/config');

// 分頁名稱，沿用既有格式：12/23城戰名單
function lineupSheetTitle(date) {
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${mm}/${dd}城戰名單`;
}

function formatSheetDate(date) {
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}/${mm}/${dd}`;
}

/**
 * 依範本分頁複製出各城戰日的組隊分頁，並把 AA22 的城戰日期改成當天。
 * 範本的組隊、請假名單公式、條件格式都會一起帶過去；同名分頁已存在就跳過。
 * @param {Date[]} dates
 * @returns {{ created: string[], skipped: string[] }}
 */
async function createLineupSheets(dates) {
    const { lineupSheetId, lineupTemplateSheet } = config.google;
    if (!lineupSheetId) {
        throw new Error('未設定 LINEUP_SHEET_ID');
    }

    const sheets = await sheetsModule.initialize();
    const meta = await sheets.spreadsheets.get({
        spreadsheetId: lineupSheetId,
        fields: 'sheets.properties(sheetId,title,index)',
    });
    const all = meta.data.sheets.map(s => s.properties);
    const template = all.find(p => p.title === lineupTemplateSheet);
    if (!template) {
        throw new Error(`找不到範本分頁「${lineupTemplateSheet}」`);
    }
    const existing = new Set(all.map(p => p.title));

    const created = [];
    const skipped = [];

    // 由晚到早插在最前面，最後分頁順序會是日期由早到晚
    for (const date of [...dates].sort((a, b) => b - a)) {
        const title = lineupSheetTitle(date);
        if (existing.has(title)) {
            skipped.push(title);
            continue;
        }
        await sheets.spreadsheets.batchUpdate({
            spreadsheetId: lineupSheetId,
            requestBody: {
                requests: [{
                    duplicateSheet: {
                        sourceSheetId: template.sheetId,
                        insertSheetIndex: 0,
                        newSheetName: title,
                    },
                }],
            },
        });
        await sheets.spreadsheets.values.update({
            spreadsheetId: lineupSheetId,
            range: `'${title}'!AA22`,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [[formatSheetDate(date)]] },
        });
        created.unshift(title);
    }

    console.log(`[組隊表] 新增: ${created.join(', ') || '無'}；已存在略過: ${skipped.join(', ') || '無'}`);
    return { created, skipped };
}

/**
 * 取得各城戰日組隊表分頁的網址（直接開到該分頁）。分頁不存在的日期不會出現在結果裡。
 * @param {Date[]} dates
 * @returns {Map<string, string>} 分頁名稱 → 網址
 */
async function getLineupSheetUrls(dates) {
    const { lineupSheetId } = config.google;
    const urls = new Map();
    if (!lineupSheetId) return urls;
    const sheets = await sheetsModule.initialize();
    const meta = await sheets.spreadsheets.get({
        spreadsheetId: lineupSheetId,
        fields: 'sheets.properties(sheetId,title)',
    });
    const byTitle = new Map(meta.data.sheets.map(s => [s.properties.title, s.properties.sheetId]));
    for (const date of dates) {
        const title = lineupSheetTitle(date);
        if (byTitle.has(title)) {
            urls.set(title, `https://docs.google.com/spreadsheets/d/${lineupSheetId}/edit#gid=${byTitle.get(title)}`);
        }
    }
    return urls;
}

// ---- DC 請假按鈕 → 請假登記 ----

const LEAVE_SHEET = '請假登記';
const DC_LEAVE_NOTE = 'DC 請假按鈕';
const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];

// 從請假帖標題（例：12/23(三)GVG請假）推出城戰日期；年份取離現在最近的那一年
// 標題前面加「【測試】」的測試帖也認得，方便搭配測試用的組隊表
function dateFromThreadTitle(title, now = new Date()) {
    const m = /^(?:【測試】)?(\d{1,2})\/(\d{1,2})\(.\)GVG請假$/.exec(title);
    if (!m) return null;
    const candidates = [-1, 0, 1].map(dy => new Date(now.getFullYear() + dy, Number(m[1]) - 1, Number(m[2])));
    return candidates.reduce((a, b) => (Math.abs(b - now) < Math.abs(a - now) ? b : a));
}

// 跟請假表單的格式一致：2026/12/23 (三)
function leaveSessionText(date) {
    return `${formatSheetDate(date)} (${WEEKDAY_NAMES[date.getDay()]})`;
}

function stripGuildPrefix(name) {
    return name.replace(/^(凌雲閣?|朱諾)\s*-\s*/, '').trim();
}

// DC 顯示名稱 → 名冊遊戲 ID：先比 DC暱稱 欄，再比 ID／別名；都對不到就用去掉前綴的暱稱
async function resolveGameId(displayName) {
    const sheets = await sheetsModule.initialize();
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: config.google.lineupSheetId,
        range: `'${config.google.lineupRosterSheet}'!A2:Z`,
    });
    const rows = res.data.values || [];
    const header = (await sheets.spreadsheets.values.get({
        spreadsheetId: config.google.lineupSheetId,
        range: `'${config.google.lineupRosterSheet}'!1:1`,
    })).data.values?.[0] || [];
    const dcCol = header.indexOf('DC暱稱');
    const aliasCols = header
        .map((h, i) => (/^別名/.test(h) ? i : -1))
        .filter(i => i >= 0);

    if (dcCol >= 0) {
        const hit = rows.find(r => (r[dcCol] || '').trim() === displayName.trim());
        if (hit) return { id: hit[0], matched: true };
    }
    const stripped = stripGuildPrefix(displayName);
    const hit = rows.find(r => r[0] === stripped || aliasCols.some(i => (r[i] || '').trim() === stripped));
    if (hit) return { id: hit[0], matched: true };
    return { id: stripped, matched: false };
}

function nowStamp() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 找出這個人、這一場由 DC 按鈕寫入的列（1-based 列號）
async function findDcLeaveRows(gameId, session) {
    const sheets = await sheetsModule.initialize();
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: config.google.lineupSheetId,
        range: `'${LEAVE_SHEET}'!A:E`,
    });
    const rows = res.data.values || [];
    const hits = [];
    rows.forEach((r, i) => {
        if (i === 0) return;
        if ((r[1] || '').trim() === gameId && (r[2] || '').trim() === session && (r[4] || '') === DC_LEAVE_NOTE) {
            hits.push(i + 1);
        }
    });
    return hits;
}

/**
 * 在請假登記新增一筆 DC 請假（同一人同一場已有就不重複寫）。
 * @returns {{ id: string, matched: boolean }}
 */
async function addDcLeave(displayName, date) {
    const sheets = await sheetsModule.initialize();
    const { id, matched } = await resolveGameId(displayName);
    const session = leaveSessionText(date);
    if ((await findDcLeaveRows(id, session)).length === 0) {
        await sheets.spreadsheets.values.append({
            spreadsheetId: config.google.lineupSheetId,
            range: `'${LEAVE_SHEET}'!A:E`,
            valueInputOption: 'RAW',
            insertDataOption: 'INSERT_ROWS',
            requestBody: { values: [[nowStamp(), id, session, '', DC_LEAVE_NOTE]] },
        });
    }
    return { id, matched };
}

/** 刪掉這個人這一場由 DC 按鈕寫入的請假（表單填的不動）。 */
async function removeDcLeave(displayName, date) {
    const sheets = await sheetsModule.initialize();
    const { id } = await resolveGameId(displayName);
    const rows = await findDcLeaveRows(id, leaveSessionText(date));
    if (rows.length === 0) return 0;

    const meta = await sheets.spreadsheets.get({
        spreadsheetId: config.google.lineupSheetId,
        fields: 'sheets.properties(sheetId,title)',
    });
    const sheetId = meta.data.sheets.find(s => s.properties.title === LEAVE_SHEET).properties.sheetId;
    // 由下往上刪，列號才不會跑掉
    const requests = rows.sort((a, b) => b - a).map(row => ({
        deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row } },
    }));
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: config.google.lineupSheetId, requestBody: { requests } });
    return rows.length;
}

// ---- DC 晚到按鈕 → 組隊表備註 ----

const LATE_TOKEN = '晚到';
const NOTE_SEPARATOR = '、';
// 組隊表各隊 ID 欄（C/H/M/R/W），備註在 ID 右邊第二欄
const TEAM_ID_COLUMNS = ['C', 'H', 'M', 'R', 'W'];
const LINEUP_FIRST_ROW = 4;
const LINEUP_LAST_ROW = 17;

// 請假帖對應的組隊表分頁；測試帖（【測試】開頭）對應【測試】分頁
function lineupTitleForThread(threadName, date) {
    return (threadName.startsWith('【測試】') ? '【測試】' : '') + lineupSheetTitle(date);
}

function colOffset(col, n) {
    return String.fromCharCode(col.charCodeAt(0) + n);
}

function withLate(note) {
    const parts = note.split(NOTE_SEPARATOR).map(p => p.trim()).filter(Boolean);
    return parts.includes(LATE_TOKEN) ? note : [...parts, LATE_TOKEN].join(NOTE_SEPARATOR);
}

function withoutLate(note) {
    return note.split(NOTE_SEPARATOR).map(p => p.trim()).filter(p => p && p !== LATE_TOKEN).join(NOTE_SEPARATOR);
}

/**
 * 在組隊表上把這個人的備註加上／拿掉「晚到」。人可能排在多個位置（雙開），每個位置都改。
 * @returns {{ id: string, matched: boolean, cells: number }} cells = 改到幾格；0 代表他不在組隊表上
 */
async function setLateNote(displayName, sheetTitle, on) {
    const sheets = await sheetsModule.initialize();
    const { id, matched } = await resolveGameId(displayName);
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: config.google.lineupSheetId,
        range: `'${sheetTitle}'!A${LINEUP_FIRST_ROW}:Y${LINEUP_LAST_ROW}`,
    });
    const rows = res.data.values || [];
    const data = [];
    rows.forEach((row, i) => {
        for (const idCol of TEAM_ID_COLUMNS) {
            const idIdx = idCol.charCodeAt(0) - 65;
            if ((row[idIdx] || '').trim() !== id) continue;
            const note = row[idIdx + 2] || '';
            const next = on ? withLate(note) : withoutLate(note);
            if (next !== note) {
                data.push({ range: `'${sheetTitle}'!${colOffset(idCol, 2)}${LINEUP_FIRST_ROW + i}`, values: [[next]] });
            }
        }
    });
    if (data.length) {
        await sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: config.google.lineupSheetId,
            requestBody: { valueInputOption: 'RAW', data },
        });
    }
    return { id, matched, cells: data.length };
}

module.exports = {
    lineupSheetTitle,
    lineupTitleForThread,
    createLineupSheets,
    getLineupSheetUrls,
    dateFromThreadTitle,
    addDcLeave,
    removeDcLeave,
    setLateNote,
};
