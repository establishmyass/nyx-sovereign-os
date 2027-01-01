/*
 * Nyx Sovereign OS 6.0 — Native Linux Desktop Shell (MIT License)
 * Zero Electron, zero Node.js, pure GTK4 + WebKitGTK 6.0 (or GTK3 + WebKit2GTK 4.1 fallback).
 */

#include "address_check.h"
#include <errno.h>
#include <gtk/gtk.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#if defined(NYX_WEBKIT6)
#include <webkit/webkit.h>
#elif defined(NYX_WEBKIT41)
#include <webkit2/webkit2.h>
#else
#error "Compile with -DNYX_WEBKIT6 (GTK4 + webkitgtk-6.0) or -DNYX_WEBKIT41 (GTK3 + webkit2gtk-4.1)"
#endif

#define NYX_VERSION "8.0.0"

typedef struct {
    GtkApplication *app;
    GtkWidget *window;
    GtkWidget *stack;
    GtkWidget *connect_box;
    GtkWidget *server_entry;
    GtkWidget *claim_entry;
    GtkWidget *error_label;
    GtkWidget *web_container;
    WebKitWebView *webview;
    char server_origin[512];
    char pending_url[1024];
    int toggle_sock_fd;
} NyxDesktop;

static NyxDesktop g_desk = {0};

static void ensure_dir_0700(const char *path) {
    char tmp[1024];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            mkdir(tmp, 0700);
            *p = '/';
        }
    }
    mkdir(tmp, 0700);
    chmod(tmp, 0700);
}

static void config_file_path(char *out, size_t cap) {
    const char *xdg = getenv("XDG_CONFIG_HOME");
    const char *home = getenv("HOME");
    if (xdg && *xdg) snprintf(out, cap, "%s/nyx-desktop/settings.conf", xdg);
    else snprintf(out, cap, "%s/.config/nyx-desktop/settings.conf", home ? home : "/tmp");
}

static void data_dir_path(char *out, size_t cap) {
    const char *xdg = getenv("XDG_DATA_HOME");
    const char *home = getenv("HOME");
    if (xdg && *xdg) snprintf(out, cap, "%s/nyx-desktop/webdata", xdg);
    else snprintf(out, cap, "%s/.local/share/nyx-desktop/webdata", home ? home : "/tmp");
}

static void load_saved_origin(void) {
    char path[1024];
    config_file_path(path, sizeof(path));
    FILE *f = fopen(path, "r");
    if (!f) return;
    char line[512];
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "server=", 7) == 0) {
            char norm[512], err[128];
            if (nyx_normalize_server_origin(line + 7, norm, sizeof(norm), err, sizeof(err))) {
                snprintf(g_desk.server_origin, sizeof(g_desk.server_origin), "%s", norm);
            }
        }
    }
    fclose(f);
}

static void save_origin(const char *origin) {
    char path[1024], dir[1024];
    config_file_path(path, sizeof(path));
    snprintf(dir, sizeof(dir), "%s", path);
    char *slash = strrchr(dir, '/');
    if (slash) {
        *slash = '\0';
        ensure_dir_0700(dir);
    }
    FILE *f = fopen(path, "w");
    if (!f) return;
    fprintf(f, "server=%s\n", origin);
    fclose(f);
    chmod(path, 0600);
}

static void open_external_url(const char *url) {
    if (!nyx_may_open_outside(url)) return;
    g_app_info_launch_default_for_uri(url, NULL, NULL);
}

static gboolean on_decide_policy(WebKitWebView *wv, WebKitPolicyDecision *decision,
                                 WebKitPolicyDecisionType type, gpointer user_data) {
    (void)wv; (void)user_data;
    if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION ||
        type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) {
        WebKitNavigationPolicyDecision *nav = WEBKIT_NAVIGATION_POLICY_DECISION(decision);
        WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(nav);
        WebKitURIRequest *req = webkit_navigation_action_get_request(action);
        const char *uri = webkit_uri_request_get_uri(req);
        if (type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION || !nyx_is_on_server(uri, g_desk.server_origin)) {
            webkit_policy_decision_ignore(decision);
            if (uri) open_external_url(uri);
            return TRUE;
        }
    }
    return FALSE;
}

