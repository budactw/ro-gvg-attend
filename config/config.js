require('dotenv').config();

module.exports = {
    discord: {
        token: process.env.DISCORD_TOKEN,
        guildId: process.env.GUILD_ID,
        defaultVoiceChannelId: process.env.DEFAULT_VOICE_CHANNEL_ID,
        notifyChannelId: process.env.NOTIFY_CHANNEL_ID,
        leaveForumChannelId: process.env.LEAVE_FORUM_CHANNEL_ID,
    },
    google: {
        sheetId: process.env.GOOGLE_SHEET_ID,
        credentialsPath: './credentials.json',
        // 城戰分組名單試算表（每週一自動複製範本分頁產生當週組隊表）
        lineupSheetId: process.env.LINEUP_SHEET_ID,
        lineupTemplateSheet: process.env.LINEUP_TEMPLATE_SHEET || '【範本】城戰名單',
        // DC 請假按鈕用來把 DC 暱稱對應到遊戲 ID 的名冊分頁
        lineupRosterSheet: process.env.LINEUP_ROSTER_SHEET || '公會名冊',
    },
    voiceStats: {
        // 同一時間只能有一隻機器人記錄，所以預設關閉，只在正式機打開
        enabled: process.env.VOICE_STATS_ENABLED === 'true',
        activeMinutes: 60, // 當月累計滿幾分鐘算「活躍」
    },
    line: {
        groupUrl: process.env.LINE_GROUP_URL,
    },
    schedule: {
        // 公會戰時間：每週三、日 21:00-22:00 (9:00 PM - 10:00 PM)
        days: [0, 3], // 0 = 週日, 3 = 週三
        startHour: 21,
        startMinute: 0,
        endHour: 22,
        endMinute: 0,
        intervalMinutes: 15, // 每 10 分鐘記錄一次
        lateThresholdMinutes: 30, // 超過 30 分鐘算遲到 (9:30 之後)
    },
};
