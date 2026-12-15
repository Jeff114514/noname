package com.libnoname.noname

import android.content.Context
import android.os.PowerManager
import android.util.Log
import android.view.WindowManager
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.java_websocket.WebSocket
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 手机端联机开服插件：在 Android 上监听 TCP 端口提供 WebSocket 服务，
 * 与 WebView 内运行的 @noname/server 核心逻辑（core.ts）通过事件桥接：
 *  - 原生 → JS：connOpen / connMessage / connClose
 *  - JS → 原生：start / stop / send / closeConn / getLocalIp
 */
@CapacitorPlugin(name = "LocalServer")
class LocalServerPlugin : Plugin() {
    private var server: WebSocketServer? = null
    private var serverThread: Thread? = null
    private val connMap = HashMap<String, WebSocket>()
    private var wakeLock: PowerManager.WakeLock? = null

    @PluginMethod
    fun start(call: PluginCall) {
        if (server != null) {
            // 服务器已在运行（例如 WebView reload 后 JS 状态丢失再次调用 start）
            // 必须返回真实端口/IP，否则前端会显示错误的连接地址
            call.resolve(JSObject().apply {
                put("ok", true)
                put("alreadyRunning", true)
                put("port", server!!.port)
                put("ip", getLocalIpAddress() ?: "")
            })
            return
        }
        val port = call.getInt("port", 8082) ?: 8082

        // 启动过程整体放到后台线程：Java-WebSocket 的绑定/就绪等待可能在极端情况下
        // 耗时数秒，若在主线程 CountDownLatch.await 会阻塞 WebView 导致 ANR/假死。
        Thread {
            try {
                startServerInBackground(port, call)
            } catch (e: Exception) {
                Log.e("LocalServer", "start failed", e)
                activity?.runOnUiThread {
                    if (call.isSaved) return@runOnUiThread
                    call.reject("开服失败：" + (e.message ?: e.toString()))
                }
            }
        }.apply {
            name = "noname-local-server-start"
            start()
        }
    }

