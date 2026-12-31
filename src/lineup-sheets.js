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

// 複製分頁不會帶過「編輯時顯示警告」的設定，要另外補上；失敗不影響組隊表本身
async function copyWarnings(protections, sheetId, title) {
    const requests = protections.filter(p => p.warningOnly && p.range).map(p => ({
        addProtectedRange: {
            protectedRange: {
                range: { ...p.range, sheetId },
                description: p.description,
                warningOnly: true,
            },
        },
    }));
    if (requests.length === 0) return;
    try {
        const sheets = await sheetsModule.initialize();
        await sheets.spreadsheets.batchUpdate({
            spreadsheetId: config.google.lineupSheetId,
            requestBody: { requests },
        });
    } catch (error) {
        console.error(`[組隊表] ${title} 編輯警告設定失敗:`, error.message);
    }
}

// 新版面的城戰日期填在 I36（H36 有標籤），AA22 是引用它的公式；舊版面直接填 AA22
const DATE_LABEL = '填城戰日期';

async function findDateCell(title) {
    const sheets = await sheetsModule.initialize();
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: config.google.lineupSheetId,
        range: `'${title}'!H36`,
    });
    return (res.data.values?.[0]?.[0] || '').trim() === DATE_LABEL ? 'I36' : 'AA22';
}

/**
 * 依範本分頁複製出各城戰日的組隊分頁，並填上當天的城戰日期。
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
        fields: 'sheets(properties(sheetId,title,index),protectedRanges)',
    });
    const all = meta.data.sheets.map(s => s.properties);
    const template = all.find(p => p.title === lineupTemplateSheet);
    if (!template) {
        throw new Error(`找不到範本分頁「${lineupTemplateSheet}」`);
    }
    const templateProtections = meta.data.sheets
        .find(s => s.properties.sheetId === template.sheetId).protectedRanges || [];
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
        const res = await sheets.spreadsheets.batchUpdate({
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
            range: `'${title}'!${await findDateCell(title)}`,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [[formatSheetDate(date)]] },
        });
        await copyWarnings(templateProtections, res.data.replies[0].duplicateSheet.properties.sheetId, title);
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

// 讀名冊一次，供多筆名稱比對共用
async function loadRoster() {
    const sheets = await sheetsModule.initialize();
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: config.google.lineupSheetId,
        range: `'${config.google.lineupRosterSheet}'!A1:Z`,
    });
    const [header = [], ...rows] = res.data.values || [];
    return {
        rows,
        dcCol: header.indexOf('DC暱稱'),
        aliasCols: header.map((h, i) => (/^別名/.test(h) ? i : -1)).filter(i => i >= 0),
    };
}

// DC 顯示名稱 → 名冊遊戲 ID：先比 DC暱稱 欄，再比 ID／別名；都對不到就用去掉前綴的暱稱
function matchRoster({ rows, dcCol, aliasCols }, displayName) {
    if (dcCol >= 0) {
        const hit = rows.find(r => (r[dcCol] || '').trim() === displayName.trim());
        if (hit) return { id: hit[0], matched: true };
    }
    const stripped = stripGuildPrefix(displayName);
    const hit = rows.find(r => r[0] === stripped || aliasCols.some(i => (r[i] || '').trim() === stripped));
    if (hit) return { id: hit[0], matched: true };
    return { id: stripped, matched: false };
}

// 同一個 DC 暱稱可能有多隻角色（名冊多列），回傳這個人的所有遊戲 ID
function idsOfPerson({ rows, dcCol }, id) {
    if (dcCol < 0) return [id];
    const dcNames = new Set(rows.filter(r => r[0] === id).map(r => (r[dcCol] || '').trim()).filter(Boolean));
    return [id, ...rows.filter(r => r[0] && dcNames.has((r[dcCol] || '').trim())).map(r => r[0])];
}

async function resolveGameId(displayName) {
    return matchRoster(await loadRoster(), displayName);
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

// ---- DC 請假 → 清空組隊表上的位置，取消時放回 ----

// 讀組隊區；分頁不存在時回傳 null。render 用 'FORMULA' 可看出哪些格是公式
async function readLineupGrid(sheetTitle, render = 'FORMATTED_VALUE') {
    const sheets = await sheetsModule.initialize();
    const meta = await sheets.spreadsheets.get({
        spreadsheetId: config.google.lineupSheetId,
        fields: 'sheets.properties.title',
    });
    if (!meta.data.sheets.some(s => s.properties.title === sheetTitle)) return null;
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: config.google.lineupSheetId,
        range: `'${sheetTitle}'!A${LINEUP_FIRST_ROW}:Y${LINEUP_LAST_ROW}`,
        valueRenderOption: render,
    });
    return res.data.values || [];
}

// 職業欄平常是公式（依名冊勾選自動帶出），幹部也可以直接選別的職業蓋掉
function isFormula(value) {
    return String(value ?? '').startsWith('=');
}

// 這個人佔的每一格（雙開會有多格），含 ID、職業、備註
function findSlots(grid, id) {
    const slots = [];
    grid.forEach((row, i) => {
        for (const col of TEAM_ID_COLUMNS) {
            const idx = col.charCodeAt(0) - 65;
            if (String(row[idx] ?? '').trim() !== id) continue;
            slots.push({
                col,
                row: LINEUP_FIRST_ROW + i,
                values: [String(row[idx]), isFormula(row[idx + 1]) ? null : row[idx + 1] || '', row[idx + 2] || ''],
            });
        }
    });
    return slots;
}

// 一個位置要寫入／清除的格子：ID、職業、備註。職業是公式時（values[1] 為 null）不碰，留著給下一個人用
function slotCells(sheetTitle, { col, row, values }) {
    return values
        .map((value, i) => ({ range: `'${sheetTitle}'!${colOffset(col, i)}${row}`, values: [[value]] }))
        .filter((_, i) => values[i] !== null);
}

/**
 * 把這個人從組隊表上清掉（ID、手選的職業、備註）。
 * @returns {Array<{ col: string, row: number, values: Array<string|null> }>} 清掉的位置，取消請假時用來放回
 */
