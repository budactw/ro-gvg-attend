const fs = require('fs/promises');
const path = require('path');
const cron = require('node-cron');
const { EmbedBuilder, PermissionFlagsBits, escapeMarkdown } = require('discord.js');
const config = require('../config/config');
const sheetsModule = require('./sheets');
const lineupSheets = require('./lineup-sheets');

const DATA_DIR = path.join(__dirname, '..', 'data', 'voice-stats');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const HEADER = ['排名', 'DC暱稱', '總分鐘數', '時數', '活躍天數', '最常待的頻道', '活躍', '名冊成員', 'DC ID'];
const HEADER_ROW = 3;

const pad = n => String(n).padStart(2, '0');
const monthKey = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
const previousMonthKey = date => monthKey(new Date(date.getFullYear(), date.getMonth() - 1, 1));
const minuteKey = date => `${monthKey(date)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
const reportTitle = month => `${month} 語音統計`;

// ---- 存檔 ----

const states = new Map();

async function readJson(file) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
        // 檔案不存在才當作沒資料；內容壞掉要丟出錯誤，避免用空資料蓋掉
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

// 先寫暫存檔再改名，寫到一半被重啟也不會弄壞原本的檔
let writing = Promise.resolve();

function writeJson(file, data) {
    const text = JSON.stringify(data);
    const run = writing.then(async () => {
        await fs.mkdir(DATA_DIR, { recursive: true });
        await fs.writeFile(`${file}.tmp`, text, 'utf8');
        await fs.rename(`${file}.tmp`, file);
    });
    writing = run.catch(() => {});
    return run;
}

const stateFile = month => path.join(DATA_DIR, `${month}.json`);

async function getState(month) {
    if (!states.has(month)) {
        const saved = await readJson(stateFile(month));
        if (!saved) return null;
        if (!states.has(month)) states.set(month, saved);
    }
    return states.get(month);
}

const saveState = state => writeJson(stateFile(state.month), state);

// ---- 計時 ----

// 這一分鐘要計時的人：排除 AFK 頻道、機器人看不到的頻道、bot、拒聽，以及單獨一人的頻道
function countedVoiceStates(guild) {
    const byChannel = new Map();
    for (const state of guild.voiceStates.cache.values()) {
        if (!state.channelId || state.channelId === guild.afkChannelId) continue;
        if (!state.member || state.member.user.bot) continue;
        const { channel } = state;
        if (!channel?.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.ViewChannel)) continue;
        if (!byChannel.has(channel.id)) byChannel.set(channel.id, []);
        byChannel.get(channel.id).push(state);
    }
    return [...byChannel.values()]
        .filter(list => list.length >= 2)
        .flat()
        .filter(state => !state.deaf);
}

async function recordMinute(guild, now = new Date()) {
    const month = monthKey(now);
    const minute = minuteKey(now);
    let state = await getState(month);
    if (!state) {
        state = { month, startedAt: minute, lastMinute: null, channels: {}, users: {} };
        states.set(month, state);
    }
    if (state.lastMinute === minute) return;
    state.lastMinute = minute;

    const day = pad(now.getDate());
    for (const { member, channel } of countedVoiceStates(guild)) {
        const user = state.users[member.id] ||= { name: '', minutes: 0, days: {}, channels: {} };
        user.name = member.displayName;
        user.minutes += 1;
        user.days[day] = (user.days[day] || 0) + 1;
        user.channels[channel.id] = (user.channels[channel.id] || 0) + 1;
        state.channels[channel.id] = channel.name;
    }
    await saveState(state);
}

// ---- 統計 ----

function summarize(state) {
    const people = Object.entries(state.users)
        .map(([id, user]) => ({
            id,
            name: user.name,
            minutes: user.minutes,
            days: Object.keys(user.days).length,
            channels: Object.entries(user.channels)
                .sort((a, b) => b[1] - a[1])
                .map(([channelId, minutes]) => ({ name: state.channels[channelId], minutes })),
            active: user.minutes >= config.voiceStats.activeMinutes,
        }))
        .sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name, 'zh-TW'));

    // 分鐘數相同的人同名次
    people.forEach((person, i) => {
        const tied = i > 0 && people[i - 1].minutes === person.minutes;
        person.rank = tied ? people[i - 1].rank : i + 1;
    });
    return {
        people,
        activeCount: people.filter(p => p.active).length,
        totalMinutes: people.reduce((sum, p) => sum + p.minutes, 0),
    };
}

// 月中才開始記錄時要註明，避免被當成整個月的數字
function partialNote(state) {
    return state.startedAt.startsWith(`${state.month}-01 00:0`) ? '' : `自 ${state.startedAt} 起記錄`;
}

function formatMinutes(minutes) {
    const hours = Math.floor(minutes / 60);
    return hours ? `${hours} 小時 ${minutes % 60} 分` : `${minutes} 分`;
}

// ---- 月報分頁 ----

async function getRosterIds() {
    try {
        return await lineupSheets.getRosterDcIds();
    } catch (error) {
        console.error('[語音統計] 讀不到名冊，月報先不標名冊成員:', error.message);
        return null;
    }
}

function reportValues(state, rosterIds, now) {
    const { people, activeCount, totalMinutes } = summarize(state);
    const { activeMinutes } = config.voiceStats;
    const summary = [
        `${state.month} 語音統計`,
        `活躍 ${activeCount} 人（滿 ${activeMinutes} 分鐘）`,
        `進過語音 ${people.length} 人`,
        `合計 ${totalMinutes} 分鐘`,
        partialNote(state),
        `更新 ${minuteKey(now)}`,
    ].filter(Boolean).join('｜');
    return [
        [summary],
        ['不計：AFK 頻道、單獨一人、拒聽、機器人看不到的頻道。此分頁由機器人自動更新，請勿手改，也不要拖到第一個分頁'],
        HEADER,
        ...people.map(p => [
            p.rank,
            p.name,
            p.minutes,
            Math.round(p.minutes / 6) / 10,
            p.days,
            p.channels[0]?.name || '',
            p.active ? '✓' : '',
            rosterIds?.has(p.id) ? '✓' : '',
            p.id,
        ]),
    ];
}

async function ensureReportSheet(api, spreadsheetId, title, rowCount) {
    const { data } = await api.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties(sheetId,title,gridProperties.rowCount)' });
    const existing = data.sheets.find(s => s.properties.title === title)?.properties;
    if (existing) {
        if (existing.gridProperties.rowCount < rowCount) {
            await api.spreadsheets.batchUpdate({
                spreadsheetId,
                requestBody: {
                    requests: [{
                        appendDimension: {
                            sheetId: existing.sheetId,
                            dimension: 'ROWS',
                            length: rowCount - existing.gridProperties.rowCount,
                        },
                    }],
                },
            });
        }
        return;
    }

    // 不指定 index 就會加在最後面。出席紀錄讀寫的是第一個分頁，月報不能排到它前面
    const created = await api.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
            requests: [{
                addSheet: {
                    properties: {
                        title,
                        gridProperties: {
                            rowCount: Math.max(300, rowCount),
                            columnCount: HEADER.length,
                            frozenRowCount: HEADER_ROW,
                        },
                    },
                },
            }],
        },
    });
    const { sheetId } = created.data.replies[0].addSheet.properties;
    const width = (col, pixelSize) => ({
        updateDimensionProperties: {
            range: { sheetId, dimension: 'COLUMNS', startIndex: col, endIndex: col + 1 },
            properties: { pixelSize },
            fields: 'pixelSize',
        },
    });
    await api.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
            requests: [
                {
                    repeatCell: {
                        range: { sheetId, startRowIndex: HEADER_ROW - 1, endRowIndex: HEADER_ROW },
                        cell: {
                            userEnteredFormat: {
                                textFormat: { bold: true },
                                backgroundColor: { red: 0.85, green: 0.9, blue: 0.97 },
                            },
                        },
                        fields: 'userEnteredFormat(textFormat,backgroundColor)',
                    },
                },
                width(1, 200),
                width(5, 200),
                width(8, 170),
            ],
        },
    });
}

async function writeReport(state, now = new Date()) {
    const api = await sheetsModule.initialize();
    const spreadsheetId = config.google.sheetId;
    const title = reportTitle(state.month);
    const values = reportValues(state, await getRosterIds(), now);
    await ensureReportSheet(api, spreadsheetId, title, values.length);

    // 分頁上的總數比手上的多，代表紀錄檔遺失或有另一隻機器人在記，不能蓋掉
    const current = await api.spreadsheets.values.get({
        spreadsheetId,
        range: `'${title}'!C${HEADER_ROW + 1}:C`,
        valueRenderOption: 'UNFORMATTED_VALUE',
    });
    const onSheet = (current.data.values || []).reduce((sum, [v]) => sum + (Number(v) || 0), 0);
    const { totalMinutes } = summarize(state);
    if (onSheet > totalMinutes) {
        throw new Error(`「${title}」已有 ${onSheet} 分鐘，比本機紀錄 ${totalMinutes} 分鐘多，為避免蓋掉資料先不更新`);
    }

    // RAW：暱稱以 = 開頭不會變公式，DC ID 也不會失真
    await api.spreadsheets.values.update({
        spreadsheetId,
        range: `'${title}'!A1`,
        valueInputOption: 'RAW',
        requestBody: { values },
    });
}

// ---- 每月公布 ----

function rankingEmbed(state, limit) {
    const { people, activeCount } = summarize(state);
    const lines = people.slice(0, limit).map(p =>
        `**${p.rank}.** ${escapeMarkdown(p.name)}：${formatMinutes(p.minutes)}（${p.days} 天）`);
    const embed = new EmbedBuilder()
        .setTitle(`🎙️ ${state.month} 語音活躍統計`)
        .setColor(0x5865F2)
        .setDescription([
            `活躍 **${activeCount}** 人（滿 ${config.voiceStats.activeMinutes} 分鐘），進過語音 ${people.length} 人`,
            '',
            ...(lines.length ? lines : ['還沒有紀錄']),
        ].join('\n'));
    const note = partialNote(state);
    if (note) embed.setFooter({ text: note });
    return embed;
}

async function setReportChannel(channelId) {
    const settings = (await readJson(SETTINGS_FILE)) || {};
    await writeJson(SETTINGS_FILE, { ...settings, channelId });
}

// 上個月的月報定稿並公布；停機錯過 1 號 00:00 時，下次啟動或整點會補做
async function finishMonth(client, month, now) {
    const state = await getState(month);
    if (!state) return;
    if (!state.finalized) {
        await writeReport(state, now);
        state.finalized = true;
        await saveState(state);
    }
    if (state.announced) return;
    const settings = await readJson(SETTINGS_FILE);
    if (!settings?.channelId) return;
    const channel = await client.channels.fetch(settings.channelId);
    await channel.send({ embeds: [rankingEmbed(state, 10)] });
    state.announced = true;
    await saveState(state);
    console.log(`[語音統計] 已公布 ${month} 月報`);
}

let reporting = false;

async function runReports(client, now = new Date()) {
    if (reporting) return;
    reporting = true;
    try {
        // 兩件事互不影響：上個月公布失敗，這個月的月報還是要更新
        await finishMonth(client, previousMonthKey(now), now)
            .catch(error => console.error('[語音統計] 上月月報失敗:', error.message));
        const state = await getState(monthKey(now));
        if (state) await writeReport(state, now);
    } catch (error) {
        console.error('[語音統計] 更新月報失敗:', error.message);
    } finally {
        reporting = false;
    }
}

// ---- 指令 ----

async function buildReply({ month, user }) {
    if (!config.voiceStats.enabled) return { content: '❌ 這隻機器人沒有開啟語音統計（VOICE_STATS_ENABLED）' };
    const target = month || monthKey(new Date());
    if (!MONTH_PATTERN.test(target)) return { content: '❌ 月份格式是 YYYY-MM，例如 2027-01' };
    const state = await getState(target);
    if (!state) return { content: `📭 ${target} 沒有語音紀錄` };
    if (!user) return { embeds: [rankingEmbed(state, 20)] };

    const person = summarize(state).people.find(p => p.id === user.id);
    if (!person) return { content: `📭 <@${user.id}> 在 ${target} 沒有語音紀錄`, allowedMentions: { parse: [] } };
    const embed = new EmbedBuilder()
        .setTitle(`🎙️ ${escapeMarkdown(person.name)} 的 ${target} 語音紀錄`)
        .setColor(0x5865F2)
        .addFields(
            { name: '總時間', value: `${formatMinutes(person.minutes)}（${person.minutes} 分鐘）`, inline: true },
            { name: '排名', value: `第 ${person.rank} 名`, inline: true },
            { name: '活躍天數', value: `${person.days} 天`, inline: true },
            {
                name: '最常待的頻道',
                value: person.channels.slice(0, 3).map(c => `${escapeMarkdown(c.name)}：${formatMinutes(c.minutes)}`).join('\n'),
            },
        );
    const note = partialNote(state);
    if (note) embed.setFooter({ text: note });
    return { embeds: [embed] };
}

// ---- 排程 ----

function setupVoiceStats(client) {
    if (!config.voiceStats.enabled) {
        console.log('[語音統計] 未設定 VOICE_STATS_ENABLED=true，不記錄');
        return;
    }

    let lastError = null;
    const tick = async () => {
        const guild = client.guilds.cache.get(config.discord.guildId);
        if (!client.isReady() || !guild?.available) return;
        try {
            await recordMinute(guild);
            lastError = null;
        } catch (error) {
            // 相同錯誤只記一次，避免每分鐘洗版
            if (error.message !== lastError) console.error('[語音統計] 記錄失敗:', error.message);
            lastError = error.message;
        }
    };

    cron.schedule('* * * * *', tick);
    cron.schedule('0 * * * *', () => runReports(client));
    tick().then(() => runReports(client));
    console.log('[語音統計] 已啟動：每分鐘記錄、每小時更新月報、每月 1 號 00:00 公布上月');
}

module.exports = {
    setupVoiceStats,
    setReportChannel,
    buildReply,
    recordMinute,
    runReports,
};