static void show_connect_screen(void) {
    gtk_stack_set_visible_child_name(GTK_STACK(g_desk.stack), "connect");
    if (g_desk.server_origin[0] != '\0') {
#if defined(NYX_WEBKIT6)
        gtk_editable_set_text(GTK_EDITABLE(g_desk.server_entry), g_desk.server_origin);
#else
        gtk_entry_set_text(GTK_ENTRY(g_desk.server_entry), g_desk.server_origin);
#endif
    }
}

static void on_shell_script_msg(WebKitUserContentManager *ucm,
#if defined(NYX_WEBKIT6)
                                JSCValue *value,
#else
                                WebKitJavascriptResult *res,
#endif
                                gpointer user_data) {
    (void)ucm; (void)user_data;
#if defined(NYX_WEBKIT6)
    char *str = jsc_value_to_string(value);
#else
    JSCValue *val = webkit_javascript_result_get_js_value(res);
    char *str = jsc_value_to_string(val);
#endif
    if (str) {
        if (strcmp(str, "switch-server") == 0) {
            show_connect_screen();
        } else if (strncmp(str, "notify:", 7) == 0 && g_desk.app) {
            GNotification *note = g_notification_new("Nyx Sovereign OS");
            g_notification_set_body(note, str + 7);
            g_application_send_notification(G_APPLICATION(g_desk.app), "nyx-alert", note);
            g_object_unref(note);
        }
        g_free(str);
    }
}

