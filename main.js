const { app, BrowserWindow, ipcMain, dialog, Menu, session, desktopCapturer, globalShortcut, clipboard, nativeImage, protocol, net, shell } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log');
const fs = require('fs');
const os = require('os');
// main.js
const { getActiveWindowProcessIds, startAudioCapture, stopAudioCapture, setExecutablesRoot } = require('application-loopback');


if (!app.isPackaged) {
    require('dotenv').config({ path: path.join(__dirname, '.env') });
}

const DEFAULT_BACKEND_URL = 'https://bungaacord-backend.bungaa-server.ru';

// Настройка логирования
log.transports.file.level = 'info';
autoUpdater.logger = log;

let mainWindow;
let userUuid = null;
let backendUrl = DEFAULT_BACKEND_URL;
let trustSelfSigned = true;
let loggedIn = false;
let audioCapturePids = [];
let windowScanInterval = null;
let startupUpdateCheck = true;
const guestWindows = new Map();

if (process.platform === 'win32') {
    app.setAppUserModelId(app.name)
}

if (app.isPackaged) {
    setExecutablesRoot(path.resolve(__dirname, "../", "app.asar.unpacked", "node_modules", "application-loopback", "bin"))
}

const APP_SCHEME = 'bungaacord';
const APP_HOST = 'app';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

protocol.registerSchemesAsPrivileged([
    {
        scheme: APP_SCHEME,
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true
        }
    }
]);

function getUiRootPath() {
    return app.isPackaged ? process.resourcesPath : __dirname;
}

function isPathInside(basePath, targetPath) {
    const relative = path.relative(path.resolve(basePath), path.resolve(targetPath));
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function resolveAppProtocolPath(requestUrl) {
    let parsed;
    try {
        parsed = new URL(requestUrl);
    } catch (error) {
        return null;
    }

    if (parsed.protocol !== `${APP_SCHEME}:` || parsed.hostname !== APP_HOST) {
        return null;
    }

    const relativePath = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (!relativePath || relativePath.includes('\0')) {
        return null;
    }

    let basePath;
    let innerPath;
    if (relativePath === 'build' || relativePath.startsWith('build/')) {
        basePath = path.join(__dirname, 'build');
        innerPath = relativePath.slice('build'.length).replace(/^\/+/, '');
    } else if (
        relativePath === 'templates' || relativePath.startsWith('templates/')
        || relativePath === 'static' || relativePath.startsWith('static/')
    ) {
        basePath = getUiRootPath();
        innerPath = relativePath;
    } else {
        return null;
    }

    if (!innerPath) {
        return null;
    }

    const filePath = path.resolve(basePath, innerPath);
    if (!isPathInside(basePath, filePath)) {
        return null;
    }
    return filePath;
}

function appUrl(relativePath, query = {}) {
    const url = new URL(`${APP_ORIGIN}/${String(relativePath).replace(/^\/+/, '')}`);
    for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) {
            url.searchParams.set(key, String(value));
        }
    }
    return url.toString();
}

function registerAppProtocol() {
    protocol.handle(APP_SCHEME, (request) => {
        const filePath = resolveAppProtocolPath(request.url);
        if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return new Response('Not found', { status: 404 });
        }
        return net.fetch(pathToFileURL(filePath).href);
    });
}

function getUserUuidFilePath() {
    return path.join(app.getPath('userData'), 'user_uuid.json');
}

function getSessionFilePath() {
    return path.join(app.getPath('userData'), 'session.json');
}

function normalizeBackendUrl(value) {
    return String(value || '').trim().replace(/\/+$/, '');
}

function isValidBackendUrl(value) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (error) {
        return false;
    }
}

function defaultSession() {
    return {
        backendUrl: DEFAULT_BACKEND_URL,
        uuid: '',
        trustSelfSigned: true,
        loggedIn: false
    };
}

function loadLegacyUserUuid() {
    try {
        const filePath = getUserUuidFilePath();
        if (fs.existsSync(filePath)) {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            return String(data.uuid || '').trim();
        }
    } catch (error) {
        log.error('Ошибка загрузки UUID:', error);
    }
    return '';
}

