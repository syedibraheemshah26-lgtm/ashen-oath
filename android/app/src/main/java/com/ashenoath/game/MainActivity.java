package com.ashenoath.game;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Local (in-app) plugin for self-updates: downloads the new APK and opens the installer.
        registerPlugin(UpdaterPlugin.class);
        // Local (in-app) LAN server: lets the phone host games (and run Training) with no PC.
        registerPlugin(LanServerPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
