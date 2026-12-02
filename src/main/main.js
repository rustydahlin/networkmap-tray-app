const {
  app,
  Tray,
  Menu,
  Notification,
  shell,
  BrowserWindow,
  ipcMain,
  nativeImage
} = require('electron');
const sound = require('sound-play');
const path = require('path');
const https = require('https');
const { autoUpdater } = require('electron-updater');
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
const winston = require('winston');
const log = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) => {
      return `${timestamp} [${level.toUpperCase()}]: ${message}`;
    })
  ),
  transports: [
    new winston.transports.File({ filename: path.join(app.getPath('userData'), 'tray-app.log') }),
    new winston.transports.Console()
  ]
});

const originalConsole = {
  log: console.log,
  error: console.error
};

function logInfo(msg) {
  originalConsole.log(msg);
  log.info(msg);
}

function logError(msg) {
  originalConsole.error(msg);
  log.error(msg);
}
const fs = require('fs');
const isInstalledBuild = app.isPackaged &&
  fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));

// ESM-only node-fetch helper
const monitoringAgent = new https.Agent({ rejectUnauthorized: false });
const fetch = (url, options = {}) =>
  import('node-fetch').then(({ default: fetch }) => fetch(url, {
    ...options,
    agent: new URL(url).protocol === 'https:' ? monitoringAgent : undefined
  }));

const sourcePath = path.join(__dirname, '..');
const bundledConfigPath = path.join(sourcePath, 'config', 'default.json');
const localConfigPath = path.join(sourcePath, 'config', 'local.json');
const configPath = app.isPackaged
  ? path.join(app.getPath('userData'), 'config.json')
  : localConfigPath;

// ─── Config I/O ────────────────────────────────────────────────────────────────
function loadConfig() {
  try {
    if (!fs.existsSync(configPath)) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.copyFileSync(bundledConfigPath, configPath);
    }
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    logError('Failed to load config.json:', e);
    return {};
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
}

// ─── Tray Icon Assets ──────────────────────────────────────────────────────────
// Note: yellow→orange so user sees orange for alarms
const iconPaths = {
  green: path.join(sourcePath, 'assets', 'icons', 'trayIcon-green.png'),
  yellow: path.join(sourcePath, 'assets', 'icons', 'trayIcon-orange.png'),
  red: path.join(sourcePath, 'assets', 'icons', 'trayIcon-red.png')
};

// ─── State ─────────────────────────────────────────────────────────────────────
let tray;
let lastStatuses = {};
let lastSwConnected = null;
let lastServerConnected = null;            // ↕️ SERVER CONNECTION ADDED ↕️
let reconnectTime = null;
let suppressNotifications = false;
let notificationSuppressionTimer;
let settingsWindow;
let updateCheckInProgress = false;
let updateDownloadInProgress = false;
let manualUpdateRequest = false;
let cfg = loadConfig();

const NOTIFICATION_SUPPRESSION_MS = 3 * 60 * 1000;
const ALERT_BURST_THRESHOLD = 3;

// ─── Helpers ───────────────────────────────────────────────────────────────────
// Swap the tray icon image based on 'green'|'yellow'|'red'
function updateTrayIcon(statusKey) {
  const img = nativeImage.createFromPath(
    iconPaths[statusKey] || iconPaths.red
  );
  tray.setImage(img);
}

// Desktop notification for a site status change
function showNotification(site) {
  const icon = site.status === 'red' ? '🚨' : '⚠️';
  const body = site.status === 'red' ? 'Offline' : 'Partial Connectivity';

  // 1) Mute the toast’s built-in ding
  new Notification({ title: `${icon} ${site.name}`, body, silent: true }).show();

  // 2) Play your custom alert
  sound.play(path.join(sourcePath, 'assets', 'sounds', 'alert.wav'))
    .catch(err => logError('Sound play failed:', err));
}