function loadSession() {
    const session = defaultSession();
    try {
        const filePath = getSessionFilePath();
        if (fs.existsSync(filePath)) {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            session.backendUrl = normalizeBackendUrl(data.backendUrl) || DEFAULT_BACKEND_URL;
            session.uuid = String(data.uuid || '').trim();
            session.trustSelfSigned = data.trustSelfSigned !== false;
            session.loggedIn = Boolean(data.loggedIn && session.uuid && session.backendUrl);
            return session;
        }
    } catch (error) {
        log.error('Ошибка загрузки сессии:', error);
    }

    session.uuid = loadLegacyUserUuid();
    return session;
}

function saveSession(session) {
    try {
        const payload = {
            backendUrl: normalizeBackendUrl(session.backendUrl) || DEFAULT_BACKEND_URL,
            uuid: String(session.uuid || '').trim(),
            trustSelfSigned: session.trustSelfSigned !== false,
            loggedIn: Boolean(session.loggedIn)
        };
        fs.writeFileSync(getSessionFilePath(), JSON.stringify(payload, null, 2));
        if (payload.uuid) {
            fs.writeFileSync(getUserUuidFilePath(), JSON.stringify({ uuid: payload.uuid }, null, 2));
        }
        log.info(`Сессия сохранена: ${payload.backendUrl} / ${payload.uuid || '-'} / loggedIn=${payload.loggedIn}`);
        return payload;
    } catch (error) {
        log.error('Ошибка сохранения сессии:', error);
        return session;
    }
}

function configureCertificateVerification(ses) {
    if (!ses) {
        return;
    }
    ses.setCertificateVerifyProc((request, callback) => {
        callback(trustSelfSigned ? 0 : -3);
    });
}

function applySession(sessionState) {
    backendUrl = normalizeBackendUrl(sessionState.backendUrl) || DEFAULT_BACKEND_URL;
    userUuid = String(sessionState.uuid || '').trim() || null;
    trustSelfSigned = sessionState.trustSelfSigned !== false;
    loggedIn = Boolean(sessionState.loggedIn && userUuid && backendUrl);
    configureCertificateVerification(session.defaultSession);
}

function persistDraft(nextBackendUrl, nextUuid, nextTrustSelfSigned) {
    const session = saveSession({
        backendUrl: nextBackendUrl,
        uuid: nextUuid,
        trustSelfSigned: nextTrustSelfSigned,
        loggedIn: false
    });
    applySession({ ...session, loggedIn: false });
    return session;
}

async function validateLogin(nextBackendUrl, nextUuid) {
    const response = await net.fetch(`${nextBackendUrl}/api/user?user=${encodeURIComponent(nextUuid)}`);
    let data = null;
    try {
        data = await response.json();
    } catch (error) {
        throw new Error('Сервер вернул некорректный ответ');
    }
    if (!response.ok || !data || data.status !== 'ok') {
        throw new Error((data && data.error) || 'Не удалось войти');
    }
    return data.user;
}

function showLoginPage() {
    if (!mainWindow || mainWindow.isDestroyed()) {
        return;
    }
    closeGuestWindows();
    loggedIn = false;
    mainWindow.loadURL(appUrl('build/login.html'));
}

function showChatPage() {
    if (!mainWindow || mainWindow.isDestroyed() || !userUuid) {
        return;
    }
    mainWindow.loadURL(appUrl('templates/index.html', { user: userUuid }));
}

