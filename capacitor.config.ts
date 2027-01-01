import type { CapacitorConfig } from '@capacitor/cli';

// Android shell for "Ashen Oath": bundles the built game (dist/) inside a WebView so friends can
// install it on a phone and join a PC host over the local Wi-Fi. The phone never hosts — it joins
// the host's LAN address (http/ws), which is why the webview runs on a plain http scheme with
// cleartext traffic allowed.
const config: CapacitorConfig = {
  appId: 'com.ashenoath.game',
  appName: 'Ashen Oath',
  webDir: 'dist',
  server: {
    androidScheme: 'http',
    cleartext: true,
  },
};

export default config;
