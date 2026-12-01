/*
 * Isolated bridge for the floating approval card document.
 * Mirrors lib/preload-update-dialog.cjs: one tiny surface, no Node, no network.
 */
const electron = require("electron");

const CHANNELS = {
  status: "dsh-approval-card:status",
  changed: "dsh-approval-card:changed",
  respond: "dsh-approval-card:respond",
  resize: "dsh-approval-card:resize",
  dismiss: "dsh-approval-card:dismiss",
  pointer: "dsh-approval-card:pointer"
};

const api = {
  status: () => electron.ipcRenderer.invoke(CHANNELS.status),
  respond: (revision, key, action) => electron.ipcRenderer.invoke(CHANNELS.respond, revision, key, action),
  resize: (revision, height) => electron.ipcRenderer.send(CHANNELS.resize, revision, height),
  dismiss: (revision, key) => electron.ipcRenderer.invoke(CHANNELS.dismiss, revision, key),
  /**
   * The window is click-through by default so the transparent gutter never eats a click meant for
   * the window below. The document reports whether the pointer sits on a card, and the main
   * process flips mouse-ignore accordingly.
   */
  pointer: (inside) => electron.ipcRenderer.send(CHANNELS.pointer, inside === true),
  subscribe(listener) {
    const receive = (_event, view) => listener(view);
    electron.ipcRenderer.on(CHANNELS.changed, receive);
    return () => electron.ipcRenderer.removeListener(CHANNELS.changed, receive);
  }
};

if (location.protocol === "dsh-app:" && location.hostname === "shell" && location.pathname === "/approval-card.html") electron.contextBridge.exposeInMainWorld("dshApprovalCard", api);