async function createWindow() {
    applySession(loadSession());

    // Создание окна браузера
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        minWidth: 800,
        minHeight: 600,
        icon: path.join(__dirname, 'build', 'icon.ico'),
        title: 'BungaaCord Desktop',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            enableRemoteModule: false,
            preload: path.join(__dirname, 'preload.js')
        },
        show: false, // Скрыть окно до полной загрузки
        frame: true, // Показать стандартную рамку окна
        titleBarStyle: 'default',
        backgroundColor: '#2c2f33'
    });
    
    if (loggedIn) {
        mainWindow.loadURL(appUrl('templates/index.html', { user: userUuid }));
    } else {
        mainWindow.loadURL(appUrl('build/login.html'));
    }

    // Показать окно после полной загрузки
    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
        emitMainWindowState();
    });

    if (process.env.DEV_MODE) {
        mainWindow.webContents.toggleDevTools();
    }

    // Обработка ошибок загрузки
    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        if (errorCode === -3) {
            return;
        }
        console.error('Ошибка загрузки страницы:', errorDescription);
        // Показываем страницу с ошибкой, передавая параметры
        const errorParams = new URLSearchParams({
            error: errorDescription,
            server: validatedURL,
            user: userUuid
        });
        mainWindow.loadURL(appUrl('build/error.html', {
            error: errorDescription,
            server: validatedURL,
            user: userUuid
        }));
    });

    attachWindowOpenHandler(mainWindow);

    // Обработка закрытия окна
    mainWindow.on('closed', () => {
        mainWindow = null;
        closeGuestWindows();
    });
    ['focus', 'blur', 'minimize', 'restore', 'show', 'hide'].forEach((eventName) => {
        mainWindow.on(eventName, emitMainWindowState);
    });

    // Создание меню
    createMenu();
}

function getMainWindowState() {
    const open = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
    return {
        open,
        focused: Boolean(open && mainWindow.isFocused()),
    };
}

function emitMainWindowState() {
    if (!mainWindow || mainWindow.isDestroyed()) {
        return;
    }
    mainWindow.webContents.send('window-state', getMainWindowState());
}

function getWindowFromEvent(event) {
    return BrowserWindow.fromWebContents(event.sender) || mainWindow;
}

function getFocusedAppWindow() {
    return BrowserWindow.getFocusedWindow() || mainWindow;
}

function closeGuestWindows() {
    for (const guestWindow of guestWindows.values()) {
        if (guestWindow && !guestWindow.isDestroyed()) {
            guestWindow.close();
        }
    }
    guestWindows.clear();
}

function attachWindowOpenHandler(win) {
    win.webContents.setWindowOpenHandler(({ url }) => {
        try {
            const parsed = new URL(url);
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                shell.openExternal(parsed.href).catch(error => log.error('Ошибка открытия ссылки:', error));
                return { action: 'deny' };
            }
            const targetUuid = parsed.searchParams.get('user');
            if (targetUuid && parsed.protocol === APP_SCHEME + ':' && parsed.host === APP_HOST && parsed.pathname === '/templates/index.html') {
                openUserWindow(targetUuid);
            }
        } catch (error) {
            log.error('Не удалось открыть дополнительное окно:', error);
        }
        return { action: 'deny' };
    });
}

function openUserWindow(targetUuid) {
    const uuid = String(targetUuid || '').trim();
    if (!uuid) {
        return false;
    }

    const existing = guestWindows.get(uuid);
    if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized()) {
            existing.restore();
        }
        existing.focus();
        return true;
    }

    const guestWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        minWidth: 800,
        minHeight: 600,
        icon: path.join(__dirname, 'build', 'icon.ico'),
        title: 'BungaaCord Desktop',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            enableRemoteModule: false,
            preload: path.join(__dirname, 'preload.js'),
            // Отдельная сессия: localStorage гостя не пересекается с настройками админа
            partition: `guest-${uuid}`
        },
        show: false,
        frame: true,
        titleBarStyle: 'default',
        backgroundColor: '#2c2f33'
    });

    configureCertificateVerification(guestWindow.webContents.session);
    guestWindow.loadURL(appUrl('templates/index.html', { user: uuid }));

    if (mainWindow && !mainWindow.isDestroyed()) {
        const [mainX, mainY] = mainWindow.getPosition();
        guestWindow.setPosition(mainX + 40, mainY + 40);
    }

    guestWindow.once('ready-to-show', () => {
        guestWindow.show();
    });

    attachWindowOpenHandler(guestWindow);

    guestWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        if (errorCode === -3) {
            return;
        }
        console.error('Ошибка загрузки страницы:', errorDescription);
        guestWindow.loadURL(appUrl('build/error.html', {
            error: errorDescription,
            server: validatedURL,
            user: uuid
        }));
    });

    guestWindow.on('closed', () => {
        if (guestWindows.get(uuid) === guestWindow) {
            guestWindows.delete(uuid);
        }
    });

    guestWindows.set(uuid, guestWindow);
    return true;
}

