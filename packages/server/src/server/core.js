const noopStorage = {
  read() {
    return null;
  },
  write() {
  }
};
function createServerCore(options = {}) {
  const storage = options.storage ?? noopStorage;
  const clients = /* @__PURE__ */ new Map();
  const rooms = /* @__PURE__ */ new Map();
  const events = [];
  const bannedKeys = /* @__PURE__ */ new Set();
  const bannedIps = /* @__PURE__ */ new Set();
  const bannedKeyWords = [];
  const MAX_CONFIGS = 50;
  function loadConfigs() {
    try {
      const data = storage.read();
      if (data) return JSON.parse(data);
    } catch (e) {
      console.error("Load configs error:", e);
    }
    return [];
  }
  function saveConfigs(configs) {
    try {
      storage.write(JSON.stringify(configs, null, 2));
    } catch (e) {
      console.error("Save configs error:", e);
    }
  }
  const clearClientTimers = (client) => {
    clearTimeout(client.keyCheck);
    clearInterval(client.heartbeat);
  };
  const util = {
    nickname(str) {
      return typeof str === "string" ? str.slice(0, 12) : "无名玩家";
    },
    isBanned(str) {
      return bannedKeyWords.some((k) => str.includes(k));
    },
    sendl(client, ...args) {
      try {
        client.send(JSON.stringify(args));
      } catch (e) {
        console.error("[ol] send fail:", e);
        client.close();
      }
    },
    newId() {
      return Math.floor(1e9 + Math.random() * 9e9).toString();
    },
    buildRoomList() {
      const roomList = [];
      const clientCount = /* @__PURE__ */ new Map();
      rooms.forEach((room, key) => clientCount.set(key, 0));
      clients.forEach((c) => {
        if (c.room && !c.servermode) {
          const key = c.room.key;
          clientCount.set(key, (clientCount.get(key) || 0) + 1);
        }
      });
      rooms.forEach((room, key) => {
        const count = clientCount.get(key) || 0;
        if (room.servermode) {
          roomList.push("server");
        } else if (room.owner && room.config) {
          if (count === 0) {
            util.sendl(room.owner, "reloadroom");
          }
          roomList.push([room.owner.nickname, room.owner.avatar, room.config, count, room.key]);
        }
      });
      return roomList;
    },
    buildClientList() {
      const out = [];
      clients.forEach((c) => {
        out.push([c.nickname, c.avatar, !c.room, c.status, c.wsid, c.onlineKey]);
      });
      return out;
    },
    updateRooms() {
      const roomList = util.buildRoomList();
      const clientList = util.buildClientList();
      clients.forEach((c) => {
        if (!c.room) util.sendl(c, "updaterooms", roomList, clientList);
      });
    },
    updateClients() {
      const list = util.buildClientList();
      clients.forEach((c) => {
        if (!c.room) util.sendl(c, "updateclients", list);
      });
    },
    checkEvents() {
      const now = Date.now();
      for (let i = 0; i < events.length; i++) {
        if (events[i].utc <= now) {
          events.splice(i--, 1);
        }
      }
      return events;
    },
    updateEvents() {
      util.checkEvents();
      clients.forEach((c) => {
        if (!c.room) util.sendl(c, "updateevents", events);
      });
    },
    broadcastRoomConfigsUpdate(excludeClient) {
      clients.forEach((c) => {
        if (c !== excludeClient) {
          util.sendl(c, "roomConfigsUpdated");
        }
      });
    }
  };
  const handlers = {
    create(client, key, nickname, avatar, config, mode) {
      if (client.onlineKey !== key) return;
      client.nickname = util.nickname(nickname);
      client.avatar = avatar;
      const room = { key, owner: client };
      rooms.set(key, room);
      client.room = room;
      delete client.status;
      util.sendl(client, "createroom", key);
      util.updateRooms();
    },
    enter(client, key, nickname, avatar) {
      const room = rooms.get(key);
      if (!room) return util.sendl(client, "enterroomfailed");
      client.nickname = util.nickname(nickname);
      client.avatar = avatar;
      client.room = room;
      delete client.status;
      if (!room.owner) return util.sendl(client, "enterroomfailed");
      if (!room.config || room.config.gameStarted && (!room.config.observe || !room.config.observeReady)) {
        return util.sendl(client, "enterroomfailed");
      }
      client.owner = room.owner;
      util.sendl(room.owner, "onconnection", client.wsid);
      util.updateRooms();
    },
    changeAvatar(client, nickname, avatar) {
      client.nickname = util.nickname(nickname);
      client.avatar = avatar;
      util.updateClients();
    },
    key(client, id) {
      if (!id || typeof id !== "object") {
        util.sendl(client, "denied", "key");
        return client.close();
      }
      if (bannedKeys.has(id[0])) {
        bannedIps.add(client.clientIp);
        return client.close();
      }
      client.onlineKey = id[0];
      clearTimeout(client.keyCheck);
    },
    events(client, cfg, id, type) {
      if (bannedKeys.has(id) || typeof id !== "string" || client.onlineKey !== id) {
        bannedIps.add(client.clientIp);
        client.close();
        return;
      }
      let changed = false;
      const now = Date.now();
      if (typeof cfg === "string") {
        for (let ev of events) {
          if (ev.id === cfg) {
            if (type === "join" && !ev.members.includes(id)) {
              ev.members.push(id);
              changed = true;
            }
            if (type === "leave") {
              const idx = ev.members.indexOf(id);
              if (idx !== -1) {
                ev.members.splice(idx, 1);
                if (ev.members.length === 0) {
                  const index = events.indexOf(ev);
                  events.splice(index, 1);
                }
                changed = true;
              }
            }
          }
        }
      } else if (cfg && typeof cfg === "object" && "utc" in cfg && "day" in cfg && "hour" in cfg && "content" in cfg) {
        if (events.length >= 20) util.sendl(client, "eventsdenied", "total");
        else if (cfg.utc <= now) util.sendl(client, "eventsdenied", "time");
        else if (util.isBanned(cfg.content)) util.sendl(client, "eventsdenied", "ban");
        else {
          const item = {
            ...cfg,
            nickname: util.nickname(cfg.nickname),
            avatar: cfg.avatar || "caocao",
            creator: id,
            id: util.newId(),
            members: [id]
          };
          events.unshift(item);
          changed = true;
        }
      }
      if (changed) util.updateEvents();
    },
    config(client, config) {
      const room = client.room;
      if (!room || room.owner !== client) return;
      if (room.servermode) {
        room.servermode = false;
      }
      room.config = config;
      util.updateRooms();
    },
    status(client, str) {
      if (typeof str === "string") client.status = str;
      else delete client.status;
      util.updateClients();
    },
    send(client, id, message) {
      const target = clients.get(id);
      if (target && target.owner === client) {
        try {
          target.send(message);
        } catch {
          target.close();
        }
      }
    },
    close(client, id) {
      const target = clients.get(id);
      if (target && target.owner === client) target.close();
    },
    // ========= 房间配置共享API（Fork: 云端同步） =========
    getRoomConfigs(client) {
      const configs = loadConfigs();
      util.sendl(client, "roomConfigs", configs);
    },
    saveRoomConfig(client, config, asNew = false) {
      const configs = loadConfigs();
      if (!config || typeof config !== "object") {
        return util.sendl(client, "roomConfigError", "无效的配置数据");
      }
      if (!config.name || typeof config.name !== "string") {
        return util.sendl(client, "roomConfigError", "配置名称不能为空");
      }
      if (!config.mode || typeof config.mode !== "string") {
        return util.sendl(client, "roomConfigError", "游戏模式不能为空");
      }
      config.name = config.name.slice(0, 50);
      if (asNew || !config.id) {
        if (configs.length >= MAX_CONFIGS) {
          return util.sendl(client, "roomConfigError", `配置数量已达上限(${MAX_CONFIGS}个)`);
        }
        config.id = util.newId();
        config.createdAt = Date.now();
        config.createdBy = client.nickname;
        config.updatedAt = Date.now();
        configs.push(config);
      } else {
        const index = configs.findIndex((c) => c.id === config.id);
        if (index !== -1) {
          config.createdAt = configs[index].createdAt;
          config.createdBy = configs[index].createdBy;
          config.updatedAt = Date.now();
          configs[index] = config;
        } else {
          return util.sendl(client, "roomConfigError", "配置不存在");
        }
      }
      saveConfigs(configs);
      util.sendl(client, "roomConfigSaved", config);
      util.broadcastRoomConfigsUpdate(client);
    },
    deleteRoomConfig(client, id) {
      if (!id || typeof id !== "string") {
        return util.sendl(client, "roomConfigError", "无效的配置ID");
      }
      const configs = loadConfigs();
      const index = configs.findIndex((c) => c.id === id);
      if (index !== -1) {
        configs.splice(index, 1);
        saveConfigs(configs);
        util.sendl(client, "roomConfigDeleted", id);
        util.broadcastRoomConfigsUpdate(client);
      } else {
        util.sendl(client, "roomConfigError", "配置不存在");
      }
    }
  };
  const handleConnection = (conn, remoteIp = "") => {
    if (bannedIps.has(remoteIp)) {
      util.sendl(conn, "denied", "banned");
      return setTimeout(() => conn.close(), 500);
    }
    conn.wsid = util.newId();
    conn.clientIp = remoteIp;
    conn.connectedAt = Date.now();
    clients.set(conn.wsid, conn);
    console.log(`[ol] open wsid=${conn.wsid} ip=${remoteIp}`);
    conn.keyCheck = setTimeout(() => {
      util.sendl(conn, "denied", "key");
      setTimeout(() => {
        conn.closeReason = "key-timeout";
        conn.close(4002, "key timeout");
      }, 500);
    }, 2e3);
    util.sendl(conn, "roomlist", util.buildRoomList(), util.checkEvents(), util.buildClientList(), conn.wsid);
    conn.heartbeat = setInterval(() => {
      if (conn.beat) {
        conn.heartbeatMisses = (conn.heartbeatMisses ?? 0) + 1;
        const uptime = Math.round((Date.now() - (conn.connectedAt ?? Date.now())) / 1e3);
        console.log(`[ol] heartbeat miss #${conn.heartbeatMisses} wsid=${conn.wsid} uptime=${uptime}s`);
        if (conn.heartbeatMisses >= 2) {
          conn.closeReason = "heartbeat-timeout";
          console.log(`[ol] heartbeat timeout wsid=${conn.wsid} -> close(4001)`);
          conn.close(4001, "heartbeat timeout");
          clearInterval(conn.heartbeat);
        }
        return;
      }
      conn.beat = true;
      conn.heartbeatMisses = 0;
      try {
        conn.send("heartbeat");
      } catch {
        conn.closeReason = "heartbeat-send-failed";
        conn.close();
      }
    }, 6e4);
    conn.onMessage = (raw) => {
      if (raw === "heartbeat") {
        conn.beat = false;
        return;
      }
      if (conn.owner) {
        util.sendl(conn.owner, "onmessage", conn.wsid, raw);
        return;
      }
      let arr;
      try {
        arr = JSON.parse(raw);
        if (!Array.isArray(arr)) throw new Error();
      } catch {
        util.sendl(conn, "denied", "banned");
        return;
      }
      if (arr.shift() !== "server") return;
      const type = arr.shift();
      const handler = handlers[type];
      if (!handler) return;
      handler(conn, ...arr);
    };
    conn.onClose = (code, reason) => {
      clearClientTimers(conn);
      const ownedRoom = [...rooms.entries()].find(([, room]) => room.owner === conn);
      const role = ownedRoom ? `owner:${ownedRoom[0]}` : conn.owner ? `slave:${conn.room?.key ?? "-"}` : "lobby";
      const uptime = Math.round((Date.now() - (conn.connectedAt ?? Date.now())) / 1e3);
      console.log(`[ol] close wsid=${conn.wsid} code=${code} reason=${reason ?? ""} serverInitiated=${conn.closeReason ?? "no"} role=${role} uptime=${uptime}s`);
      rooms.forEach((room, key) => {
        if (room.owner === conn) {
          clients.forEach((c) => {
            if (c.room === room && c !== conn) {
              util.sendl(c, "selfclose");
            }
          });
          rooms.delete(key);
        }
      });
      if (conn.owner) util.sendl(conn.owner, "onclose", conn.wsid);
      clients.delete(conn.wsid);
      if (conn.room) util.updateRooms();
      else util.updateClients();
    };
  };
  return {
    handleConnection,
    stop() {
      const curClients = [...clients.values()];
      for (const client of curClients) {
        clearClientTimers(client);
        client.close();
      }
      clients.clear();
      rooms.clear();
    }
  };
}
export {
  createServerCore
};