function showAlertSummary(count) {
  new Notification({
    title: 'Multiple sites reporting issues',
    body: `${count} sites changed to an alert state. Individual alerts are paused for 3 minutes.`,
    silent: true
  }).show();

  sound.play(path.join(sourcePath, 'assets', 'sounds', 'alert.wav'))
    .catch(err => logError('Sound play failed:', err));
}

function suppressSiteNotifications() {
  suppressNotifications = true;
  clearTimeout(notificationSuppressionTimer);
  notificationSuppressionTimer = setTimeout(() => {
    suppressNotifications = false;
    notificationSuppressionTimer = null;
    logInfo('Notification suppression ended.');
  }, NOTIFICATION_SUPPRESSION_MS);
}

// ─── Mutes ─────────────────────────────────────────────────────────────────────
// The map server can mute notifications for the whole map, a site, or a device
// (admin portal → Mutes). /status then marks each site with:
//   muted       – true when the site (or whole map) is muted: never notify for it
//   alertStatus – site color with muted devices counted as up: alert on this
// Older servers send neither field, so this falls back to plain `status`.
// While a site is muted its last-alerted status is frozen, so if it is still in
// a different alarm state when the mute ends, one catch-up alert fires.
const alertStatusOf = site => site.alertStatus || site.status;
const isAlarm = status => status === 'red' || status === 'yellow';

