package com.nexatech.nexadrop;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Enumeration;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "NexaTcp")
public class NexaTcpPlugin extends Plugin {
    public static final int DEFAULT_TCP_PORT = 55443;
    private static final int IO_BUFFER_SIZE = 512 * 1024; // 512 KB high-speed streaming buffer
    private static final int SOCKET_BUFFER_SIZE = 2 * 1024 * 1024; // 2 MB TCP buffer

    private static class AuthorizedOffer {
        final long totalBytes;
        final long expiresAt;

        AuthorizedOffer(long totalBytes) {
            this.totalBytes = totalBytes;
            this.expiresAt = System.currentTimeMillis() + 30L * 60L * 1000L;
        }
    }

    private final Map<String, AuthorizedOffer> authorizedOffers = new ConcurrentHashMap<>();
    private final Map<String, Socket> activeSockets = new ConcurrentHashMap<>();
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final AtomicInteger activeTransfers = new AtomicInteger(0);
    private ServerSocket serverSocket;
    private volatile boolean running = false;

    @Override
    public void load() {
        super.load();
        startTcpServer();
    }

    @Override
    protected void handleOnDestroy() {
        running = false;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (Exception ignored) {}
        for (Socket s : activeSockets.values()) {
            try { s.close(); } catch (Exception ignored) {}
        }
        activeSockets.clear();
        executor.shutdownNow();
        TransferForegroundService.stopService(getContext());
        super.handleOnDestroy();
    }

    private void startTcpServer() {
        if (running) return;
        running = true;
        executor.execute(() -> {
            try {
                serverSocket = new ServerSocket();
                serverSocket.setReuseAddress(true);
                serverSocket.setReceiveBufferSize(SOCKET_BUFFER_SIZE);
                serverSocket.bind(new InetSocketAddress("0.0.0.0", DEFAULT_TCP_PORT));
                while (running && !serverSocket.isClosed()) {
                    Socket client = serverSocket.accept();
                    try {
                        client.setTcpNoDelay(true);
                        client.setReceiveBufferSize(SOCKET_BUFFER_SIZE);
                        client.setSendBufferSize(SOCKET_BUFFER_SIZE);
                    } catch (Exception ignored) {}
                    executor.execute(() -> handleIncomingSocket(client));
                }
            } catch (Exception ignored) {
                running = false;
            }
        });
    }

    private void beginTransferService(String title, String text) {
        activeTransfers.incrementAndGet();
        TransferForegroundService.startOrUpdate(getContext(), title, text, 0);
    }

    private void updateTransferService(String title, String text, int percent) {
        if (activeTransfers.get() > 0) {
            TransferForegroundService.startOrUpdate(getContext(), title, text, percent);
        }
    }

    private void endTransferService() {
        if (activeTransfers.decrementAndGet() <= 0) {
            activeTransfers.set(0);
            TransferForegroundService.stopService(getContext());
        }
    }

    private static String sanitizeFileName(String name) {
        if (name == null || name.trim().isEmpty()) return "nexadrop-file";
        String base = new File(name).getName();
        base = base.replaceAll("[<>:\"/\\\\|?*\\x00-\\x1F]", "_").trim();
        return base.isEmpty() ? "nexadrop-file" : base;
    }

    private static String formatSpeed(double bps) {
        if (bps >= 1024 * 1024) {
            return String.format(Locale.US, "%.1f MB/s", bps / (1024.0 * 1024.0));
        }
        return String.format(Locale.US, "%.0f KB/s", Math.max(0, bps / 1024.0));
    }

