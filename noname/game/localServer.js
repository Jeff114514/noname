import { createServerCore } from "../../packages/server/src/server/core.js";
const localServer = {
  /** @type {"off"|"starting"|"on"|"error"} */
  state: "off",
  port: 8082,
  ip: "",
  error: "",
  /** 大厅断线后自动重连的目标地址（开服成功后由 UI 设置，onclose 消费） */
  pendingReconnect: null,
  /** @type {ReturnType<typeof createServerCore> | null} */
  core: null,
  _handlers: null,
  _conns: /* @__PURE__ */ new Map(),
  /**
   * 仅在 Capacitor 原生平台且存在 LocalServer 插件时可用
   */
  isAvailable() {
    try {
      return typeof window !== "undefined" && !!window.Capacitor?.isNativePlatform?.() && !!window.Capacitor?.Plugins?.LocalServer;
    } catch {
      return false;
    }
  },
  /**
   * 开服（幂等）。
   * @param {number} [port]
   * @returns {Promise<{ok: boolean, port: number, ip: string}>}
   */
  async start(port = 8082) {
    if (this.state === "on") {
      return { ok: true, alreadyRunning: true, port: this.port, ip: this.ip };
    }
    this.state = "starting";
    const plugin = window.Capacitor.Plugins.LocalServer;
    try {
      const result = await plugin.start({ port });
      this.port = result.port || port;
      this.ip = result.ip || "";
      this.attachCore();
      this.state = "on";
      this.error = "";
      return result;
    } catch (e) {
      this.state = "error";
      this.error = e?.message || String(e);
      throw e;
    }
  },
  /**
   * 检测并恢复残留的原生服务器。
   *
   * WebView reload（例如退出房间 → game.reload()）后 JS 层状态全部重建，
   * 但原生 Java-WebSocket 服务器仍存活。此时连接握手能成功、却没有任何
   * 核心逻辑应答，表现为"进不来"。本方法检测到残留服务器后重新挂载 core
   * 与事件监听，恢复开服状态。
   * @returns {Promise<{running: boolean, port: number, ip: string}>}
   */
  async sync() {
    const plugin = window.Capacitor?.Plugins?.LocalServer;
    if (!plugin || !this.isAvailable()) return { running: false, port: 0, ip: "" };
    try {
      const status = await plugin.status();
      if (!status?.running) return { running: false, port: 0, ip: "" };
      this.port = status.port || this.port;
      this.ip = status.ip || this.ip;
      if (this.state !== "on" || !this.core) {
        this.attachCore();
        this.state = "on";
        this.error = "";
      }
      return { running: true, port: this.port, ip: this.ip };
    } catch (e) {
      this.error = e?.message || String(e);
      return { running: false, port: 0, ip: "" };
    }
  },
  /**
   * 停服：先断开所有连接（含本机），再停原生服务。
   */
  async stop() {
    const plugin = window.Capacitor?.Plugins?.LocalServer;
    try {
      if (this.core) {
        this.core.stop();
        this.core = null;
      }
      this._conns.clear();
      if (plugin) await plugin.stop();
    } finally {
      this.state = "off";
      this.port = 8082;
      this.ip = "";
      this.error = "";
    }
  },
  /**
   * 注册原生事件监听（幂等）并创建核心逻辑实例。
   */
  attachCore() {
    const plugin = window.Capacitor.Plugins.LocalServer;
    if (!this._handlers) {
      this._handlers = {
        connOpen: (data) => this._handleConnection(data.wsid || "", data.ip || ""),
        connMessage: (data) => this._handleMessage(data.wsid || "", data.raw || ""),
        connClose: (data) => this._handleClose(data.wsid || "", data.code, data.reason || "")
      };
      for (const [event, handler] of Object.entries(this._handlers)) {
        plugin.addListener(event, handler);
      }
    }
    if (!this.core) {
      this.core = createServerCore({
        storage: {
          // 房间配置云同步在手机端落到 localStorage（无文件系统依赖）
          read: () => {
            try {
              return localStorage.getItem("noname.roomConfigs.shared");
            } catch {
              return null;
            }
          },
          write: (data) => {
            try {
              localStorage.setItem("noname.roomConfigs.shared", data);
            } catch {
            }
          }
        }
      });
    }
  },
  _handleConnection(wsid, ip) {
    if (!this.core) return;
    const conn = {
      wsid,
      nickname: "",
      avatar: "",
      clientIp: ip,
      send: (raw) => {
        this._nativeSend(wsid, raw);
      },
      close: (code, reason) => {
        this._nativeClose(wsid, code, reason);
      }
    };
    this._conns.set(wsid, conn);
    this.core.handleConnection(conn, ip);
  },
  _handleMessage(wsid, raw) {
    const conn = this._conns.get(wsid);
    if (conn?.onMessage) conn.onMessage(raw);
  },
  _handleClose(wsid, code, reason) {
    const conn = this._conns.get(wsid);
    this._conns.delete(wsid);
    if (conn?.onClose) conn.onClose(code, reason);
  },
  _nativeSend(wsid, raw) {
    try {
      window.Capacitor.Plugins.LocalServer.send({ wsid, raw });
    } catch {
    }
  },
  _nativeClose(wsid, code, reason) {
    try {
      window.Capacitor.Plugins.LocalServer.closeConn({ wsid, code, reason });
    } catch {
    }
  }
};
export {
  localServer
};