// "until 4:30 PM" / "until Tue, Nov 25, 4:30 PM", or "until turned off" for an
// open-ended ("Until I turn it off") mute, which the server flags `indefinite`.
function formatMuteUntil(mute) {
  if (mute.indefinite) return 'until turned off';
  const d = new Date(mute.until);
  if (Number.isNaN(d.getTime())) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  return 'until ' + d.toLocaleString(undefined, sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// SolarWinds warnings (network map setting "Verify SolarWinds 'down' with ping"):
// /status marks a device with `warning` when SolarWinds says it is not Up but it
// answers ping. Such a device counts as up, so its site stays green and never
// alerts. These are the green sites with at least one such device (sites already
// alarming are listed as alarms instead). Older servers send no `warning` field.
const warningDevicesOf = site => (site.details || []).filter(d => d.warning);
const warningSitesOf = sites => sites.filter(
  s => s.status === 'green' && warningDevicesOf(s).length
);

function updateTrayTooltip(sites) {
  const globalMute = sites.find(s => s.globalMute)?.globalMute;
  const warnings = warningSitesOf(sites).length;
  const parts = [];
  if (globalMute) parts.push(`notifications muted ${formatMuteUntil(globalMute)}`);
  if (warnings) parts.push(`${warnings} site${warnings === 1 ? '' : 's'} with warnings`);
  tray.setToolTip(['Network Map Monitor', ...parts].join(' — '));
}

// Map URL that zooms to a site and opens its details panel.
function siteFocusUrl(site) {
  if (site.lat != null && site.lng != null) {
    return `${cfg.openUrl}?lat=${site.lat}&lng=${site.lng}&zoom=10&popup=${encodeURIComponent(site.name)}`;
  }
  return `${cfg.openUrl}#${encodeURIComponent(site.name)}`;
}

// Poll /status, raise notifications, update tray icon
async function pollStatus() {
  try {
    const res = await fetch(cfg.statusUrl);
    const sites = await res.json();

    // ↕️ SERVER CONNECTION NOTIFICATIONS ↕️
    // If we've polled once before and we were disconnected, now we're back
    if (lastServerConnected === false) {
      new Notification({
        title: '🟢 Server Re-connected',
        body: 'Connection to server restored.',
        silent: true
    }).show();

    sound.play(path.join(sourcePath, 'assets', 'sounds', 'server-back.wav'));
  }

    lastServerConnected = true;

    // Server is back online
    if (reconnectTime === null) {
      reconnectTime = Date.now();
      suppressSiteNotifications();
    }

    const alertTransitions = sites.filter(site => {
      if (site.muted) return false;
      const prev = lastStatuses[site.name];
      const now = alertStatusOf(site);
      return prev && prev !== now && isAlarm(now);
    });
    const activeAlertCount = sites.filter(
      site => !site.muted && isAlarm(alertStatusOf(site))
    ).length;

    if (!suppressNotifications) {
      if (
        alertTransitions.length >= ALERT_BURST_THRESHOLD ||
        (alertTransitions.length > 0 && activeAlertCount >= ALERT_BURST_THRESHOLD)
      ) {
        showAlertSummary(activeAlertCount);
        suppressSiteNotifications();
      } else {
        alertTransitions.forEach(showNotification);
      }
    }

    sites.forEach(site => {
      if (!site.muted) lastStatuses[site.name] = alertStatusOf(site);
    });

    // Icon still reflects the real map state; mutes only silence notifications.
    const anyAlarm = sites.some(s => s.status === 'red' || s.status === 'yellow');
    updateTrayIcon(anyAlarm ? 'yellow' : 'green');
    updateTrayTooltip(sites);
    return sites;
  } catch (err) {
    logError('Error polling /status:', err);

    // ↕️ SERVER CONNECTION LOST NOTIFICATION ↕️
    
if (lastServerConnected === true || lastServerConnected === null) {
  new Notification({
    title: '🔴 Server Disconnected',
    body: 'Lost connection to server.',
    silent: true
  }).show();

  sound.play(path.join(sourcePath, 'assets', 'sounds', 'server-down.wav'));
}

    lastServerConnected = false;

    updateTrayIcon('red');

    // Clear reconnect timestamp so we trigger delay next time it comes back
    reconnectTime = null;
    throw err;
  }
}


async function pollSolarwindsStatus() {
  try {
    const swUrl   = cfg.statusUrl.replace(/\/status$/, '/solarwinds-status');
    const swRes   = await fetch(swUrl);
    const { connected } = await swRes.json();

    // if we've polled before and the status flipped...
    if (lastSwConnected !== null && connected !== lastSwConnected) {
      new Notification({
        title: connected
          ? '🟢 SolarWinds Re-connected'
          : '🔴 SolarWinds Disconnected',
        body: connected
          ? 'The SolarWinds API is back online.'
          : 'Lost connection to SolarWinds API.'
      }).show();
    }
    lastSwConnected = connected;

    // Optionally update your tray‐icon opacity/color here:
    // tray.setImage(nativeImage.createFromPath(
    //   connected ? iconPaths.green : iconPaths.red
    // ));
  } catch (e) {
    logError('SolarWinds poll failed:', e);
  }
}

// ─── Settings Window ───────────────────────────────────────────────────────────
function openSettings() {
  if (settingsWindow) {
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 420,
    height: 350,
    useContentSize: true,
    minWidth: 360,
    minHeight: 350,
    title: 'Network Map Tray Settings',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  settingsWindow.setMenu(null);
  settingsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  settingsWindow.webContents.on('will-navigate', event => event.preventDefault());
  settingsWindow.loadFile(path.join(sourcePath, 'renderer', 'settings.html'));
  settingsWindow.on('closed', () => (settingsWindow = null));
}

// ─── Tray Creation & Click Handling ────────────────────────────────────────────
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: 'Settings…', click: openSettings },
    {
      label: 'Open Map in Browser',
      click: () => shell.openExternal(cfg.openUrl)
    },
    {
      label: updateDownloadInProgress ? 'Downloading Update...' :
        updateCheckInProgress ? 'Checking for Updates...' : 'Check for Updates',
      enabled: isInstalledBuild && process.platform === 'win32' &&
        !updateCheckInProgress && !updateDownloadInProgress,
      click: () => checkForUpdates(true)
    },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      visible: isInstalledBuild && process.platform === 'win32',
      checked: cfg.startAtLogin !== false,
      click: item => {
        cfg.startAtLogin = item.checked;
        saveConfig(cfg);
        app.setLoginItemSettings({ openAtLogin: item.checked });
      }
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]);
}

