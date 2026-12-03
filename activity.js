const path = require('path');
const { spawn } = require('child_process');

const BROWSERS = new Map([
  ['msedge', 'Microsoft Edge'],
  ['chrome', 'Google Chrome'],
  ['firefox', 'Firefox'],
  ['brave', 'Brave'],
  ['opera', 'Opera'],
  ['opera_gx', 'Opera GX'],
  ['vivaldi', 'Vivaldi'],
  ['yandex', 'Яндекс Браузер'],
  ['librewolf', 'LibreWolf'],
  ['waterfox', 'Waterfox']
]);

const MEDIA = new Map([
  ['spotify', 'Spotify'],
  ['aimp', 'AIMP'],
  ['foobar2000', 'foobar2000'],
  ['musicbee', 'MusicBee'],
  ['vlc', 'VLC'],
  ['wmplayer', 'Проигрыватель Windows'],
  ['yandexmusic', 'Яндекс Музыка'],
  ['deezer', 'Deezer'],
  ['applemusic', 'Apple Music']
]);

const GAMES = new Set([
  'cs2', 'csgo', 'dota2', 'valorant', 'leagueclient', 'leagueclientux', 'league of legends',
  'minecraft', 'minecraftlauncher', 'roblox', 'robloxplayerbeta', 'gta5', 'gtav', 'rdr2',
  'cyberpunk2077', 'witcher3', 'eldenring', 'sekiro', 'godofwar', 'godofwarragnarok',
  'horizonzerodawn', 'apex', 'r5apex', 'fortnite', 'fortniteclient-win64-shipping',
  'pubg', 'tslgame', 'warzone', 'cod', 'destiny2', 'rust', 'terraria', 'stardew valley',
  'genshinimpact', 'honkaiimpact3', 'starrail', 'wutheringwaves', 'overwatch', 'rocketleague',
  'fc25', 'fifa23', 'nba2k24', 'sims4', 'cities2', 'factorio', 'rimworld', 'amongus',
  'battlefield2042', 'battlefieldv', 'tarkov', 'escapefromtarkov', 'dayz', 'unturned',
  'squad', 'hunt', 'deadbydaylight', 'lethalcompany', 'phasmophobia', 'valheim',
  'palworld', 'baldursgate3', 'bg3', 'stray', 'hollowknight', 'celeste', 'subnautica',
  'farming simulator 22', 'eurotrucks2', 'americantrucksimulator', 'ets2', 'beamng.drive',
  'beamng', 'assettocorsa', 'forza horizon 5', 'fh5', 'trackmania', 'osu', 'osu!',
  'warframe', 'pathofexile', 'diablo iv', 'diablo4', 'lostark', 'blackdesert64',
  'wow', 'world of warcraft', 'hearthstone', 'hs', 'hearthstone', 'sc2'
]);

const SELF_PROCESSES = new Set(['momy chat', 'momy-chat', 'momychat']);

const IGNORE_PROCESSES = new Set([
  'explorer', 'searchhost', 'shellexperiencehost', 'startmenuexperiencehost',
  'lockapp', 'textinputhost', 'applicationframehost', 'systemsettings',
  'taskmgr', 'dwm', 'winlogon', 'logonui', 'pickerhost', 'shelldll_host'
]);

const APP_NAMES = new Map([
  ['code', 'VS Code'],
  ['telegram', 'Telegram'],
  ['discord', 'Discord'],
  ['steam', 'Steam'],
  ['epicgameslauncher', 'Epic Games'],
  ['notion', 'Notion'],
  ['obsidian', 'Obsidian'],
  ['word', 'Word'],
  ['excel', 'Excel'],
  ['powerpnt', 'PowerPoint'],
  ['photoshop', 'Photoshop'],
  ['illustrator', 'Illustrator'],
  ['figma', 'Figma'],
  ['notepad', 'Блокнот'],
  ['notepad++', 'Notepad++'],
  ['explorer', 'Проводник'],
  ['mspaint', 'Paint'],
  ['zoom', 'Zoom'],
  ['teams', 'Teams'],
  ['slack', 'Slack'],
  ['whatsapp', 'WhatsApp'],
  ['telegram desktop', 'Telegram'],
  ['obs64', 'OBS Studio'],
  ['devenv', 'Visual Studio'],
  ['idea64', 'IntelliJ IDEA'],
  ['pycharm64', 'PyCharm'],
  ['webstorm64', 'WebStorm'],
  ['androidstudio64', 'Android Studio'],
  ['blender', 'Blender'],
  ['winword', 'Word']
]);

