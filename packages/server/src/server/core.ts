/**
 * 联机服务器核心逻辑（传输无关）。
 *
 * 本文件不依赖任何 Node.js 特性（无 ws/fs/process/node: 引用），因此可以在
 * 浏览器/WebView（安卓端手机开服）与 Node.js（桌面/服务器部署）两处直接复用：
 * - packages/server/src/server/createServer.ts —— ws 适配层，线上部署使用
 * - apps/core/noname/game/localServer.js —— Capacitor 原生桥适配层，安卓开服使用
 *
 * 改造约束：逻辑逐行从旧 createServer.ts 平移，只替换 I/O 边界
 * （WebSocketServer / fs / process.cwd / NodeJS.Timeout）。
 */

export interface ServerConn {
	wsid: string;
	nickname: string;
	avatar: string;
	clientIp: string;
	onlineKey?: string;
	status?: string;
	owner?: ServerConn | null;
	room?: Room | null;
	servermode?: boolean;
	beat?: boolean;
	keyCheck?: ReturnType<typeof setTimeout>;
	heartbeat?: ReturnType<typeof setInterval>;
	connectedAt?: number;
	closeReason?: string;
	heartbeatMisses?: number;
	send(raw: string): void;
	close(code?: number, reason?: string): void;
	onMessage?: (raw: string) => void;
	onClose?: (code?: number, reason?: string) => void;
}

export interface Room {
	key: string;
	owner?: ServerConn | null;
	config?: any;
	servermode?: boolean;
}

export interface EventItem {
	id: string;
	creator: string;
	nickname: string;
	avatar: string;
	utc: number;
	day: number;
	hour: number;
	content: string;
	members: string[];
}

export interface RoomConfig {
	id: string;
	name: string;
	mode: string;
	createdBy: string;
	createdAt: number;
	updatedAt: number;
	config: {
		characterPack: string[];
		bannedCharacters: string[];
		cardPack: string[];
		bannedCards: string[];
		chooseTimeout: number;
		observe: boolean;
		observeHandcard: boolean;
		mountCombine: boolean;
		modeSpecific: Record<string, any>;
	};
}

/** 房间配置持久化抽象：Node 端读写 shared.json，安卓端读写 localStorage */
export interface CoreStorage {
	read(): string | null;
	write(data: string): void;
}

export interface ServerCoreOptions {
	storage?: CoreStorage;
}

export interface ServerCore {
	handleConnection(conn: ServerConn, remoteIp?: string): void;
	stop(): void;
}

const noopStorage: CoreStorage = {
	read() {
		return null;
	},
	write() {
		/* no-op */
	},
};

