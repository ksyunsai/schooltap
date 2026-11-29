package kr.schooltap.admin;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.KeyStoreException;
import java.security.SecureRandom;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class DeviceAccess {
    private static final String ALIAS = "schooltap.admin.access.v1";
    private final SharedPreferences prefs;

    DeviceAccess(Context context) {
        prefs = context.getSharedPreferences("admin_access", Context.MODE_PRIVATE);
    }

    private KeyStore keyStore() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    private SecretKey key(boolean create) throws Exception {
        SecretKey existing = (SecretKey) keyStore().getKey(ALIAS, null);
        if (existing != null) return existing;
        if (!create) throw new KeyStoreException("Missing device key");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    String read() {
        try {
            return readValue("");
        } catch (Exception e) {
            clear();
            return null;
        }
    }

    void save(String credential) throws Exception {
        saveValue("", credential);
    }

    // Keep a stable proof for idempotent retries, including after an app restart.
    synchronized String installationSecret() throws Exception {
        String secret = readValue("claim_");
        if (secret == null) {
            byte[] random = new byte[32];
            new SecureRandom().nextBytes(random);
            secret = Base64.encodeToString(random, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            saveValue("claim_", secret);
        }
        return secret;
    }

    private String readValue(String prefix) throws Exception {
        String iv = prefs.getString(prefix + "iv", null);
        String text = prefs.getString(prefix + "ciphertext", null);
        if (iv == null || text == null) return null;
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false),
                new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
        return new String(cipher.doFinal(Base64.decode(text, Base64.NO_WRAP)), StandardCharsets.UTF_8);
    }

    private void saveValue(String prefix, String value) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        if (!prefs.edit().putString(prefix + "iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .putString(prefix + "ciphertext", Base64.encodeToString(encrypted, Base64.NO_WRAP)).commit())
            throw new GeneralSecurityException("Could not persist device authorization");
    }

    void clear() {
        prefs.edit().clear().apply();
        try { keyStore().deleteEntry(ALIAS); } catch (Exception ignored) { }
    }
}