async function clearLeaveSlots(id, sheetTitle) {
    const grid = await readLineupGrid(sheetTitle, 'FORMULA');
    const slots = grid ? findSlots(grid, id) : [];
    if (slots.length) {
        const sheets = await sheetsModule.initialize();
        await sheets.spreadsheets.values.batchClear({
            spreadsheetId: config.google.lineupSheetId,
            requestBody: { ranges: slots.flatMap(slot => slotCells(sheetTitle, slot).map(c => c.range)) },
        });
    }
    return slots;
}

/**
 * 取消請假時放回原本的位置。位置已經排了別人就不動；幹部已另外排他也不動。
 * @returns {{ restored: number, taken: number }}
 */
async function restoreLeaveSlots(sheetTitle, slots) {
    if (!slots?.length) return { restored: 0, taken: 0 };
    const grid = await readLineupGrid(sheetTitle);
    if (!grid || findSlots(grid, slots[0].values[0].trim()).length) return { restored: 0, taken: 0 };

    const free = slots.filter(({ col, row }) =>
        !(grid[row - LINEUP_FIRST_ROW]?.[col.charCodeAt(0) - 65] || '').trim());
    if (free.length) {
        const sheets = await sheetsModule.initialize();
        await sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: config.google.lineupSheetId,
            requestBody: {
                valueInputOption: 'RAW',
                data: free.flatMap(slot => slotCells(sheetTitle, slot)),
            },
        });
    }
    return { restored: free.length, taken: slots.length - free.length };
}

// ---- 出席記錄 → 組隊表編號底色 ----

const WHITE = { red: 1, green: 1, blue: 1 };
const ATTENDANCE_COLORS = {
    onTime: { red: 0.42, green: 0.78, blue: 0.42 }, // 綠：準時
    late: { red: 1, green: 0.85, blue: 0.2 },       // 黃：遲到
    absent: { red: 0.92, green: 0.35, blue: 0.35 }, // 紅：未到
};

/**
 * 依當天出席統計，把組隊表上每個人前面的編號塗色。
 * 每次都重算整張表，所以中途換人、補到場都會更新。
 * 同一個 DC 暱稱的多隻角色視為同一人，出席與請假都一起算。
 * 未到只在 final（活動結束）時才塗；請假的人不算未到；
 * 名冊沒填 DC 暱稱、出席裡也沒看到的人無從判斷，保持白底並回報在 unknown。
 * @param {Date} date
 * @param {{ onTime: string[], late: string[] }} stats DC 顯示名稱
 * @param {{ final?: boolean, title?: string }} options
 * @returns {null | { onTime: string[], late: string[], absent: string[], unknown: string[] }} null = 沒有當天的組隊表或還沒有出席資料
 */