export function createServerCore(options: ServerCoreOptions = {}): ServerCore {
	const storage = options.storage ?? noopStorage;

	const clients = new Map<string, ServerConn>();
	const rooms = new Map<string, Room>();
	const events: EventItem[] = [];

	const bannedKeys = new Set<string>();
	const bannedIps = new Set<string>();
	const bannedKeyWords: string[] = [];

	// ========= 配置存储（Fork: 房间配置云端同步） =========
	const MAX_CONFIGS = 50;

	function loadConfigs(): RoomConfig[] {
		try {
			const data = storage.read();
			if (data) return JSON.parse(data);
		} catch (e) {
			console.error("Load configs error:", e);
		}
		return [];
	}

	function saveConfigs(configs: RoomConfig[]) {
		try {
			storage.write(JSON.stringify(configs, null, 2));
		} catch (e) {
			console.error("Save configs error:", e);
		}
	}

	const clearClientTimers = (client: ServerConn) => {
		clearTimeout(client.keyCheck);
		clearInterval(client.heartbeat);
	};

	const util = {
		nickname(str: any): string {
			return typeof str === "string" ? str.slice(0, 12) : "无名玩家";
		},

		isBanned(str: string): boolean {
			return bannedKeyWords.some(k => str.includes(k));
		},

		sendl(client: ServerConn, ...args: any[]) {
			try {
				client.send(JSON.stringify(args));
			} catch (e) {
				console.error("[ol] send fail:", e);
				client.close();
			}
		},

		newId(): string {
			return Math.floor(1e9 + Math.random() * 9e9).toString();
		},

		buildRoomList(): any[] {
			const roomList: any[] = [];
			const clientCount = new Map<string, number>();

			// init counter
			rooms.forEach((room, key) => clientCount.set(key, 0));

			// count clients per room
			clients.forEach(c => {
				if (c.room && !c.servermode) {
					const key = c.room.key;
					clientCount.set(key, (clientCount.get(key) || 0) + 1);
				}
			});

			// build output list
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

		buildClientList(): any[] {
			const out: any[] = [];
			clients.forEach(c => {
				out.push([c.nickname, c.avatar, !c.room, c.status, c.wsid, c.onlineKey]);
			});
			return out;
		},

		updateRooms() {
			const roomList = util.buildRoomList();
			const clientList = util.buildClientList();
			clients.forEach(c => {
				if (!c.room) util.sendl(c, "updaterooms", roomList, clientList);
			});
		},

		updateClients() {
			const list = util.buildClientList();
			clients.forEach(c => {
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
			clients.forEach(c => {
				if (!c.room) util.sendl(c, "updateevents", events);
			});
		},

		broadcastRoomConfigsUpdate(excludeClient?: ServerConn) {
			clients.forEach(c => {
				if (c !== excludeClient) {
					util.sendl(c, "roomConfigsUpdated");
				}
			});
		},
	};

	const handlers: Record<string, (client: ServerConn, ...args: any[]) => void> = {
		create(client: ServerConn, key: string, nickname: string, avatar: string, config: any, mode: string) {
			if (client.onlineKey !== key) return;

			client.nickname = util.nickname(nickname);
			client.avatar = avatar;

			const room: Room = { key, owner: client };
			rooms.set(key, room);

			client.room = room;
			delete client.status;

			util.sendl(client, "createroom", key);
			util.updateRooms();
		},

		enter(client: ServerConn, key: string, nickname: string, avatar: string) {
			const room = rooms.get(key);
			if (!room) return util.sendl(client, "enterroomfailed");

			client.nickname = util.nickname(nickname);
			client.avatar = avatar;
			client.room = room;
			delete client.status;

			if (!room.owner) return util.sendl(client, "enterroomfailed");

			if (!room.config || (room.config.gameStarted && (!room.config.observe || !room.config.observeReady))) {
				return util.sendl(client, "enterroomfailed");
			}

			client.owner = room.owner;
			util.sendl(room.owner, "onconnection", client.wsid);
			util.updateRooms();
		},

		changeAvatar(client: ServerConn, nickname: string, avatar: string) {
			client.nickname = util.nickname(nickname);
			client.avatar = avatar;
			util.updateClients();
		},

		key(client: ServerConn, id: any) {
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

		events(client: ServerConn, cfg: any, id: string, type: string) {
			if (bannedKeys.has(id) || typeof id !== "string" || client.onlineKey !== id) {
				bannedIps.add(client.clientIp);
				client.close();
				return;
			}

			let changed = false;
			const now = Date.now();

			if (typeof cfg === "string") {
				// join / leave existing event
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
					const item: EventItem = {
						...cfg,
						nickname: util.nickname(cfg.nickname),
						avatar: cfg.avatar || "caocao",
						creator: id,
						id: util.newId(),
						members: [id],
					};
					events.unshift(item);
					changed = true;
				}
			}

			if (changed) util.updateEvents();
		},

		config(client: ServerConn, config: any) {
			const room = client.room;
			if (!room || room.owner !== client) return;

			if (room.servermode) {
				room.servermode = false;
			}
			room.config = config;
			util.updateRooms();
		},

		status(client: ServerConn, str: any) {
			if (typeof str === "string") client.status = str;
			else delete client.status;
			util.updateClients();
		},

		send(client: ServerConn, id: string, message: string) {
			const target = clients.get(id);
			if (target && target.owner === client) {
				try {
					target.send(message);
				} catch {
					target.close();
				}
			}
		},

		close(client: ServerConn, id: string) {
			const target = clients.get(id);
			if (target && target.owner === client) target.close();
		},

		// ========= 房间配置共享API（Fork: 云端同步） =========

		getRoomConfigs(client: ServerConn) {
			const configs = loadConfigs();
			util.sendl(client, "roomConfigs", configs);
		},

		saveRoomConfig(client: ServerConn, config: RoomConfig, asNew: boolean = false) {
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
				const index = configs.findIndex(c => c.id === config.id);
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

		deleteRoomConfig(client: ServerConn, id: string) {
			if (!id || typeof id !== "string") {
				return util.sendl(client, "roomConfigError", "无效的配置ID");
			}

			const configs = loadConfigs();
			const index = configs.findIndex(c => c.id === id);
			if (index !== -1) {
				configs.splice(index, 1);
				saveConfigs(configs);
				util.sendl(client, "roomConfigDeleted", id);
				util.broadcastRoomConfigsUpdate(client);
			} else {
				util.sendl(client, "roomConfigError", "配置不存在");
			}
		},
	};

	const handleConnection = (conn: ServerConn, remoteIp: string = "") => {
		// ban check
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
		}, 2000);

		util.sendl(conn, "roomlist", util.buildRoomList(), util.checkEvents(), util.buildClientList(), conn.wsid);

		// heartbeat：连续 2 拍无应答才断开，避免主线程瞬时卡顿（录像结构化克隆等）被判死
		conn.heartbeat = setInterval(() => {
			if (conn.beat) {
				conn.heartbeatMisses = (conn.heartbeatMisses ?? 0) + 1;
				const uptime = Math.round((Date.now() - (conn.connectedAt ?? Date.now())) / 1000);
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
		}, 60000);

		// message handler
		conn.onMessage = raw => {
			if (raw === "heartbeat") {
				conn.beat = false;
				return;
			}

			// forward from slave to owner
			if (conn.owner) {
				util.sendl(conn.owner, "onmessage", conn.wsid, raw);
				return;
			}

			let arr: any[];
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

		// disconnect handler
		conn.onClose = (code?: number, reason?: string) => {
			clearClientTimers(conn);
			const ownedRoom = [...rooms.entries()].find(([, room]) => room.owner === conn);
			const role = ownedRoom ? `owner:${ownedRoom[0]}` : conn.owner ? `slave:${conn.room?.key ?? "-"}` : "lobby";
			const uptime = Math.round((Date.now() - (conn.connectedAt ?? Date.now())) / 1000);
			console.log(`[ol] close wsid=${conn.wsid} code=${code} reason=${reason ?? ""} serverInitiated=${conn.closeReason ?? "no"} role=${role} uptime=${uptime}s`);

			// remove rooms owned by this client
			rooms.forEach((room, key) => {
				if (room.owner === conn) {
					// notify all clients in this room
					clients.forEach(c => {
						if (c.room === room && c !== conn) {
							util.sendl(c, "selfclose");
						}
					});
					rooms.delete(key);
				}
			});

			// notify owner if client was slave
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
		},
	};
}