    private OutputStream openDownloadOutputStream(String fileName, String mime, String[] outPath) throws Exception {
        String safeName = sanitizeFileName(fileName);
        String resolvedMime = (mime != null && !mime.isEmpty()) ? mime : "application/octet-stream";

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
            values.put(MediaStore.Downloads.MIME_TYPE, resolvedMime);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/NexaDrop");
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            ContentResolver resolver = getContext().getContentResolver();
            Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri != null) {
                OutputStream os = resolver.openOutputStream(uri);
                if (os != null) {
                    outPath[0] = "Downloads/NexaDrop/" + safeName;
                    return new BufferedOutputStream(os, IO_BUFFER_SIZE);
                }
            }
        }

        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "NexaDrop");
        if (!dir.exists()) dir.mkdirs();
        File target = new File(dir, safeName);
        int idx = 1;
        while (target.exists() && idx < 10000) {
            int dot = safeName.lastIndexOf('.');
            String stem = dot > 0 ? safeName.substring(0, dot) : safeName;
            String ext = dot > 0 ? safeName.substring(dot) : "";
            target = new File(dir, stem + " (" + idx + ")" + ext);
            idx++;
        }
        outPath[0] = target.getAbsolutePath();
        return new BufferedOutputStream(new FileOutputStream(target), IO_BUFFER_SIZE);
    }

    private void handleIncomingSocket(Socket socket) {
        String currentOfferId = null;
        boolean startedService = false;
        long totalBytesReceived = 0;
        long offerTotalBytes = 0;
        long startedAt = System.currentTimeMillis();
        long lastProgressAt = 0;
        JSArray savedFiles = new JSArray();

        try (DataInputStream in = new DataInputStream(new BufferedInputStream(socket.getInputStream(), IO_BUFFER_SIZE))) {
            while (true) {
                int headerLen;
                try {
                    headerLen = in.readInt(); // Big-endian UInt32 matches Electron!
                } catch (EOFException eof) {
                    break;
                }
                if (headerLen <= 0 || headerLen > 1024 * 1024) {
                    throw new IllegalStateException("Invalid frame header length");
                }
                byte[] headerBytes = new byte[headerLen];
                in.readFully(headerBytes);
                JSONObject header = new JSONObject(new String(headerBytes, StandardCharsets.UTF_8));
                String offerId = header.optString("offerId", "");
                if (offerId.isEmpty()) throw new IllegalStateException("Missing offerId");

                if (currentOfferId == null) {
                    AuthorizedOffer auth = authorizedOffers.get(offerId);
                    if (auth == null || auth.expiresAt <= System.currentTimeMillis()) {
                        throw new IllegalStateException("Transfer rejected: offer not accepted");
                    }
                    currentOfferId = offerId;
                    activeSockets.put(currentOfferId, socket);
                    offerTotalBytes = header.optLong("totalSize", auth.totalBytes);
                    startedAt = System.currentTimeMillis();
                    beginTransferService("Receiving via NexaDrop", "Direct Wi-Fi transfer…");
                    startedService = true;
                }

                String type = header.optString("type", "");
                if ("done".equals(type)) {
                    authorizedOffers.remove(currentOfferId);
                    activeSockets.remove(currentOfferId);
                    long durationMs = Math.max(1, System.currentTimeMillis() - startedAt);
                    JSObject done = new JSObject();
                    done.put("offerId", currentOfferId);
                    done.put("direction", "receive");
                    done.put("totalBytes", totalBytesReceived);
                    done.put("durationMs", durationMs);
                    done.put("savedFiles", savedFiles);
                    notifyListeners("tcpComplete", done);

                    try {
                        OutputStream out = socket.getOutputStream();
                        String ack = "{\"ok\":true,\"receivedBytes\":" + totalBytesReceived + "}\n";
                        out.write(ack.getBytes(StandardCharsets.UTF_8));
                        out.flush();
                    } catch (Exception ignored) {}
                    break;
                }

                if ("file".equals(type)) {
                    String name = header.optString("name", "nexadrop-file");
                    long size = Math.max(0, header.optLong("size", 0));
                    String mime = header.optString("mime", "application/octet-stream");
                    String[] outPath = new String[]{""};
                    byte[] buf = new byte[IO_BUFFER_SIZE];
                    long remaining = size;

                    try (OutputStream fos = openDownloadOutputStream(name, mime, outPath)) {
                        while (remaining > 0) {
                            int toRead = (int) Math.min(buf.length, remaining);
                            int n = in.read(buf, 0, toRead);
                            if (n < 0) throw new EOFException("Sender closed connection early");
                            fos.write(buf, 0, n);
                            remaining -= n;
                            totalBytesReceived += n;

                            long now = System.currentTimeMillis();
                            if (now - lastProgressAt >= 120 || remaining == 0) {
                                lastProgressAt = now;
                                double elapsedSec = Math.max(0.05, (now - startedAt) / 1000.0);
                                double speedBps = totalBytesReceived / elapsedSec;
                                double percent = offerTotalBytes > 0
                                    ? Math.min(100.0, (totalBytesReceived * 100.0) / offerTotalBytes)
                                    : 100.0;
                                Double etaSec = (offerTotalBytes > 0 && speedBps > 0 && offerTotalBytes > totalBytesReceived)
                                    ? (offerTotalBytes - totalBytesReceived) / speedBps
                                    : (offerTotalBytes > 0 && totalBytesReceived >= offerTotalBytes ? 0.0 : null);

                                JSObject prog = new JSObject();
                                prog.put("offerId", currentOfferId);
                                prog.put("direction", "receive");
                                prog.put("transferredBytes", totalBytesReceived);
                                prog.put("totalBytes", offerTotalBytes);
                                prog.put("percent", percent);
                                prog.put("speedBps", speedBps);
                                if (etaSec != null) prog.put("etaSeconds", etaSec);
                                prog.put("currentFile", name);
                                notifyListeners("tcpProgress", prog);

                                updateTransferService(
                                    "Receiving " + Math.round(percent) + "% · " + formatSpeed(speedBps),
                                    name,
                                    (int) Math.round(percent)
                                );
                            }
                        }
                        fos.flush();
                    }

                    JSObject fileInfo = new JSObject();
                    fileInfo.put("name", name);
                    fileInfo.put("path", outPath[0]);
                    fileInfo.put("size", size);
                    savedFiles.put(fileInfo);
                } else {
                    throw new IllegalStateException("Unknown frame type: " + type);
                }
            }
        } catch (Exception err) {
            if (currentOfferId != null) {
                activeSockets.remove(currentOfferId);
                JSObject e = new JSObject();
                e.put("offerId", currentOfferId);
                e.put("error", err.getMessage() != null ? err.getMessage() : "TCP receive error");
                notifyListeners("tcpError", e);
            }
        } finally {
            if (startedService) endTransferService();
            try { socket.close(); } catch (Exception ignored) {}
        }
    }

    private JSArray getLocalIpv4List() {
        JSArray ips = new JSArray();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            for (NetworkInterface iface : Collections.list(ifaces)) {
                if (!iface.isUp() || iface.isLoopback()) continue;
                Enumeration<InetAddress> addrs = iface.getInetAddresses();
                for (InetAddress addr : Collections.list(addrs)) {
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip != null && !ip.isEmpty()) ips.put(ip);
                    }
                }
            }
        } catch (Exception ignored) {}
        return ips;
    }

    @PluginMethod
    public void getLocalInfo(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("tcpPort", DEFAULT_TCP_PORT);
        ret.put("listening", running);
        ret.put("localIps", getLocalIpv4List());
        ret.put("downloadDir", "Downloads/NexaDrop");
        call.resolve(ret);
    }

    @PluginMethod
    public void authorizeOffer(PluginCall call) {
        String offerId = call.getString("offerId", "");
        long totalBytes = call.getLong("totalBytes", 0L);
        if (offerId.isEmpty()) {
            call.reject("Missing offerId");
            return;
        }
        authorizedOffers.put(offerId, new AuthorizedOffer(totalBytes));
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void revokeOffer(PluginCall call) {
        String offerId = call.getString("offerId", "");
        if (!offerId.isEmpty()) {
            authorizedOffers.remove(offerId);
            Socket s = activeSockets.remove(offerId);
            if (s != null) {
                try { s.close(); } catch (Exception ignored) {}
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    private JSObject queryFileMeta(Uri uri) {
        ContentResolver resolver = getContext().getContentResolver();
        String name = "file";
        long size = 0;
        String mime = resolver.getType(uri);
        if (mime == null || mime.isEmpty()) mime = "application/octet-stream";

        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) name = cursor.getString(nameIdx);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx);
            }
        } catch (Exception ignored) {}

        JSObject obj = new JSObject();
        obj.put("id", UUID.randomUUID().toString());
        obj.put("name", name);
        obj.put("size", size);
        obj.put("type", mime);
        obj.put("uri", uri.toString());
        return obj;
    }

    @PluginMethod
    public void pickFiles(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "handlePickFilesResult");
    }

    @ActivityCallback
    private void handlePickFilesResult(PluginCall call, ActivityResult result) {
        JSArray files = new JSArray();
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            Intent data = result.getData();
            ClipData clip = data.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) {
                        try {
                            getContext().getContentResolver().takePersistableUriPermission(
                                uri, Intent.FLAG_GRANT_READ_URI_PERMISSION
                            );
                        } catch (Exception ignored) {}
                        files.put(queryFileMeta(uri));
                    }
                }
            } else if (data.getData() != null) {
                Uri uri = data.getData();
                try {
                    getContext().getContentResolver().takePersistableUriPermission(
                        uri, Intent.FLAG_GRANT_READ_URI_PERMISSION
                    );
                } catch (Exception ignored) {}
                files.put(queryFileMeta(uri));
            }
        }
        JSObject ret = new JSObject();
        ret.put("files", files);
        call.resolve(ret);
    }

    @PluginMethod
    public void sendFiles(PluginCall call) {
        String offerId = call.getString("offerId", "");
        String host = call.getString("host", "");
        int port = call.getInt("port", DEFAULT_TCP_PORT);
        JSArray filesArr = call.getArray("files");

        if (offerId.isEmpty() || host.isEmpty() || filesArr == null || filesArr.length() == 0) {
            call.reject("Missing offerId, host, or files");
            return;
        }

        executor.execute(() -> {
            Socket socket = new Socket();
            boolean startedService = false;
            long transferredBytes = 0;
            long startedAt = System.currentTimeMillis();
            long lastProgressAt = 0;

            try {
                socket.setTcpNoDelay(true);
                socket.setSendBufferSize(SOCKET_BUFFER_SIZE);
                socket.setReceiveBufferSize(SOCKET_BUFFER_SIZE);
                socket.connect(new InetSocketAddress(host, port), 5000);
                activeSockets.put(offerId, socket);

                long totalSize = 0;
                for (int i = 0; i < filesArr.length(); i++) {
                    totalSize += filesArr.getJSONObject(i).optLong("size", 0);
                }

                beginTransferService("Sending via NexaDrop", "Direct Wi-Fi transfer…");
                startedService = true;

                OutputStream out = new BufferedOutputStream(socket.getOutputStream(), IO_BUFFER_SIZE);
                ContentResolver resolver = getContext().getContentResolver();
                byte[] buf = new byte[IO_BUFFER_SIZE];

                for (int i = 0; i < filesArr.length(); i++) {
                    JSONObject f = filesArr.getJSONObject(i);
                    String name = f.optString("name", "file");
                    long size = Math.max(0, f.optLong("size", 0));
                    String mime = f.optString("type", "application/octet-stream");
                    String uriStr = f.optString("uri", "");
                    Uri uri = Uri.parse(uriStr);

                    JSONObject header = new JSONObject();
                    header.put("type", "file");
                    header.put("offerId", offerId);
                    header.put("index", i);
                    header.put("totalFiles", filesArr.length());
                    header.put("name", name);
                    header.put("size", size);
                    header.put("mime", mime);
                    header.put("relativePath", f.optString("relativePath", ""));
                    header.put("totalSize", totalSize);

                    byte[] headerBytes = header.toString().getBytes(StandardCharsets.UTF_8);
                    out.write(ByteBuffer.allocate(4).putInt(headerBytes.length).array());
                    out.write(headerBytes);

                    try (InputStream is = resolver.openInputStream(uri)) {
                        if (is == null) throw new IllegalStateException("Cannot read file: " + name);
                        BufferedInputStream bis = new BufferedInputStream(is, IO_BUFFER_SIZE);
                        int n;
                        while ((n = bis.read(buf)) != -1) {
                            out.write(buf, 0, n);
                            transferredBytes += n;

                            long now = System.currentTimeMillis();
                            if (now - lastProgressAt >= 120 || (totalSize > 0 && transferredBytes >= totalSize)) {
                                lastProgressAt = now;
                                double elapsedSec = Math.max(0.05, (now - startedAt) / 1000.0);
                                double speedBps = transferredBytes / elapsedSec;
                                double percent = totalSize > 0
                                    ? Math.min(100.0, (transferredBytes * 100.0) / totalSize)
                                    : 100.0;
                                Double etaSec = (totalSize > 0 && speedBps > 0 && totalSize > transferredBytes)
                                    ? (totalSize - transferredBytes) / speedBps
                                    : (totalSize > 0 && transferredBytes >= totalSize ? 0.0 : null);

                                JSObject prog = new JSObject();
                                prog.put("offerId", offerId);
                                prog.put("direction", "send");
                                prog.put("transferredBytes", transferredBytes);
                                prog.put("totalBytes", totalSize);
                                prog.put("percent", percent);
                                prog.put("speedBps", speedBps);
                                if (etaSec != null) prog.put("etaSeconds", etaSec);
                                prog.put("currentFile", name);
                                notifyListeners("tcpProgress", prog);

                                updateTransferService(
                                    "Sending " + Math.round(percent) + "% · " + formatSpeed(speedBps),
                                    name,
                                    (int) Math.round(percent)
                                );
                            }
                        }
                    }
                }

                JSONObject doneHeader = new JSONObject();
                doneHeader.put("type", "done");
                doneHeader.put("offerId", offerId);
                byte[] doneBytes = doneHeader.toString().getBytes(StandardCharsets.UTF_8);
                out.write(ByteBuffer.allocate(4).putInt(doneBytes.length).array());
                out.write(doneBytes);
                out.flush();

                activeSockets.remove(offerId);
                JSObject result = new JSObject();
                result.put("offerId", offerId);
                result.put("direction", "send");
                result.put("totalBytes", transferredBytes);
                result.put("durationMs", Math.max(1, System.currentTimeMillis() - startedAt));
                notifyListeners("tcpComplete", result);
                call.resolve(result);
            } catch (Exception err) {
                activeSockets.remove(offerId);
                String msg = err.getMessage() != null ? err.getMessage() : "TCP send failed";
                JSObject e = new JSObject();
                e.put("offerId", offerId);
                e.put("error", msg);
                notifyListeners("tcpError", e);
                call.reject(msg);
            } finally {
                if (startedService) endTransferService();
                try { socket.close(); } catch (Exception ignored) {}
            }
        });
    }
}
