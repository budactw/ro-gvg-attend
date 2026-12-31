const fs = require('node:fs/promises');
const path = require('node:path');
const cron = require('node-cron');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags } = require('discord.js');
const config = require('../config/config');
const lineupSheets = require('./lineup-sheets');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'leave-threads.json');

const CUSTOM_ID_PREFIX = 'leave:';
const ACTIONS = {
    leave: { key: 'leave', label: '請假', emoji: '🙋' },
    late: { key: 'late', label: '晚到', emoji: '⏰' },
};

const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];

// 帖子標題，沿用既有格式：12/23(三)GVG請假
function threadTitle(date) {
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${mm}/${dd}(${WEEKDAY_NAMES[date.getDay()]})GVG請假`;
}

// 取得 baseDate 所在那一週（週一到週日）的城戰日期，依日期先後排序
function getWeekGvGDates(baseDate = new Date()) {
    const monday = new Date(baseDate);
    monday.setHours(0, 0, 0, 0);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));

    return config.schedule.days
        .map(day => {
            const d = new Date(monday);
            d.setDate(monday.getDate() + ((day + 6) % 7));
            return d;
        })
        .sort((a, b) => a - b);
}

function startTimeText() {
    const { startHour, startMinute } = config.schedule;
    return `${startHour}:${String(startMinute).padStart(2, '0')}`;
}

// 城戰開始後就不再受理請假；標題認不出日期的帖子不限制
function isLeaveClosed(threadName, at = new Date()) {
    const start = lineupSheets.dateFromThreadTitle(threadName, at);
    if (!start) return false;
    const { startHour, startMinute } = config.schedule;
    start.setHours(startHour, startMinute, 0, 0);
    return at >= start;
}

function threadContent(date, sheetUrl = null) {
    const time = startTimeText();
    const lines = [
        `📅 **${threadTitle(date).replace('GVG請假', '')} ${time} 城戰請假**`,
        '',
        '無法參加請按「請假」，會晚到請按「晚到」。',
        `${time} 城戰開始後不再受理請假。`,
        '要補充原因可以直接在這串留言 🙏',
    ];
    if (sheetUrl) lines.push('', `📋 當天組隊表：${sheetUrl}`);
    return lines.join('\n');
}

// 各城戰日的組隊表連結；試算表沒設定或讀取失敗就不附連結，不影響開帖
async function lineupUrlsFor(dates) {
    try {
        return await lineupSheets.getLineupSheetUrls(dates);
    } catch (error) {
        console.log('[請假帖] 讀取組隊表連結失敗，帖子先不附連結:', error.message);
        return new Map();
    }
}

function starterButtons() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}leave`)
            .setLabel(ACTIONS.leave.label)
            .setEmoji(ACTIONS.leave.emoji)
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}late`)
            .setLabel(ACTIONS.late.label)
            .setEmoji(ACTIONS.late.emoji)
            .setStyle(ButtonStyle.Secondary),
    );
}

function cancelButton(key) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}cancel_${key}`)
            .setLabel(`取消${ACTIONS[key].label}`)
            .setStyle(ButtonStyle.Secondary),
    );
}

// ---- 每個帖子的請假／晚到名單，存在 data/leave-threads.json ----