static void open_server_url(const char *origin, const char *initial_url) {
    snprintf(g_desk.server_origin, sizeof(g_desk.server_origin), "%s", origin);
    save_origin(origin);

    WebKitUserContentManager *ucm = webkit_web_view_get_user_content_manager(g_desk.webview);
    webkit_user_content_manager_remove_all_scripts(ucm);
    char js[1024];
    snprintf(js, sizeof(js),
        "window.nyxDesktop = Object.freeze({"
        "  shell: 'linux-appimage', version: '%s', server: '%s',"
        "  switchServer: function(){ window.webkit.messageHandlers.nyxShell.postMessage('switch-server'); },"
        "  notify: function(o){ window.webkit.messageHandlers.nyxShell.postMessage('notify:' + String((o && (o.body || o.title)) || 'Alert')); }"
        "});", NYX_VERSION, origin);
    WebKitUserScript *script = webkit_user_script_new(
        js, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
    webkit_user_content_manager_add_script(ucm, script);
    webkit_user_script_unref(script);

    gtk_stack_set_visible_child_name(GTK_STACK(g_desk.stack), "web");
    webkit_web_view_load_uri(g_desk.webview, (initial_url && *initial_url) ? initial_url : origin);
}

static void on_connect_clicked(GtkButton *btn, gpointer user_data) {
    (void)btn; (void)user_data;
#if defined(NYX_WEBKIT6)
    const char *raw_server = gtk_editable_get_text(GTK_EDITABLE(g_desk.server_entry));
    const char *raw_claim = gtk_editable_get_text(GTK_EDITABLE(g_desk.claim_entry));
#else
    const char *raw_server = gtk_entry_get_text(GTK_ENTRY(g_desk.server_entry));
    const char *raw_claim = gtk_entry_get_text(GTK_ENTRY(g_desk.claim_entry));
#endif
    char norm[512], err[256];
    if (!nyx_normalize_server_origin(raw_server, norm, sizeof(norm), err, sizeof(err))) {
        gtk_label_set_text(GTK_LABEL(g_desk.error_label), err);
        return;
    }
    gtk_label_set_text(GTK_LABEL(g_desk.error_label), "");

    /* Optional one-time private claim link is used once in memory and NEVER saved to disk. */
    char target[1024];
    if (raw_claim && *raw_claim) {
        if (nyx_is_on_server(raw_claim, norm)) {
            snprintf(target, sizeof(target), "%s", raw_claim);
        } else if (strstr(raw_claim, "://") == NULL && !nyx_has_unsafe_chars(raw_claim)) {
            snprintf(target, sizeof(target), "%s/?claim=%s", norm, raw_claim);
        } else {
            gtk_label_set_text(GTK_LABEL(g_desk.error_label), "Private claim link must match the server address above.");
            return;
        }
#if defined(NYX_WEBKIT6)
        gtk_editable_set_text(GTK_EDITABLE(g_desk.claim_entry), "");
#else
        gtk_entry_set_text(GTK_ENTRY(g_desk.claim_entry), "");
#endif
    } else {
        snprintf(target, sizeof(target), "%s/", norm);
    }
    open_server_url(norm, target);
}

static void apply_nocturne_css(void) {
    const char *css =
        "window { background-color: #121214; color: #f4f3f1; }"
        ".nyx-card { background-color: #1d1d20; border: 1px solid rgba(255,255,255,0.09); border-radius: 18px; padding: 28px; }"
        ".nyx-title { font-size: 22px; font-weight: 700; color: #f4f3f1; letter-spacing: 1px; }"
        ".nyx-sub { font-size: 12px; color: #a5a4ab; }"
        ".nyx-err { color: #ff9686; font-size: 12px; }"
        ".nyx-btn { background: #c9985f; color: #1a1510; font-weight: 700; border-radius: 12px; padding: 10px 18px; }";
    GtkCssProvider *prov = gtk_css_provider_new();
#if defined(NYX_WEBKIT6)
    gtk_css_provider_load_from_string(prov, css);
    gtk_style_context_add_provider_for_display(gdk_display_get_default(), GTK_STYLE_PROVIDER(prov), GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
#else
    gtk_css_provider_load_from_data(prov, css, -1, NULL);
    gtk_style_context_add_provider_for_screen(gdk_screen_get_default(), GTK_STYLE_PROVIDER(prov), GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
#endif
    g_object_unref(prov);
}

static void on_activate(GtkApplication *app, gpointer user_data) {
    (void)user_data;
    if (g_desk.window) {
        gtk_window_present(GTK_WINDOW(g_desk.window));
        return;
    }
    apply_nocturne_css();
    g_desk.app = app;
    g_desk.window = gtk_application_window_new(app);
    gtk_window_set_title(GTK_WINDOW(g_desk.window), "Nyx Sovereign OS");
    gtk_window_set_default_size(GTK_WINDOW(g_desk.window), 1280, 820);

    g_desk.stack = gtk_stack_new();
    gtk_stack_set_transition_type(GTK_STACK(g_desk.stack), GTK_STACK_TRANSITION_TYPE_CROSSFADE);

    /* Nocturne Obsidian Connect Screen */
    GtkWidget *center = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
    gtk_widget_set_halign(center, GTK_ALIGN_CENTER);
    gtk_widget_set_valign(center, GTK_ALIGN_CENTER);

    GtkWidget *card = gtk_box_new(GTK_ORIENTATION_VERTICAL, 12);
    gtk_widget_set_size_request(card, 440, -1);
#if defined(NYX_WEBKIT6)
    gtk_widget_add_css_class(card, "nyx-card");
#else
    gtk_style_context_add_class(gtk_widget_get_style_context(card), "nyx-card");
#endif

    GtkWidget *title = gtk_label_new("NYX SOVEREIGN OS");
    GtkWidget *sub = gtk_label_new("Post-Quantum Native Linux Shell · ML-KEM-1024 · ML-DSA-87");
    GtkWidget *lbl1 = gtk_label_new("Server Address (https://...)");
    gtk_widget_set_halign(lbl1, GTK_ALIGN_START);
    g_desk.server_entry = gtk_entry_new();
    gtk_entry_set_placeholder_text(GTK_ENTRY(g_desk.server_entry), "https://nyx.example.com");

    GtkWidget *lbl2 = gtk_label_new("Private First-Owner Claim Link (Optional, never stored)");
    gtk_widget_set_halign(lbl2, GTK_ALIGN_START);
    g_desk.claim_entry = gtk_entry_new();
    gtk_entry_set_visibility(GTK_ENTRY(g_desk.claim_entry), FALSE);
    gtk_entry_set_placeholder_text(GTK_ENTRY(g_desk.claim_entry), "https://nyx.example.com/?claim=...");

    g_desk.error_label = gtk_label_new("");
    GtkWidget *btn = gtk_button_new_with_label("Connect to Sovereign Core");
#if defined(NYX_WEBKIT6)
    gtk_widget_add_css_class(title, "nyx-title");
    gtk_widget_add_css_class(sub, "nyx-sub");
    gtk_widget_add_css_class(g_desk.error_label, "nyx-err");
    gtk_widget_add_css_class(btn, "nyx-btn");
    gtk_box_append(GTK_BOX(card), title);
    gtk_box_append(GTK_BOX(card), sub);
    gtk_box_append(GTK_BOX(card), lbl1);
    gtk_box_append(GTK_BOX(card), g_desk.server_entry);
    gtk_box_append(GTK_BOX(card), lbl2);
    gtk_box_append(GTK_BOX(card), g_desk.claim_entry);
    gtk_box_append(GTK_BOX(card), g_desk.error_label);
    gtk_box_append(GTK_BOX(card), btn);
    gtk_box_append(GTK_BOX(center), card);
#else
    gtk_style_context_add_class(gtk_widget_get_style_context(title), "nyx-title");
    gtk_style_context_add_class(gtk_widget_get_style_context(sub), "nyx-sub");
    gtk_style_context_add_class(gtk_widget_get_style_context(g_desk.error_label), "nyx-err");
    gtk_style_context_add_class(gtk_widget_get_style_context(btn), "nyx-btn");
    gtk_box_pack_start(GTK_BOX(card), title, FALSE, FALSE, 4);
    gtk_box_pack_start(GTK_BOX(card), sub, FALSE, FALSE, 4);
    gtk_box_pack_start(GTK_BOX(card), lbl1, FALSE, FALSE, 2);
    gtk_box_pack_start(GTK_BOX(card), g_desk.server_entry, FALSE, FALSE, 2);
    gtk_box_pack_start(GTK_BOX(card), lbl2, FALSE, FALSE, 2);
    gtk_box_pack_start(GTK_BOX(card), g_desk.claim_entry, FALSE, FALSE, 2);
    gtk_box_pack_start(GTK_BOX(card), g_desk.error_label, FALSE, FALSE, 2);
    gtk_box_pack_start(GTK_BOX(card), btn, FALSE, FALSE, 8);
    gtk_box_pack_start(GTK_BOX(center), card, TRUE, FALSE, 0);
#endif
    g_signal_connect(btn, "clicked", G_CALLBACK(on_connect_clicked), NULL);

    /* Persistent isolated WebKit session (preserves WebCrypto IndexedDB PQ approval keys & cookies) */
    char ddir[1024], cdir[1024];
    data_dir_path(ddir, sizeof(ddir));
    snprintf(cdir, sizeof(cdir), "%s/cache", ddir);
    ensure_dir_0700(ddir);
    ensure_dir_0700(cdir);

    WebKitUserContentManager *ucm = webkit_user_content_manager_new();
#if defined(NYX_WEBKIT6)
    webkit_user_content_manager_register_script_message_handler(ucm, "nyxShell", NULL);
    WebKitNetworkSession *ns = webkit_network_session_new(ddir, cdir);
    g_desk.webview = WEBKIT_WEB_VIEW(g_object_new(
        WEBKIT_TYPE_WEB_VIEW,
        "network-session", ns,
        "user-content-manager", ucm,
        NULL));
    g_object_unref(ns);
#else
    webkit_user_content_manager_register_script_message_handler(ucm, "nyxShell");
    WebKitWebsiteDataManager *wdm = webkit_website_data_manager_new(
        "base-data-directory", ddir, "base-cache-directory", cdir, NULL);
    WebKitWebContext *ctx = webkit_web_context_new_with_website_data_manager(wdm);
    g_desk.webview = WEBKIT_WEB_VIEW(webkit_web_view_new_with_context(ctx));
    g_object_unref(ctx);
    g_object_unref(wdm);
#endif
    g_signal_connect(ucm, "script-message-received::nyxShell", G_CALLBACK(on_shell_script_msg), NULL);
    g_signal_connect(g_desk.webview, "decide-policy", G_CALLBACK(on_decide_policy), NULL);

    WebKitSettings *ws = webkit_web_view_get_settings(g_desk.webview);
    webkit_settings_set_enable_javascript(ws, TRUE);
    webkit_settings_set_enable_html5_local_storage(ws, TRUE);
    webkit_settings_set_enable_html5_database(ws, TRUE);
    webkit_settings_set_user_agent_with_application_details(ws, "NyxDesktop", NYX_VERSION);

    gtk_stack_add_named(GTK_STACK(g_desk.stack), center, "connect");
    gtk_stack_add_named(GTK_STACK(g_desk.stack), GTK_WIDGET(g_desk.webview), "web");

#if defined(NYX_WEBKIT6)
    gtk_window_set_child(GTK_WINDOW(g_desk.window), g_desk.stack);
#else
    gtk_container_add(GTK_CONTAINER(g_desk.window), g_desk.stack);
#endif

    load_saved_origin();
    if (g_desk.pending_url[0] != '\0') {
        char norm[512], err[128];
        if (nyx_normalize_server_origin(g_desk.pending_url, norm, sizeof(norm), err, sizeof(err))) {
            open_server_url(norm, g_desk.pending_url);
        } else {
            show_connect_screen();
        }
    } else if (g_desk.server_origin[0] != '\0') {
        open_server_url(g_desk.server_origin, g_desk.server_origin);
    } else {
        show_connect_screen();
    }

#if defined(NYX_WEBKIT6)
    gtk_window_present(GTK_WINDOW(g_desk.window));
#else
    gtk_widget_show_all(g_desk.window);
#endif
}

static int on_command_line(GApplication *app, GApplicationCommandLine *cmdline, gpointer user_data) {
    (void)user_data;
    int argc = 0;
    char **argv = g_application_command_line_get_arguments(cmdline, &argc);
    bool toggle = false, sw = false;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--toggle") == 0) toggle = true;
        else if (strcmp(argv[i], "--switch-server") == 0) sw = true;
        else if (strncmp(argv[i], "https://", 8) == 0 || strncmp(argv[i], "http://", 7) == 0) {
            snprintf(g_desk.pending_url, sizeof(g_desk.pending_url), "%s", argv[i]);
        }
    }
    g_strfreev(argv);

    if (!g_desk.window) {
        g_application_activate(app);
    } else if (toggle) {
        if (gtk_widget_get_visible(g_desk.window)) gtk_widget_set_visible(g_desk.window, FALSE);
        else gtk_window_present(GTK_WINDOW(g_desk.window));
    } else {
        gtk_window_present(GTK_WINDOW(g_desk.window));
    }
    if (sw && g_desk.stack) show_connect_screen();
    return 0;
}

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--version") == 0) {
            printf("Nyx Sovereign OS Desktop %s (Native GTK+WebKit)\n", NYX_VERSION);
            return 0;
        }
    }
#if defined(NYX_WEBKIT6)
    GtkApplication *app = gtk_application_new("os.nyx.desktop", G_APPLICATION_HANDLES_COMMAND_LINE);
#else
    GtkApplication *app = gtk_application_new("os.nyx.desktop", G_APPLICATION_HANDLES_COMMAND_LINE);
#endif
    g_signal_connect(app, "activate", G_CALLBACK(on_activate), NULL);
    g_signal_connect(app, "command-line", G_CALLBACK(on_command_line), NULL);
    int status = g_application_run(G_APPLICATION(app), argc, argv);
    g_object_unref(app);
    return status;
}
