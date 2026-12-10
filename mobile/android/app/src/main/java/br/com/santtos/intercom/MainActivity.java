package br.com.santtos.intercom;

import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

/**
 * Intercom: o áudio sai pelo alto-falante (e não pelo fone de ouvido do aparelho, que deixa o
 * volume baixo) e muda sozinho para fone com fio, USB ou Bluetooth quando conectado.
 * Os botões de volume controlam o volume da comunicação.
 */
public class MainActivity extends BridgeActivity {
    private AudioManager audioManager;

    private final AudioDeviceCallback deviceCallback = new AudioDeviceCallback() {
        @Override
        public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) { routeAudio(); }

        @Override
        public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) { routeAudio(); }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        setVolumeControlStream(AudioManager.STREAM_VOICE_CALL);
        if (audioManager != null) audioManager.registerAudioDeviceCallback(deviceCallback, null);
        // Se o Android encerrar o processo do WebView (falta de memória, por exemplo), reabre a tela
        // em vez de fechar o app inteiro. O intercom reconecta sozinho ao recarregar.
        if (bridge != null) {
            bridge.addWebViewListener(new WebViewListener() {
                @Override
                public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
                    Log.w("SanttosIntercom", "WebView encerrado (crash=" + detail.didCrash() + "); recriando a tela.");
                    runOnUiThread(MainActivity.this::recreate);
                    return true;
                }
            });
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        routeAudio();
    }

    @Override
    public void onDestroy() {
        if (audioManager != null) {
            audioManager.unregisterAudioDeviceCallback(deviceCallback);
            if (Build.VERSION.SDK_INT >= 31) audioManager.clearCommunicationDevice();
            else audioManager.setSpeakerphoneOn(false);
            audioManager.setMode(AudioManager.MODE_NORMAL);
        }
        super.onDestroy();
    }

    private static int priority(int type) {
        if (Build.VERSION.SDK_INT >= 31 && type == AudioDeviceInfo.TYPE_BLE_HEADSET) return 5;
        switch (type) {
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: return 4;
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_USB_HEADSET: return 3;
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return 1;
            default: return 0;
        }
    }

    private void routeAudio() {
        if (audioManager == null) return;
        try {
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= 31) {
                AudioDeviceInfo best = null;
                for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                    if (priority(device.getType()) > 0 && (best == null || priority(device.getType()) > priority(best.getType()))) best = device;
                }
                if (best != null) audioManager.setCommunicationDevice(best);
            } else {
                boolean headset = false;
                for (AudioDeviceInfo device : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    if (priority(device.getType()) >= 3) headset = true;
                }
                audioManager.setSpeakerphoneOn(!headset);
            }
        } catch (RuntimeException error) {
            android.util.Log.w("SanttosIntercom", "Falha ao rotear o áudio", error);
        }
    }
}