async function paintAttendance(date, stats, { final = false, title = lineupSheetTitle(date) } = {}) {
    const { lineupSheetId } = config.google;
    // 完全沒有出席資料時不動，避免抓取失敗卻把所有人標成未到
    if (!lineupSheetId || !stats || stats.onTime.length + stats.late.length === 0) return null;

    const sheets = await sheetsModule.initialize();
    const meta = await sheets.spreadsheets.get({
        spreadsheetId: lineupSheetId,
        fields: 'sheets.properties(sheetId,title)',
    });
    const sheet = meta.data.sheets.find(s => s.properties.title === title);
    if (!sheet) return null;
    const { sheetId } = sheet.properties;

    const roster = await loadRoster();
    const idsOf = names => new Set(names.flatMap(n => idsOfPerson(roster, matchRoster(roster, n).id)));
    const onTime = idsOf(stats.onTime);
    const late = idsOf(stats.late);
    const hasDc = new Set(roster.rows.filter(r => (r[roster.dcCol] || '').trim()).map(r => r[0]));

    const res = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: lineupSheetId,
        ranges: [`'${title}'!A${LINEUP_FIRST_ROW}:Y${LINEUP_LAST_ROW}`, `'${title}'!AA24:AA`],
    });
    const [grid, leaveRange] = res.data.valueRanges.map(v => v.values || []);
    const onLeave = new Set(leaveRange.map(r => (r[0] || '').trim()).filter(Boolean).flatMap(id => idsOfPerson(roster, id)));

    const result = { onTime: [], late: [], absent: [], unknown: [] };
    const requests = TEAM_ID_COLUMNS.map(idCol => {
        const idIdx = idCol.charCodeAt(0) - 65;
        const rows = [];
        for (let i = 0; i <= LINEUP_LAST_ROW - LINEUP_FIRST_ROW; i++) {
            const id = (grid[i]?.[idIdx] || '').trim();
            let status = null;
            if (id) {
                // 同一人有多個 DC 帳號時，以較好的狀態為準
                if (onTime.has(id)) status = 'onTime';
                else if (late.has(id)) status = 'late';
                else if (onLeave.has(id)) status = null;
                else if (!hasDc.has(id)) result.unknown.push(id);
                else if (final) status = 'absent';
            }
            if (status) result[status].push(id);
            rows.push({ values: [{ userEnteredFormat: { backgroundColor: ATTENDANCE_COLORS[status] || WHITE } }] });
        }
        return {
            updateCells: {
                // 編號在 ID 左邊一欄
                start: { sheetId, rowIndex: LINEUP_FIRST_ROW - 1, columnIndex: idIdx - 1 },
                rows,
                fields: 'userEnteredFormat.backgroundColor',
            },
        };
    });
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: lineupSheetId, requestBody: { requests } });
    return result;
}

/**
 * 城戰結束後把職業公式換成當下的值，之後名冊改勾別的職業，過去的名單才不會跟著變。
 * @returns {Promise<number>} 定格了幾格
 */
async function freezeClasses(sheetTitle) {
    const formulas = await readLineupGrid(sheetTitle, 'FORMULA');
    if (!formulas) return 0;
    const shown = await readLineupGrid(sheetTitle);
    const data = [];
    formulas.forEach((row, i) => {
        for (const col of TEAM_ID_COLUMNS) {
            const idx = col.charCodeAt(0) - 65;
            const value = shown[i]?.[idx + 1];
            // 沒排人或公式出錯的格子保留公式
            if (!row[idx] || !isFormula(row[idx + 1]) || !value || value.startsWith('#')) continue;
            data.push({ range: `'${sheetTitle}'!${colOffset(col, 1)}${LINEUP_FIRST_ROW + i}`, values: [[value]] });
        }
    });
    if (data.length) {
        const sheets = await sheetsModule.initialize();
        await sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: config.google.lineupSheetId,
            requestBody: { valueInputOption: 'RAW', data },
        });
    }
    return data.length;
}

/** 讀今天的出席統計並塗色；失敗只記 log，不影響出席記錄本身。 */
async function syncTodayAttendance({ final = false } = {}) {
    try {
        const now = new Date();
        // /test 也會觸發結算，城戰還沒結束時不定格
        if (final && now.getHours() >= config.schedule.endHour) {
            const frozen = await freezeClasses(lineupSheetTitle(now));
            console.log(`[組隊表] 職業已定格 ${frozen} 格`);
        }
        const result = await paintAttendance(now, await sheetsModule.getTodayStats(), { final });
        if (!result) {
            console.log('[組隊表] 沒有今天的組隊表或出席資料，略過編號底色');
            return;
        }
        console.log(`[組隊表] 編號底色已更新：準時 ${result.onTime.length}、遲到 ${result.late.length}、未到 ${result.absent.length}`);
        if (result.unknown.length) {
            console.log(`[組隊表] 名冊沒有 DC 暱稱、無法判斷出席：${result.unknown.join('、')}`);
        }
    } catch (error) {
        console.error('[組隊表] 編號底色更新失敗:', error.message);
    }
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
    clearLeaveSlots,
    restoreLeaveSlots,
    freezeClasses,
    paintAttendance,
    syncTodayAttendance,
};