function openChatPage() {
    if (!mainWindow || !loggedIn || !userUuid) return;

    if (mainWindow.webContents.getURL().startsWith(appUrl('templates/index.html') + '?')) {
        mainWindow.webContents.send('admin-panel', false);
        return;
    }
    mainWindow.loadURL(appUrl('templates/index.html', { user: userUuid }));
}

function openAdminPanel() {
    if (!mainWindow || !loggedIn || !userUuid) {
        return;
    }

    mainWindow.webContents.send('admin-panel', true);
}

async function logout() {
    saveSession({
        backendUrl,
        uuid: userUuid || '',
        trustSelfSigned,
        loggedIn: false
    });
    applySession({
        backendUrl,
        uuid: userUuid || '',
        trustSelfSigned,
        loggedIn: false
    });
    showLoginPage();
}

function createMenu() {
    const template = [
        {
            label: 'Файл',
            submenu: [
                {
                    label: 'Перезапустить',
                    accelerator: 'CmdOrCtrl+R',
                    click: () => {
                        const win = getFocusedAppWindow();
                        if (win) {
                            win.reload();
                        }
                    }
                },
                {
                    type: 'separator'
                },
                {
                    label: 'Выйти из аккаунта',
                    click: async () => {
                        if (loggedIn) {
                            await logout();
                        }
                    }
                },
                {
                    type: 'separator'
                },
                {
                    label: 'Закрыть',
                    accelerator: process.platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Q',
                    click: () => {
                        app.quit();
                    }
                }
            ]
        },
        {
            label: 'Вид',
            submenu: [
                {
                    label: 'Перезагрузить',
                    accelerator: 'F5',
                    click: () => {
                        const win = getFocusedAppWindow();
                        if (win) {
                            win.reload();
                        }
                    }
                },
                {
                    type: 'separator'
                },
                {
                    label: 'Полноэкранный режим',
                    accelerator: process.platform === 'darwin' ? 'Ctrl+Cmd+F' : 'F11',
                    click: () => {
                        const win = getFocusedAppWindow();
                        if (win) {
                            win.setFullScreen(!win.isFullScreen());
                        }
                    }
                },
                {
                    label: 'Режим разработчика',
                    accelerator: process.platform === 'darwin' ? 'Alt+Cmd+I' : 'Ctrl+Shift+I',
                    click: () => {
                        const win = getFocusedAppWindow();
                        if (win) {
                            win.webContents.toggleDevTools();
                        }
                    }
                },
                {
                    type: 'separator'
                },
                {
                    label: 'Админ-панель',
                    click: () => {
                        openAdminPanel();
                    }
                },
                {
                    label: 'Вернуться в чат',
                    click: () => {
                        openChatPage();
                    }
                }
            ]
        },
        {
            label: 'Справка',
            submenu: [
                {
                    label: 'О приложении',
                    click: () => {
                        dialog.showMessageBox(mainWindow, {
                            type: 'info',
                            title: 'О BungaaCord Desktop',
                            message: 'BungaaCord Desktop',
                            detail: `Версия: ${app.getVersion()}\n\nДесктопный клиент для голосового чата BungaaCord`
                        });
                    }
                },
                {
                    label: 'Проверить обновления',
                    click: () => {
                        checkForUpdates();
                    }
                }
            ]
        }
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
}

// IPC обработчики
ipcMain.on('get-app-version', (event) => {
    event.reply('get-app-version', app.getVersion());
});

ipcMain.on('get-user-uuid', (event) => {
    event.reply('get-user-uuid', userUuid);
});

ipcMain.on('get-backend-url', (event) => {
    event.returnValue = backendUrl || DEFAULT_BACKEND_URL;
});

ipcMain.handle('get-login-draft', async () => {
    const session = loadSession();
    return {
        backendUrl: session.backendUrl || DEFAULT_BACKEND_URL,
        uuid: session.uuid || '',
        trustSelfSigned: session.trustSelfSigned !== false
    };
});

ipcMain.handle('login', async (event, payload = {}) => {
    const nextBackendUrl = normalizeBackendUrl(payload.backendUrl);
    const nextUuid = String(payload.uuid || '').trim();
    const nextTrustSelfSigned = payload.trustSelfSigned !== false;

    if (!nextBackendUrl || !isValidBackendUrl(nextBackendUrl)) {
        return { ok: false, error: 'Укажите корректный адрес сервера' };
    }
    if (!nextUuid) {
        return { ok: false, error: 'Укажите UUID пользователя' };
    }

    persistDraft(nextBackendUrl, nextUuid, nextTrustSelfSigned);

    try {
        await validateLogin(nextBackendUrl, nextUuid);
        const session = saveSession({
            backendUrl: nextBackendUrl,
            uuid: nextUuid,
            trustSelfSigned: nextTrustSelfSigned,
            loggedIn: true
        });
        applySession(session);
        showChatPage();
        return { ok: true };
    } catch (error) {
        log.error('Ошибка входа:', error);
        return { ok: false, error: error.message || 'Не удалось войти' };
    }
});

ipcMain.handle('logout', async () => {
    await logout();
    return true;
});

ipcMain.handle('get-window-state', async () => getMainWindowState());

ipcMain.handle('copy-image-png', async (event, bytes) => {
    const image = nativeImage.createFromBuffer(Buffer.from(bytes));
    if (image.isEmpty()) {
        throw new Error('Не удалось подготовить картинку');
    }
    clipboard.writeImage(image);
    return true;
});

ipcMain.handle('open-user-window', async (event, uuid) => {
    return openUserWindow(uuid);
});

ipcMain.on('show-message-box', async (event, options) => {
    const result = await dialog.showMessageBox(getWindowFromEvent(event), options);
    event.reply('show-message-box-result', result);
});

ipcMain.on('show-error-dialog', async (event, title, content) => {
    const result = await dialog.showMessageBox(getWindowFromEvent(event), {
        type: 'error',
        title: title,
        message: title,
        detail: content
    });
    event.reply('show-error-dialog-result', result);
});

function checkForUpdates() {
    autoUpdater.checkForUpdatesAndNotify();
}

autoUpdater.on('checking-for-update', () => {
    console.log('Проверка обновлений...');
});

autoUpdater.on('update-available', (info) => {
    console.log('Доступно обновление:', info.version);
    dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Доступно обновление',
        message: 'Доступно обновление BungaaCord Desktop',
        detail: `Версия ${info.version} доступна для загрузки. Приложение будет обновлено автоматически.`,
        buttons: ['OK']
    });
});

