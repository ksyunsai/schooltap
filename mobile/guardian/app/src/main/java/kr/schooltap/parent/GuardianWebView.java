package kr.schooltap.parent;

import android.content.Context;
import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

/** A single bundled document. Native enrollment, credentials and networking stay in GuardianLink. */
final class GuardianWebView extends WebView {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final String DIRECTORY = "/guardian-home/";
    private static final String HOME = ORIGIN + DIRECTORY + "index.html";
    private static final String CSP = "default-src 'none'; script-src 'self'; style-src 'self'; " +
            "img-src 'self' data: https://tile.openstreetmap.org; connect-src 'none'; frame-src 'none'; worker-src 'none'; " +
            "object-src 'none'; form-action 'none'; base-uri 'none'";
    interface Host {
        void action(GuardianWebView source, Uri uri);
        void failed(GuardianWebView source);
    }

    final String binding;
    private final Host host;
    private String state;
    private boolean ready;

    GuardianWebView(Context context, String binding, Host host) {
        super(context);
        this.binding = binding;
        this.host = host;
        setSaveEnabled(false);
        setSaveFromParentEnabled(false);
        WebSettings settings = getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setDomStorageEnabled(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUserAgentString(settings.getUserAgentString() + " SchoolTapGuardian/" + BuildConfig.VERSION_NAME +
                " (+https://ksyunsai.github.io/schooltap/)");
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false);
        setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return asset(request);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if (ready && request.isForMainFrame() && HOME.equals(getUrl()) &&
                        "schooltap-home".equals(target.getScheme())) post(() -> host.action(GuardianWebView.this,target));
                return true;
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!HOME.equals(url) || !HOME.equals(getUrl())) return;
                evaluateJavascript("!!window.SchoolTapHome && typeof window.SchoolTapHome.render === 'function'", result -> {
                    if (!"true".equals(result)) { host.failed(GuardianWebView.this); return; }
                    ready = true;
                    deliver();
                });
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (HOME.equals(request.getUrl().toString())) post(() -> host.failed(GuardianWebView.this));
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && HOME.equals(request.getUrl().toString()))
                    post(() -> host.failed(GuardianWebView.this));
            }
            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                post(() -> host.failed(GuardianWebView.this));
                return true;
            }
        });
    }

    void open() { loadUrl(HOME); }

    private WebResourceResponse asset(WebResourceRequest request) {
        Uri uri = request.getUrl();
        String path = uri.getEncodedPath();
        // This sole network resource is requested only after the guardian opens a street map.
        if ("GET".equals(request.getMethod()) && !request.isForMainFrame() && "https".equals(uri.getScheme()) &&
                "tile.openstreetmap.org".equals(uri.getEncodedAuthority()) && path != null &&
                path.matches("/[0-9]{1,2}/[0-9]{1,6}/[0-9]{1,6}\\.png") && uri.getEncodedQuery() == null) return null;
        if ("GET".equals(request.getMethod()) && "https".equals(uri.getScheme()) &&
                "appassets.androidplatform.net".equals(uri.getEncodedAuthority()) &&
                path != null && path.startsWith(DIRECTORY) && uri.getEncodedQuery() == null) {
            String file = path.substring(DIRECTORY.length());
            String mime;
            switch (file) {
                case "index.html": mime = "text/html"; break;
                case "home.css": mime = "text/css"; break;
                case "bus-map.js":
                case "home.js": mime = "application/javascript"; break;
                default: return unavailable();
            }
            try {
                InputStream input = getContext().getAssets().open("guardian-home/" + file);
                Map<String,String> headers = new HashMap<>();
                headers.put("Content-Security-Policy", CSP);
                headers.put("X-Content-Type-Options", "nosniff");
                headers.put("Cache-Control", "no-store");
                return new WebResourceResponse(mime, "UTF-8", 200, "OK", headers, input);
            } catch (IOException missing) { return unavailable(); }
        }
        return unavailable();
    }

    private static WebResourceResponse unavailable() {
        return new WebResourceResponse("text/plain","UTF-8",404,"Not Found",
                java.util.Collections.emptyMap(),new ByteArrayInputStream(new byte[0]));
    }

    void render(JSONObject value) {
        state = JSONObject.quote(value.toString()).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
        deliver();
    }

    private void deliver() {
        if (!ready || state == null || !HOME.equals(getUrl())) return;
        String snapshot = state;
        evaluateJavascript("(function(){window.SchoolTapHome.render(JSON.parse(" + snapshot + "));return true;})()",
                rendered -> { if (ready && snapshot.equals(state) && !"true".equals(rendered)) host.failed(this); });
    }

    void stopResult(String child, boolean success) {
        if (ready && HOME.equals(getUrl())) evaluateJavascript("window.SchoolTapHome.stopResult(" +
                JSONObject.quote(child) + "," + success + ")", null);
    }

    void locationResult(String child, Double lat, Double lon) {
        if (ready && HOME.equals(getUrl())) evaluateJavascript("window.SchoolTapHome.locationResult(" +
                JSONObject.quote(child) + "," + lat + "," + lon + ")", null);
    }

    void back(Runnable exit) {
        if (!ready || !HOME.equals(getUrl())) { exit.run(); return; }
        evaluateJavascript("!!(window.SchoolTapHome && window.SchoolTapHome.back && window.SchoolTapHome.back())",
                result -> { if (!"true".equals(result)) exit.run(); });
    }

    void release() {
        ready = false;
        state = null;
        setWebViewClient(null);
        destroy();
    }
}