async function loadData() {
    try {
        return JSON.parse(await fs.readFile(DATA_FILE, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
}

async function saveData(data) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// 同時有人按按鈕時，讀寫檔案和編輯訊息要排隊，避免互相覆蓋
let queue = Promise.resolve();
function serialize(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
}

function threadEntry(data, threadId, title) {
    if (!data[threadId]) {
        data[threadId] = { title, leave: {}, late: {}, summaryMessageId: null };
    }
    return data[threadId];
}

function summaryContent(entry) {
    const section = (key) => {
        const ids = Object.keys(entry[key]);
        const header = `**${ACTIONS[key].emoji} ${ACTIONS[key].label}（${ids.length} 人）**`;
        return ids.length ? `${header}\n${ids.map(id => `<@${id}>`).join('、')}` : `${header}\n無`;
    };
    return `📋 **請假／晚到名單**\n\n${section('leave')}\n\n${section('late')}`;
}

// 在帖子裡發名單訊息，之後有變動就編輯同一則
async function upsertSummary(thread, entry) {
    const payload = { content: summaryContent(entry), allowedMentions: { parse: [] } };
    if (entry.summaryMessageId) {
        try {
            const message = await thread.messages.fetch(entry.summaryMessageId);
            await message.edit(payload);
            return;
        } catch (error) {
            console.log('[請假帖] 找不到原本的名單訊息，重新發一則:', error.message);
        }
    }
    const message = await thread.send(payload);
    entry.summaryMessageId = message.id;
}

/**
 * 把 DC 按鈕同步到試算表：
 * - 請假 → 請假登記新增一列，並清空他在組隊表上的位置；取消時刪除登記並放回原位
 * - 晚到 → 當場組隊表上這個人的備註加上／拿掉「晚到」
 * 試算表出錯不影響按鈕本身，只在回覆裡提示。
 * @param {'leave'|'late'} key
 * @param {'add'|'remove'} op
 * @param {object} entry 這個帖子的資料；清掉的位置記在 entry.slots[userId]，呼叫端要負責存檔
 * @returns {string} 要附加在回覆後面的說明（沒事就空字串）
 */
async function syncToSheet(key, op, threadName, displayName, entry, userId) {
    if (!config.google.lineupSheetId) return '';
    const date = lineupSheets.dateFromThreadTitle(threadName);
    if (!date) return '';
    try {
        const sheetTitle = lineupSheets.lineupTitleForThread(threadName, date);
        if (key === 'leave') {
            if (op === 'add') {
                const { id, matched } = await lineupSheets.addDcLeave(displayName, date, userId);
                const slots = await lineupSheets.clearLeaveSlots(id, sheetTitle);
                if (slots.length) entry.slots = { ...entry.slots, [userId]: slots };
                console.log(`[請假帖] 已寫入請假登記：${id}（${threadName}），清空組隊表 ${slots.length} 格`);
                return matched ? '' : `\n⚠️ 名冊找不到你的 DC，已先用「${id}」登記，請幹部到公會名冊補上。`;
            }
            const n = await lineupSheets.removeDcLeave(displayName, date, userId);
            const { restored, taken } = await lineupSheets.restoreLeaveSlots(sheetTitle, entry.slots?.[userId]);
            if (entry.slots) delete entry.slots[userId];
            console.log(`[請假帖] 已從請假登記移除 ${n} 筆：${displayName}（${threadName}），放回組隊表 ${restored} 格`);
            return taken ? '\n⚠️ 你原本的位置已經排了別人，請聯絡幹部重新安排。' : '';
        }

        const { id, cells } = await lineupSheets.setLateNote(displayName, sheetTitle, op === 'add', userId);
        console.log(`[請假帖] ${sheetTitle}｜${id} 備註${op === 'add' ? '加上' : '拿掉'}晚到（${cells} 格）`);
        if (op === 'add' && cells === 0) {
            return `\n（你目前不在「${sheetTitle}」的組隊裡，晚到只記在這個帖子。）`;
        }
        return '';
    } catch (error) {
        console.error('[請假帖] 同步試算表失敗:', error.message);
        return '\n⚠️ 寫入試算表失敗，請通知幹部。';
    }
}

/**
 * 處理請假帖上的按鈕。
 * - 請假／晚到：登記（兩者互斥），回一則只有本人看得到的訊息，附「取消」按鈕
 * - 城戰開始後不再受理新的請假；晚到與取消不受影響
 * - 取消請假／取消晚到：從名單移除
 * 名單變動後更新帖子裡的名單訊息。
 */
async function handleButtonClick(interaction) {
    const action = interaction.customId.slice(CUSTOM_ID_PREFIX.length);
    const isCancel = action.startsWith('cancel_');
    const key = isCancel ? action.slice('cancel_'.length) : action;
    if (!ACTIONS[key]) return;

    if (isCancel) {
        await interaction.deferUpdate();
    } else {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    const thread = interaction.channel;
    const userId = interaction.user.id;
    const name = interaction.member?.displayName || interaction.user.username;
    const label = ACTIONS[key].label;

    const reply = await serialize(async () => {
        const data = await loadData();
        const entry = threadEntry(data, thread.id, thread.name);

        if (isCancel) {
            if (!entry[key][userId]) {
                return { content: `你目前沒有登記${label}。`, components: [] };
            }
            delete entry[key][userId];
            await upsertSummary(thread, entry);
            await saveData(data);
            const sheetNote = await syncToSheet(key, 'remove', thread.name, name, entry, userId);
            await saveData(data);
            return { content: `↩️ 已取消${label}。${sheetNote}`, components: [] };
        }

        if (entry[key][userId]) {
            return { content: `你已經登記${label}了。`, components: [cancelButton(key)] };
        }
        // 以按下按鈕的時間為準，排隊處理的延遲不算
        if (key === 'leave' && isLeaveClosed(thread.name, new Date(interaction.createdTimestamp))) {
            return { content: `⛔ 城戰已在 ${startTimeText()} 開始，不再受理請假，請直接聯絡幹部。`, components: [] };
        }
        const other = key === 'leave' ? 'late' : 'leave';
        const switched = Boolean(entry[other][userId]);
        delete entry[other][userId];
        entry[key][userId] = name;
        await upsertSummary(thread, entry);
        await saveData(data);
        let sheetNote = '';
        if (switched) sheetNote += await syncToSheet(other, 'remove', thread.name, name, entry, userId);
        sheetNote += await syncToSheet(key, 'add', thread.name, name, entry, userId);
        await saveData(data);
        const note = switched ? `（已從${ACTIONS[other].label}改為${label}）` : '';
        return { content: `✅ 已登記${label}${note}${sheetNote}`, components: [cancelButton(key)] };
    });

    console.log(`[請假帖] ${thread.name}｜${name} 按了 ${action} → ${reply.content}`);
    await interaction.editReply(reply);
}

// 列出論壇裡現有的帖子（進行中＋最近封存），標題 → 帖子，用來避免重複開帖
async function getExistingThreads(forum) {
    const threads = new Map();
    const active = await forum.threads.fetchActive();
    active.threads.forEach(t => threads.set(t.name, t));
    try {
        const archived = await forum.threads.fetchArchived({ limit: 50 });
        archived.threads.forEach(t => { if (!threads.has(t.name)) threads.set(t.name, t); });
    } catch (error) {
        console.log('[請假帖] 讀取封存帖子失敗，只比對進行中的帖子:', error.message);
    }
    return threads;
}

// 別人手動開的同名帖子沒有按鈕：在帖子裡補發一則按鈕訊息（只補一次）
async function ensureButtonPanel(client, thread, date, sheetUrl) {
    if (thread.ownerId === client.user.id) return false; // bot 開的帖子第一則就有按鈕
    return serialize(async () => {
        const data = await loadData();
        const entry = threadEntry(data, thread.id, thread.name);
        if (entry.panelMessageId) return false;
        const message = await thread.send({ content: threadContent(date, sheetUrl), components: [starterButtons()] });
        entry.panelMessageId = message.id;
        await saveData(data);
        return true;
    });
}

/**
 * 在請假論壇開當週的城戰請假帖。
 * 已經有同名帖子就不重開；如果那是別人手動開的、還沒有按鈕，就在帖子裡補發按鈕訊息。
 * @returns {{ created: string[], panelAdded: string[], skipped: string[] }}
 */
async function createWeeklyLeaveThreads(client, baseDate = new Date()) {
    const forumId = config.discord.leaveForumChannelId;
    if (!forumId) {
        throw new Error('未設定 LEAVE_FORUM_CHANNEL_ID');
    }

    const forum = await client.channels.fetch(forumId);
    if (!forum || forum.type !== ChannelType.GuildForum) {
        throw new Error(`頻道 ${forumId} 不是論壇頻道`);
    }

    const existing = await getExistingThreads(forum);
    const dates = getWeekGvGDates(baseDate);
    const sheetUrls = await lineupUrlsFor(dates);
    const created = [];
    const panelAdded = [];
    const skipped = [];

    for (const date of dates) {
        const title = threadTitle(date);
        const sheetUrl = sheetUrls.get(lineupSheets.lineupSheetTitle(date)) || null;
        const thread = existing.get(title);
        if (thread) {
            if (await ensureButtonPanel(client, thread, date, sheetUrl)) panelAdded.push(title);
            else skipped.push(title);
            continue;
        }
        await forum.threads.create({
            name: title,
            message: { content: threadContent(date, sheetUrl), components: [starterButtons()] },
        });
        created.push(title);
    }

    console.log(`[請假帖] 新增: ${created.join(', ') || '無'}；補發按鈕: ${panelAdded.join(', ') || '無'}；已存在略過: ${skipped.join(', ') || '無'}`);
    return { created, panelAdded, skipped };
}

/**
 * 每週的準備工作：開請假帖＋產生組隊表。兩件事互不影響，一件失敗另一件照做。
 * @returns {{ threads: object|null, sheets: object|null, errors: string[] }}
 */
async function runWeeklySetup(client, baseDate = new Date()) {
    const result = { threads: null, sheets: null, errors: [] };

    // 先產生組隊表，開帖時才附得上當天組隊表的連結
    if (config.google.lineupSheetId) {
        try {
            result.sheets = await lineupSheets.createLineupSheets(getWeekGvGDates(baseDate));
        } catch (error) {
            console.error('[組隊表] 產生失敗:', error.message);
            result.errors.push(`組隊表：${error.message}`);
        }
    }

    if (config.discord.leaveForumChannelId) {
        try {
            result.threads = await createWeeklyLeaveThreads(client, baseDate);
        } catch (error) {
            console.error('[請假帖] 開帖失敗:', error.message);
            result.errors.push(`請假帖：${error.message}`);
        }
    }

    return result;
}

// 每週一 00:00 自動開請假帖、產生組隊表
function setupLeaveThreadSchedule(client) {
    if (!config.discord.leaveForumChannelId && !config.google.lineupSheetId) {
        console.log('[每週準備] 未設定 LEAVE_FORUM_CHANNEL_ID / LINEUP_SHEET_ID，略過排程');
        return;
    }

    cron.schedule('0 0 * * 1', () => {
        runWeeklySetup(client);
    });
    console.log('[每週準備] 已設定排程：每週一 00:00 開請假帖、產生組隊表');
}

module.exports = {
    CUSTOM_ID_PREFIX,
    handleButtonClick,
    summaryContent,
    threadTitle,
    getWeekGvGDates,
    createWeeklyLeaveThreads,
    runWeeklySetup,
    setupLeaveThreadSchedule,
};