autoUpdater.on('update-not-available', (info) => {
    console.log('Обновления не доступны');
    if (!startupUpdateCheck) {
        dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: 'Обновления не найдены',
            message: 'У вас установлена последняя версия приложения',
            buttons: ['OK']
        });
    } else {
        startupUpdateCheck = false;
    }
});

autoUpdater.on('error', (err) => {
    console.error('Ошибка обновления:', err);
    dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: 'Ошибка обновления',
        message: 'Произошла ошибка при проверке обновлений',
        detail: err.toString(),
        buttons: ['OK']
    });
});

autoUpdater.on('download-progress', (progressObj) => {
    let log_message = "Скачивание обновления: " + progressObj.percent + "%";
    console.log(log_message);
    if (mainWindow) {
        mainWindow.setProgressBar(progressObj.percent / 100); // Expects 0.0 to 1.0
    }
});

autoUpdater.on('update-downloaded', (info) => {
    console.log('Обновление скачано');
    if (mainWindow) {
        mainWindow.setProgressBar(-1); // Removes progress bar
    }
    dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Обновление готово',
        message: 'Обновление BungaaCord Desktop готово к установке',
        detail: 'Приложение будет перезапущено для установки обновления.',
        buttons: ['Обновить сейчас', 'Позже']
    }).then((result) => {
        if (result.response === 0) {
            setImmediate(() => {
                app.removeAllListeners('window-all-closed');
                if (mainWindow) {
                    mainWindow.close();

                    setTimeout(() => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.destroy();
                        }
                    }, 500);
                }
                autoUpdater.quitAndInstall(false, true);   // isSilent=false, forceRunAfter=true
            })
        }
    });
});


