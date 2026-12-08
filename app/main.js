// LiveInsert desktop app: runs the server inside the app and opens the control panel in a window.
'use strict';
const { app, BrowserWindow, Menu, clipboard, dialog, shell, powerSaveBlocker } = require('electron');
const path = require('node:path');
const { createServer, lanAddresses } = require('../server');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;
let srv = null;
let port = 8080;
let quitting = false;
const dataDir = () => path.join(app.getPath('userData'), 'data');
const outputLink = (id = 'out-1') => `http://${lanAddresses()[0] || 'localhost'}:${port}/output?id=${id}`;

function openOutputPreview() {
  const w = new BrowserWindow({ width: 960, height: 540, title: 'LiveInsert Output (ทดสอบ)', backgroundColor: '#2a2c30', autoHideMenuBar: true });
  w.loadURL(`http://localhost:${port}/output?id=preview&checker`);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const liveMenu = {
    label: 'LiveInsert',
    submenu: [
      { label: 'คัดลอกลิงก์ Output สำหรับ OBS / vMix', accelerator: 'CmdOrCtrl+Shift+C', click: () => clipboard.writeText(outputLink()) },
      { label: 'คัดลอกลิงก์ Output 2 (จอ LED)', click: () => clipboard.writeText(outputLink('out-2')) },
      { label: 'เปิดหน้า Output เพื่อทดสอบ', click: openOutputPreview },
      { label: 'เปิดแผงควบคุมในเบราว์เซอร์', click: () => shell.openExternal(`http://localhost:${port}/`) },
      { type: 'separator' },
      { label: 'เปิดโฟลเดอร์ข้อมูล (สำรองข้อมูล)', click: () => shell.openPath(dataDir()) },
      { type: 'separator' },
      { label: 'ออกจากโปรแกรม', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
    ],
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    liveMenu, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600,
    title: 'LiveInsert', backgroundColor: '#0d0e10', show: false,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.loadURL(`http://localhost:${port}/`);
  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', (e) => e.preventDefault());
  win.setTitle(`LiveInsert — Output: ${outputLink()}`);
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => {
    if (quitting) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning', buttons: ['ปิดโปรแกรม', 'ยกเลิก'], defaultId: 1, cancelId: 1,
      message: 'ปิดโปรแกรมแล้ว ภาพใน OBS / vMix จะหยุดอัปเดต',
      detail: 'หน้า Output จะค้างภาพล่าสุดไว้ และกลับมาทำงานเองเมื่อเปิดโปรแกรมใหม่',
    });
    if (choice === 1) e.preventDefault(); else quitting = true;
  });
  win.on('closed', () => { win = null; });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(async () => {
  try {
    srv = createServer({ dataDir: dataDir(), publicDir: path.join(__dirname, '..', 'public'), pin: process.env.PIN || '' });
    port = await srv.listen(Number(process.env.PORT || 8080));
  } catch (err) {
    dialog.showErrorBox('LiveInsert เปิดเซิร์ฟเวอร์ไม่ได้', String(err && err.message || err));
    app.exit(1);
    return;
  }
  powerSaveBlocker.start('prevent-app-suspension'); // keep the server responsive in the background
  buildMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});

// Quitting (menu, Cmd+Q) goes through the same "are you sure" question as closing the window.
app.on('before-quit', (e) => {
  if (quitting || !win) { quitting = true; return; }
  e.preventDefault();
  win.close();
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', (e) => {
  if (!srv) return;
  e.preventDefault();
  const s = srv; srv = null;
  s.close().finally(() => app.quit());
});