function createTray() {
  // Start neutral (green)
  tray = new Tray(iconPaths.green);
  tray.setToolTip('Network Map Monitor');

  // Right-click menu stays the same
  tray.setContextMenu(buildTrayMenu());

  // Left-click: fetch live status → build menu entries
  tray.on('click', async () => {
    let sites;
    try {
      // 1) get /status
      const res = await fetch(cfg.statusUrl);
      sites = await res.json();
      // update tray color
      const anyAlarm = sites.some(
        s => s.status === 'red' || s.status === 'yellow'
      );
      updateTrayIcon(anyAlarm ? 'yellow' : 'green');
      updateTrayTooltip(sites);
    } catch (err) {
      logError('Error fetching /status:', err);
      updateTrayIcon('red');
      return tray.popUpContextMenu(
        Menu.buildFromTemplate([
          { label: '🔴 Server: Disconnected', enabled: false },     // ↕️ SERVER STATUS IN MENU ↕️
          { label: 'Quit', click: () => app.quit() }
        ])
      );
    }

    // 2) build alert items with zoom+popup URLs
    const alertItems = sites
      .filter(s => s.status === 'red' || s.status === 'yellow')
      .map(site => {
        // choose emoji (🔕 suffix = notifications muted for this site/device)
        const emoji = site.status === 'red' ? '🔴' : '🟡';
        const muted = site.muted || (site.details || []).some(d => d.mute && !d.alive);
        const focusUrl = siteFocusUrl(site);
        return {
          label: `${emoji} ${site.name}${muted ? ' 🔕' : ''}`,
          click: () => shell.openExternal(focusUrl)
        };
      });

    // 2b) SolarWinds warnings: online sites where SolarWinds reports a device as
    //     not Up but it answers ping. Listed for visibility only; never alerted.
    const warningItems = warningSitesOf(sites).map(site => {
      const devs = warningDevicesOf(site);
      const muted = site.muted || devs.some(d => d.mute);
      const detail = devs.length === 1
        ? `SolarWinds ${devs[0].warning.swStatus || 'not Up'}, ping OK`
        : `${devs.length} devices: SolarWinds not Up, ping OK`;
      const focusUrl = siteFocusUrl(site);
      return {
        label: `⚠️ ${site.name} — ${detail}${muted ? ' 🔕' : ''}`,
        click: () => shell.openExternal(focusUrl)
      };
    });

    if (!alertItems.length) {
      alertItems.push({ label: 'No current alerts', enabled: false });
    }
    if (warningItems.length) {
      warningItems.unshift({ type: 'separator' }, { label: 'Warnings', enabled: false });
    }

    // 3) SERVER STATUS MENU ITEM
    const serverItem = {
      label: lastServerConnected
        ? '🟢 Server: Connected'
        : '🔴 Server: Disconnected',
      enabled: false
    };

    // 4) fetch /solarwinds-status for actual Solarwinds connection
    let swConnected = false;
    try {
      const swUrl = cfg.statusUrl.replace(
        /\/status$/,
        '/solarwinds-status'
      );
      const swRes = await fetch(swUrl);
      const swJson = await swRes.json();
      swConnected = !!swJson.connected;
    } catch (err) {
      logError('Error fetching /solarwinds-status:', err);
    }
    const swItem = {
      label: swConnected
        ? '🟢 Solarwinds: Connected'
        : '🔴 Solarwinds: Disconnected',
      enabled: false
    };

    // Whole-map mute notice (set in the map's admin portal)
    const globalMute = sites.find(s => s.globalMute)?.globalMute;
    const muteItems = globalMute
      ? [{ label: `🔕 Notifications muted ${formatMuteUntil(globalMute)}`, enabled: false }, { type: 'separator' }]
      : [];

    // 4) assemble full menu
    const menuTpl = [
      ...muteItems,
      ...alertItems,
      ...warningItems,
      { type: 'separator' },
      serverItem,   // ↕️ INSERTED HERE ↕️
      swItem,
      {
        label: 'Open Map in Browser',
        click: () => shell.openExternal(cfg.openUrl)
      },
      { label: 'Quit', click: () => app.quit() }
    ];
    tray.popUpContextMenu(Menu.buildFromTemplate(menuTpl));
  });
}