ipcMain.handle('get-screen-sources', async (event) => {
    const sources = await desktopCapturer.getSources({
        types: ['window', 'screen'],
        thumbnailSize: { width: 320, height: 180 } // Уменьшаем размер для ускорения
    });
    
    return sources
});

ipcMain.handle('start-audio-capture', async (event, target_handle) => {
    try {
        const target_pids = [];
        // Останавливаем предыдущие захваты и сканирование
        stopAllAudioCaptures();

        const windows = await getActiveWindowProcessIds();
        // System Audio
        if (!target_handle) {
            const render_window_pid = process.pid.toString();
            // add all except app window
            windows.forEach((win) => {
                if (win.processId !== render_window_pid) {
                    target_pids.push(win.processId);
                    console.log(`${win.processId} - ${win.title}`);
                }
            });
        // Specific window
        } else {
            for (const win of windows) {
                if (win.hwnd === target_handle) {
                    target_pids.push(win.processId);
                    console.log(`${win.processId} - ${win.title}`);
                    break;
                }
            }
        }

        for (const pid of target_pids) {
            try {
                if (!audioCapturePids.includes(pid)) {
                    const capturePid = startAudioCapture(pid, {
                        onData: (chunk) => {
                            // Отправляем данные в рендер-процесс
                            if (event.sender) {
                                event.sender.send('audio-data', {
                                    pid: pid,
                                    data: Array.from(chunk), // Преобразуем Uint8Array в массив для сериализации
                                    timestamp: Date.now()
                                });
                            }
                        },
                        onError: (error) => {
                            console.error(`Ошибка аудио захвата для PID ${pid}:`, error);
                            if (event.sender) {
                                event.sender.send('audio-error', {
                                    pid: pid,
                                    error: error.message
                                });
                            }
                        }
                    });
                    if (capturePid) {
                        audioCapturePids.push(capturePid)
                    }
                    console.log(`Аудио захват запущен для PID: ${pid}`)
                }
            } catch (error) {
                console.error(`Не удалось запустить аудио захват для PID ${pid}:`, error);
            }
        };
        // Если target_handle не указан, запускаем сканирование новых окон
        if (!target_handle) {
            scanForNewWindows();
            console.log('Запущено сканирование новых окон');
        }

        return {
            success: true,
            message: `Аудио захват запущен для ${audioCapturePids.length} процессов`,
            successfulPids: audioCapturePids,
            failedPids: target_pids.filter(pid => !audioCapturePids.includes(pid))
        };
    } catch (error) {
        console.error('Ошибка при получении аудио источников:', error);
        return {
            success: false,
            error: error.message,
            successfulPids: [],
            // failedPids: target_pids
        };
    }
});

