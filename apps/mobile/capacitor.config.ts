import { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
	appId: "com.libnoname.noname",
	appName: "noname",
	webDir: "../../dist",
	android: {
		// Capacitor 默认 androidScheme 为 https，页面运行于 https://localhost。
		// 从 https 安全上下文发起 ws:// 连接（联机服务器走明文 WebSocket）会被
		// Chromium 混合内容策略拦截（loopback 的 127.0.0.1 豁免，局域网 IP 不豁免），
		// 表现为本机可连、朋友连不上。开启 allowMixedContent 放行 ws:// 明文。
		// 注意：不可改用 androidScheme="http"，否则 origin 变化会导致 localStorage
		// 等本地存档整体丢失。
		allowMixedContent: true,
	},
	plugins: {
		App: {},
		// 安卓 15/16 对 targetSdk 35+ 强制 edge-to-edge，系统栏会浮在 WebView 上层并吃掉
		// 页面顶部那一带的触摸，导致左上角系统按钮（选项/整理手牌/收藏）和选项菜单的
		// 标签栏（武将/扩展等）点不到。这里启动即隐藏系统栏，与旧 Cordova 端默认
		// 隐藏状态栏（show_statusbar_android 默认 false）的行为保持一致。
		SystemBars: {
			hidden: true,
			style: "DARK",
		},
	},
};

export default config;