    private fun startServerInBackground(initialPort: Int, call: PluginCall) {
        // 端口被占用时自动顺延（最多 6 个），避免「地址已被使用」导致开服失败
        for (attempt in 0 until 6) {
            val port = initialPort + attempt
            val handle = tryStartOnPort(port)
            if (handle != null) {
                server = handle.first
                serverThread = handle.second
                acquireWakeLock()
                activity?.runOnUiThread {
                    activity?.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
                val ip = getLocalIpAddress() ?: ""
                activity?.runOnUiThread {
                    if (call.isSaved) return@runOnUiThread
                    call.resolve(
                        JSObject().apply {
                            put("ok", true)
                            put("port", port)
                            put("ip", ip)
                        }
                    )
                }
                return
            }
        }
        activity?.runOnUiThread {
            if (call.isSaved) return@runOnUiThread
            call.reject("开服失败：$initialPort-${initialPort + 5} 端口均被占用，请先停止其他占用的程序")
        }
    }

    /** 尝试在指定端口启动服务器；绑定失败返回 null（端口被占/系统异常） */
    private fun tryStartOnPort(port: Int): Pair<WebSocketServer, Thread>? {
        val ready = CountDownLatch(1)
        val errors = mutableListOf<Exception>()

        // 显式绑定 IPv4 通配地址：InetSocketAddress(port) 在 Java 中绑定的是 IPv6
        // 通配 "::"，Android 部分机型 v6only=1 时 IPv4 客户端（局域网设备）连不上
        val bindAddress = InetSocketAddress(InetAddress.getByName("0.0.0.0"), port)
        val wsServer = object : WebSocketServer(bindAddress) {
            override fun onOpen(conn: WebSocket, handshake: ClientHandshake) {
                try {
                    val wsid = newWsid()
                    connMap[wsid] = conn
                    val ip = conn.remoteSocketAddress?.address?.hostAddress ?: ""
                    notifyListeners(
                        "connOpen",
                        JSObject().apply {
                            put("wsid", wsid)
                            put("ip", ip)
                        }
                    )
                } catch (e: Exception) {
                    Log.e("LocalServer", "onOpen error", e)
                }
            }

            override fun onMessage(conn: WebSocket, message: String) {
                try {
                    val wsid = connMap.entries.firstOrNull { it.value === conn }?.key ?: return
                    notifyListeners(
                        "connMessage",
                        JSObject().apply {
                            put("wsid", wsid)
                            put("raw", message)
                        }
                    )
                } catch (e: Exception) {
                    Log.e("LocalServer", "onMessage error", e)
                }
            }

            override fun onClose(conn: WebSocket, code: Int, reason: String, remote: Boolean) {
                try {
                    val wsid = connMap.entries.firstOrNull { it.value === conn }?.key
                    if (wsid != null) {
                        connMap.remove(wsid)
                        notifyListeners(
                            "connClose",
                            JSObject().apply {
                                put("wsid", wsid)
                                put("code", code)
                                put("reason", reason)
                            }
                        )
                    }
                } catch (e: Exception) {
                    Log.e("LocalServer", "onClose error", e)
                }
            }

            override fun onError(conn: WebSocket?, ex: Exception) {
                // Java-WebSocket 绑定失败时回调的 conn 是 serverSocket（非 null），
                // 因此这里无条件记录，保证 ready.await 有确定结果
                synchronized(errors) {
                    errors.add(ex)
                }
                ready.countDown()
                Log.e("LocalServer", "server error: ${ex.message}", ex)
            }

            override fun onStart() {
                ready.countDown()
            }
        }

        val thread = Thread {
            try {
                wsServer.run()
            } catch (e: Exception) {
                synchronized(errors) {
                    errors.add(e)
                }
                ready.countDown()
            }
        }.apply {
            name = "noname-local-server"
            uncaughtExceptionHandler = Thread.UncaughtExceptionHandler { _, e ->
                synchronized(errors) {
                    errors.add(e as? Exception ?: RuntimeException(e))
                }
                ready.countDown()
            }
            start()
        }

        val started = try {
            ready.await(10, TimeUnit.SECONDS) && errors.isEmpty()
        } catch (_: InterruptedException) {
            false
        }
        if (!started || errors.isNotEmpty()) {
            Log.w("LocalServer", "port $port bind failed: ${errors.firstOrNull()?.message}")
            try {
                wsServer.stop()
            } catch (_: Exception) {
            }
            return null
        }
        return Pair(wsServer, thread)
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        try {
            server?.stop()
        } catch (_: Exception) {
        }
        connMap.clear()
        server = null
        serverThread = null
        releaseWakeLock()
        activity?.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        call.resolve(JSObject().apply { put("ok", true) })
    }

    @PluginMethod
    fun send(call: PluginCall) {
        val wsid = call.getString("wsid") ?: run {
            call.reject("缺少 wsid")
            return
        }
        val raw = call.getString("raw") ?: run {
            call.reject("缺少 raw")
            return
        }
        val conn = connMap[wsid]
        if (conn == null || !conn.isOpen) {
            call.reject("连接不存在")
            return
        }
        try {
            conn.send(raw)
            call.resolve()
        } catch (e: Exception) {
            call.reject("发送失败：${e.message}")
        }
    }

    @PluginMethod
    fun closeConn(call: PluginCall) {
        val wsid = call.getString("wsid") ?: run {
            call.reject("缺少 wsid")
            return
        }
        val code = call.getInt("code", 1000)
        val reason = call.getString("reason") ?: ""
        val conn = connMap[wsid]
        if (conn == null || !conn.isOpen) {
            call.resolve()
            return
        }
        try {
            conn.close(code ?: 1000, reason)
            call.resolve()
        } catch (e: Exception) {
            call.reject("关闭失败：${e.message}")
        }
    }

    @PluginMethod
    fun getLocalIp(call: PluginCall) {
        call.resolve(JSObject().apply { put("ip", getLocalIpAddress() ?: "") })
    }

    /**
     * 查询原生服务器当前运行状态。
     * WebView reload 后 JS 侧状态会丢失，但原生 WebSocket 服务器仍然存活，
     * 前端可通过此方法检测残留服务器并重新挂载核心逻辑。
     */
    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(JSObject().apply {
            put("running", server != null)
            put("port", server?.port ?: 0)
            put("ip", getLocalIpAddress() ?: "")
        })
    }

    private fun newWsid(): String = UUID.randomUUID().toString().replace("-", "").substring(0, 12)

    private fun getLocalIpAddress(): String? {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            val candidates = ArrayList<String>()
            for (nif in interfaces) {
                if (!nif.isUp || nif.isLoopback) continue
                // 过滤虚拟/移动网络接口（VPN、热点客户端回环、ppp/tun 等），
                // 这些地址对局域网内的客户端通常不可达
                val name = nif.name.lowercase()
                if (name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("vpn") ||
                    name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("pan0") ||
                    name.startsWith("usb")
                ) {
                    continue
                }
                for (addr in nif.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val host = addr.hostAddress ?: continue
                        // 优先常见局域网段（热点一般为 192.168.43.x）
                        if (host.startsWith("192.168.") || host.startsWith("10.") || host.startsWith("172.")) {
                            candidates.add(0, host)
                        } else {
                            candidates.add(host)
                        }
                    }
                }
            }
            return candidates.firstOrNull()
        } catch (_: Exception) {
            return null
        }
    }

    private fun acquireWakeLock() {
        try {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "noname:local-server").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }
}