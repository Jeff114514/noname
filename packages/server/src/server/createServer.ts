import type { IncomingMessage } from "node:http";
import fs from "fs";
import path from "path";
import { WebSocket, WebSocketServer } from "ws";

import type { ServerInstance, ServerOptions } from "../types";
import { createServerCore, type ServerConn } from "./core";

/**
 * Node.js（ws）适配层：线上部署/桌面自建服务器入口。
 * 全部房间/转发/鉴权/心跳逻辑在 core.ts（传输无关），本文件只负责
 * 把 ws 连接包装成 ServerConn 并管线化 start/stop。
 */
export function createServer(options: ServerOptions = {}): ServerInstance {
	const port = options.port ?? 8082;

	// ========= 配置存储（Fork: 房间配置云端同步） =========
	const configDir = options.configDir ?? path.join(process.cwd(), "dist", "configs");
	const configPath = path.join(configDir, "shared.json");
	if (!fs.existsSync(configDir)) {
		fs.mkdirSync(configDir, { recursive: true });
	}

	const core = createServerCore({
		storage: {
			read(): string | null {
				try {
					if (fs.existsSync(configPath)) {
						return fs.readFileSync(configPath, "utf-8");
					}
				} catch (e) {
					console.error("Load configs error:", e);
				}
				return null;
			},
			write(data: string) {
				fs.writeFileSync(configPath, data);
			},
		},
	});

	let wss: WebSocketServer | undefined;

	// conn 是独立包装对象：避免把 ws 实例直接当 ServerConn 用而遮蔽原型方法，
	// 也避免 ws.send/ws.close 的类型重载歧义。
	const handleWsConnection = (ws: WebSocket, req: IncomingMessage) => {
		const ip = req.socket.remoteAddress ?? "";
		const conn = {
			wsid: "",
			nickname: "",
			avatar: "",
			clientIp: "",
			send: (raw: string) => ws.send(raw),
			close: (code?: number, reason?: string) => {
				if (code !== undefined) ws.close(code, reason ?? "");
				else ws.close();
			},
		} as ServerConn;
		core.handleConnection(conn, ip);
		ws.on("message", (msg: Buffer) => {
			conn.onMessage?.(msg.toString());
		});
		ws.on("close", (code: number, reason: Buffer) => {
			conn.onClose?.(code, reason.toString());
		});
	};

	return {
		start() {
			if (wss) return Promise.resolve();

			return new Promise<void>((resolve, reject) => {
				const server = new WebSocketServer({ port });

				const handleError = (error: Error) => {
					server.off("listening", handleListening);
					server.off("connection", handleWsConnection);
					wss = undefined;
					reject(error);
				};
				const handleListening = () => {
					server.off("error", handleError);
					resolve();
				};

				server.once("error", handleError);
				server.once("listening", handleListening);
				server.on("connection", handleWsConnection);
				wss = server;
			});
		},

		stop() {
			if (!wss) return Promise.resolve();

			const server = wss;
			wss = undefined;

			core.stop();

			return new Promise<void>((resolve, reject) => {
				server.close(error => {
					if (error) reject(error);
					else resolve();
				});
			});
		},
	};
}