// Функция для сканирования новых окон
function scanForNewWindows() {
    if (windowScanInterval) {
        clearInterval(windowScanInterval);
        windowScanInterval = null;
    }

    const scan = async () => {
        try {
            const windows = await getActiveWindowProcessIds();
            const render_window_pid = process.pid.toString();
            
            for (const win of windows) {
                // Пропускаем текущее окно приложения и уже записываемые окна
                if (win.processId === render_window_pid || audioCapturePids.includes(win.processId)) {
                    continue;
                }
                
                // Если нашли новое окно, начинаем запись
                console.log(`Найдено новое окно: ${win.processId} - ${win.title}`);
                try {
                    const capturePid = startAudioCapture(win.processId, {
                        onData: (chunk) => {
                            // Отправляем данные в рендер-процесс
                            if (BrowserWindow.getAllWindows().length > 0) {
                                BrowserWindow.getAllWindows()[0].webContents.send('audio-data', {
                                    pid: win.processId,
                                    data: Array.from(chunk),
                                    timestamp: Date.now()
                                });
                            }
                        },
                        onError: (error) => {
                            console.error(`Ошибка аудио захвата для PID ${win.processId}:`, error);
                            if (BrowserWindow.getAllWindows().length > 0) {
                                BrowserWindow.getAllWindows()[0].webContents.send('audio-error', {
                                    pid: win.processId,
                                    error: error.message
                                });
                            }
                        }
                    });
                    
                    if (capturePid) {
                        audioCapturePids.push(capturePid);
                        console.log(`Аудио захват запущен для нового окна PID: ${win.processId}`);
                    }
                } catch (error) {
                    console.error(`Не удалось запустить аудио захват для нового окна PID ${win.processId}:`, error);
                }
            }
        } catch (error) {
            console.error('Ошибка при сканировании новых окон:', error);
        }
    };

    // Запускаем сканирование немедленно и затем каждые 2 секунды
    scan();
    windowScanInterval = setInterval(scan, 2000);
}

// Функция для остановки сканирования новых окон
function stopWindowScan() {
    if (windowScanInterval) {
        clearInterval(windowScanInterval);
        windowScanInterval = null;
        console.log('Сканирование новых окон остановлено');
    }
}

// Функция для полной очистки всех аудио захватов и остановки сканирования
function stopAllAudioCaptures() {
    stopWindowScan();
    console.log('Полная остановка всех аудио захватов...');
    Object.values(audioCapturePids).forEach(capturePID => {
        stopAudioCapture(capturePID);
    });
    audioCapturePids = [];
}

// Обработчик для остановки аудио захвата
ipcMain.handle('stop-audio-capture', async (event) => {
    try {
        console.log('Остановка аудио захвата...');
        const stoppedPids = [...audioCapturePids]; // Сохраняем копию для ответа до очистки
        stopAllAudioCaptures();
        
        return {
            success: true,
            message: `Аудио захват остановлен для ${stoppedPids.length} процессов`,
            stoppedPids: stoppedPids
        };
        
    } catch (error) {
        console.error('Ошибка при остановке аудио захвата:', error);
        return {
            success: false,
            error: error.message,
            stoppedPids: []
        };
    }
});


// События приложения
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
    if (trustSelfSigned) {
        event.preventDefault();
        callback(true);
        return;
    }
    callback(false);
});

app.whenReady().then(async () => {
    registerAppProtocol();
    await createWindow();
    registerGlobalShortcuts();
    checkForUpdates();

    app.on('activate', async () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            await createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('before-quit', () => {
    // Здесь можно добавить очистку ресурсов
});


// Настройка горячих клавиш
function registerGlobalShortcuts() {
    // PageDown - переключение кнопки микрофона
    globalShortcut.register('PageDown', () => {
        console.log('Нажата PageDown - переключение микрофона');
        const win = getFocusedAppWindow();
        if (win) {
            win.webContents.executeJavaScript('switchMuteButton();');
        }
    });

    // PageUp - переключение кнопки заглушки звука
    globalShortcut.register('PageUp', () => {
        console.log('Нажата PageUp - переключение заглушки звука');
        const win = getFocusedAppWindow();
        if (win) {
            win.webContents.executeJavaScript('switchMuteAllButton();');
        }
    });

    console.log('Глобальные горячие клавиши зарегистрированы');
}

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

// Обработка неожиданных ошибок
process.on('uncaughtException', (error) => {
    console.error('Необработанная ошибка:', error);
    log.error('Необработанная ошибка:', error);
    
    if (mainWindow) {
        dialog.showErrorBox('Критическая ошибка', 'Произошла критическая ошибка. Приложение будет перезапущено.');
        app.relaunch();
        app.exit(1);
    }
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Необработанный Promise отклонение:', reason);
    log.error('Необработанный Promise отклонение:', reason);
});