const GAME_TITLE_HINTS = [
  /minecraft/i,
  /counter[- ]strike/i,
  /dota\s*2/i,
  /grand theft auto/i,
  /league of legends/i,
  /valorant/i,
  /fortnite/i,
  /roblox/i,
  /genshin impact/i,
  /honkai/i,
  /майнкрафт/i
];

function prettyApp(processName) {
  const key = String(processName || '').toLowerCase().trim();
  if (!key) return '';
  if (APP_NAMES.has(key)) return APP_NAMES.get(key);
  const cleaned = key.replace(/\.exe$/i, '').replace(/[-_]+/g, ' ').trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function cleanTitle(title) {
  let t = String(title || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^\(\d+\)\s*/, '');
  t = t.replace(/\s*[-—–]\s*(Google Chrome|Microsoft Edge|Mozilla Firefox|Brave|Opera|Opera GX|Vivaldi|Яндекс Браузер|LibreWolf|Waterfox)\s*$/i, '');
  t = t.replace(/\s*[-—–]\s*Профиль\s*\d+\s*[-—–]\s*Microsoft Edge\s*$/i, '');
  t = t.replace(/\s+(and|и)\s+\d+\s+(more pages|других страниц)\s*$/i, '');
  return t.slice(0, 120);
}

function classify(processName, title) {
  const proc = String(processName || '').toLowerCase().trim();
  const clean = cleanTitle(title);

  if (SELF_PROCESSES.has(proc) || /^momy chat$/i.test(clean) || /^momy chat\s*[-—]/i.test(clean)) {
    return { self: true };
  }
  if (IGNORE_PROCESSES.has(proc) || (!proc && !clean)) {
    return { ignore: true };
  }

  if (BROWSERS.has(proc)) {
    return { kind: 'browser', app: BROWSERS.get(proc), title: clean };
  }
  if (GAMES.has(proc) || GAME_TITLE_HINTS.some(re => re.test(clean))) {
    return { kind: 'game', app: prettyApp(proc) || 'Игра', title: clean };
  }
  if (MEDIA.has(proc)) {
    return { kind: 'music', app: MEDIA.get(proc), title: clean };
  }
  return { kind: 'app', app: prettyApp(proc), title: clean };
}

function startActivityWatcher({ onActivity, onLog, pollMs } = {}) {
  let child = null;
  let stopped = false;
  let buffer = '';
  let lastSignature = null;
  let lastActivity = null;
  let selfTimer = null;
  let restartTimer = null;

  const emit = activity => {
    const signature = activity ? `${activity.kind}|${activity.app}|${activity.title}` : '';
    if (signature === lastSignature) return;
    lastSignature = signature;
    lastActivity = activity;
    if (typeof onActivity === 'function') onActivity(activity);
  };

  const armSelfTimer = () => {
    if (selfTimer) return;
    selfTimer = setTimeout(() => {
      selfTimer = null;
      emit(null);
    }, 120000);
  };

  const clearSelfTimer = () => {
    if (!selfTimer) return;
    clearTimeout(selfTimer);
    selfTimer = null;
  };

  const handleLine = line => {
    const trimmed = line.trim().replace(/^\uFEFF/, '');
    if (!trimmed || trimmed[0] !== '{') return;
    let data;
    try { data = JSON.parse(trimmed); } catch { return; }
    const info = classify(data.process, data.title);
    if (info.self || info.ignore) {
      armSelfTimer();
      return;
    }
    clearSelfTimer();
    emit({ app: info.app, title: info.title, kind: info.kind, process: String(data.process || '') });
  };

  const launch = () => {
    if (stopped) return;
    const script = path.join(__dirname, 'tools', 'activity.ps1');
    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() || '';
      for (const part of parts) handleLine(part);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', text => {
      if (typeof onLog === 'function') onLog(text.trim());
    });

    child.on('exit', () => {
      child = null;
      if (stopped) return;
      restartTimer = setTimeout(launch, 4000);
    });

    child.on('error', () => {
      if (typeof onLog === 'function') onLog('activity watcher failed to start');
    });
  };

  launch();

  return {
    get last() { return lastActivity; },
    stop() {
      stopped = true;
      clearSelfTimer();
      clearTimeout(restartTimer);
      if (child) {
        try { child.kill(); } catch {}
        child = null;
      }
    }
  };
}

module.exports = { classify, startActivityWatcher, cleanTitle };
