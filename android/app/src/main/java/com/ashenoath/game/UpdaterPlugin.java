package com.ashenoath.game;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Ashen Oath — Android self-update bridge.
 *
 * The web layer (src/update.ts) spots a newer release on the GitHub Releases feed and calls
 * Updater.install({ url, version }). This plugin downloads the APK into the app cache and opens
 * Android's own package installer for it. Android never lets an app install silently, so the
 * player gets the standard "Install update?" prompt (and, once, the "allow installs from this
 * source" switch the first time).
 */
@CapacitorPlugin(name = "Updater")
public class UpdaterPlugin extends Plugin {
    private static final String APK_NAME = "ashen-oath.apk";
    private volatile boolean busy = false;

    @PluginMethod
    public void install(final PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("Missing update address.");
            return;
        }
        final Context ctx = getContext();

        if (!ctx.getPackageManager().canRequestPackageInstalls()) {
            // Send the player to the one-time "Install unknown apps" switch for this app.
            try {
                Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.getPackageName()));
                settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(settings);
            } catch (Exception ignored) {
                // If the settings screen cannot be opened, the system installer will prompt instead.
            }
            call.reject("Allow Ashen Oath to install apps, then tap Update again.");
            return;
        }
        if (busy) {
            call.reject("Already downloading an update.");
            return;
        }
        busy = true;

        new Thread(() -> {
            try {
                File base = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (base == null) base = ctx.getCacheDir();
                File dir = new File(base, "updates");
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("Could not create the update folder.");
                File tmp = new File(dir, APK_NAME + ".part");
                File apk = new File(dir, APK_NAME);
                long total = download(url, tmp, 0);
                if (tmp.length() < 1024L * 1024L) throw new IllegalStateException("The downloaded update is not an installer.");
                if (total > 0 && tmp.length() != total) throw new IllegalStateException("The update download was cut short.");
                if (apk.exists()) //noinspection ResultOfMethodCallIgnored
                    apk.delete();
                if (!tmp.renameTo(apk)) throw new IllegalStateException("Could not store the update.");

                Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apk);
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(intent);

                getActivity().runOnUiThread(call::resolve);
            } catch (Exception e) {
                String msg = e.getMessage() != null ? e.getMessage() : "Update download failed.";
                getActivity().runOnUiThread(() -> call.reject(msg));
            } finally {
                busy = false;
            }
        }, "ashen-updater").start();
    }

    /** Follows GitHub's redirect to the asset host; returns the expected byte count (or -1). */
    private long download(String url, File out, int depth) throws Exception {
        if (depth > 5) throw new IllegalStateException("Too many redirects.");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(20000);
        conn.setReadTimeout(30000);
        conn.setRequestProperty("User-Agent", "Ashen-Oath-Updater");
        int code = conn.getResponseCode();
        if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
            String next = conn.getHeaderField("Location");
            conn.disconnect();
            if (next == null) throw new IllegalStateException("Redirect without a target.");
            return download(next, out, depth + 1);
        }
        if (code != 200) {
            conn.disconnect();
            throw new IllegalStateException("Download failed (HTTP " + code + ").");
        }
        long total = conn.getContentLengthLong();
        long done = 0;
        long lastNotify = 0;
        try (InputStream in = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(out)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                fos.write(buf, 0, n);
                done += n;
                long now = System.currentTimeMillis();
                if (total > 0 && now - lastNotify > 200) {
                    lastNotify = now;
                    JSObject data = new JSObject();
                    data.put("progress", (double) done / (double) total);
                    notifyListeners("progress", data);
                }
            }
            fos.flush();
        } finally {
            conn.disconnect();
        }
        return total;
    }
}