// ─── IPC Handlers ──────────────────────────────────────────────────────────────
function verifySettingsSender(event) {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('Settings can only be accessed from the settings window.');
  }
}

ipcMain.handle('load-config', event => {
  verifySettingsSender(event);
  cfg = loadConfig();
  return cfg;
});

ipcMain.handle('save-config', (event, { host, port, protocol = 'https' }) => {
  verifySettingsSender(event);
  if (!['http', 'https'].includes(protocol) || typeof host !== 'string' ||
      !host.trim() || /[\s/\\@?#]/.test(host.trim()) ||
      !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Enter a valid host, HTTP or HTTPS protocol, and port from 1 to 65535.');
  }
  const connectionUrl = new URL(`${protocol}://${host.trim()}:${Number(port)}/`);
  cfg.openUrl = connectionUrl.href;
  cfg.statusUrl = new URL('status', connectionUrl).href;
  saveConfig(cfg);

  // refresh right‐click menu
  tray.setContextMenu(buildTrayMenu());

  // immediately refresh icon state
  pollStatus().catch(() => {});
  return cfg;
});

// ─── App Lifecycle ─────────────────────────────────────────────────────────────
function refreshTrayMenu() {
  if (tray) tray.setContextMenu(buildTrayMenu());
}

function reportUpdateError(error) {
  logError(`Update failed: ${error.message}`);
  updateDownloadInProgress = false;
  if (manualUpdateRequest) {
    new Notification({
      title: 'Unable to check for updates',
      body: 'Check your internet connection and try again.',
      silent: true
    }).show();
    manualUpdateRequest = false;
  }
  refreshTrayMenu();
}

async function checkForUpdates(manual = false) {
  if (!isInstalledBuild || process.platform !== 'win32' ||
      updateCheckInProgress || updateDownloadInProgress) return;
  updateCheckInProgress = true;
  manualUpdateRequest = manual;
  refreshTrayMenu();
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    reportUpdateError(error);
  } finally {
    updateCheckInProgress = false;
    refreshTrayMenu();
  }
}

function startAutomaticUpdates() {
  if (!isInstalledBuild || process.platform !== 'win32') return;

  autoUpdater.logger = log;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('error', reportUpdateError);
  autoUpdater.on('update-not-available', () => {
    if (manualUpdateRequest) {
      new Notification({
        title: 'Network Map Tray is up to date',
        body: `Version ${app.getVersion()} is the latest version.`,
        silent: true
      }).show();
      manualUpdateRequest = false;
    }
  });
  autoUpdater.on('update-available', () => {
    updateDownloadInProgress = true;
    if (manualUpdateRequest) {
      new Notification({
        title: 'Downloading Network Map Tray update',
        body: 'The app will restart automatically when the download finishes.',
        silent: true
      }).show();
    }
    refreshTrayMenu();
  });
  autoUpdater.on('update-downloaded', () => {
    manualUpdateRequest = false;
    new Notification({
      title: 'Network Map Tray update ready',
      body: 'Restarting in 5 seconds to install the update.',
      silent: true
    }).show();
    setTimeout(() => autoUpdater.quitAndInstall(true, true), 5000);
  });

  checkForUpdates();
  setInterval(() => checkForUpdates(), 6 * 60 * 60 * 1000);
}

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  app.setAppUserModelId('com.rustydahlin.networkmaptray');
  if (isInstalledBuild && process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: cfg.startAtLogin !== false });
  }
  createTray();
  startAutomaticUpdates();
  pollStatus().catch(() => {});
  pollSolarwindsStatus(); 
  setInterval(pollStatus, cfg.pollIntervalMs);
  setInterval(pollSolarwindsStatus, cfg.pollIntervalMs);
});

app.on('window-all-closed', e => {
  // keep tray alive
  e.preventDefault();
});
