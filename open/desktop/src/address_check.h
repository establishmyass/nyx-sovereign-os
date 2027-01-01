/* Nyx Sovereign OS Desktop — Strict Origin & URL Safety Validator (MIT License) */
#ifndef NYX_ADDRESS_CHECK_H
#define NYX_ADDRESS_CHECK_H

#include <ctype.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

static bool nyx_has_unsafe_chars(const char *s) {
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p <= 0x20 || *p == 0x7f || *p == '\\' || *p == '"' || *p == '\'' || *p == '`' || *p == '<' || *p == '>' || *p == ';') {
            return true;
        }
    }
    return false;
}

static bool nyx_is_localhost_host(const char *host, size_t len) {
    if (len == 9 && strncasecmp(host, "localhost", 9) == 0) return true;
    if (len == 9 && strncmp(host, "127.0.0.1", 9) == 0) return true;
    if (len == 5 && strncmp(host, "[::1]", 5) == 0) return true;
    return false;
}

/* Normalizes user-typed server address into strict origin (e.g. "https://nyx.example.com").
 * Rejects cleartext HTTP for remote hosts, credentials, control chars, and invalid ports. */
static bool nyx_normalize_server_origin(const char *raw, char *out, size_t out_cap, char *err_buf, size_t err_cap) {
    if (!raw || !out || out_cap < 32) return false;
    while (*raw && isspace((unsigned char)*raw)) raw++;
    size_t len = strlen(raw);
    while (len > 0 && isspace((unsigned char)raw[len - 1])) len--;
    if (len == 0) {
        snprintf(err_buf, err_cap, "Enter your Nyx server address (e.g. nyx.example.com).");
        return false;
    }
    char trimmed[1024];
    if (len >= sizeof(trimmed)) {
        snprintf(err_buf, err_cap, "Server address is too long.");
        return false;
    }
    memcpy(trimmed, raw, len);
    trimmed[len] = '\0';
    if (nyx_has_unsafe_chars(trimmed)) {
        snprintf(err_buf, err_cap, "Remove hidden control characters or backslashes.");
        return false;
    }

    const char *scheme = "https";
    const char *rest = trimmed;
    bool explicit_scheme = false;
    const char *sep = strstr(trimmed, "://");
    if (sep) {
        explicit_scheme = true;
        size_t slen = (size_t)(sep - trimmed);
        if (slen == 5 && strncasecmp(trimmed, "https", 5) == 0) {
            scheme = "https";
        } else if (slen == 4 && strncasecmp(trimmed, "http", 4) == 0) {
            scheme = "http";
        } else {
            snprintf(err_buf, err_cap, "Only https:// addresses are allowed.");
            return false;
        }
        rest = sep + 3;
    }

    if (*rest == '\0' || *rest == '/' || *rest == '?' || *rest == '#') {
        snprintf(err_buf, err_cap, "Missing server hostname.");
        return false;
    }
    const char *end_auth = rest;
    while (*end_auth && *end_auth != '/' && *end_auth != '?' && *end_auth != '#') end_auth++;
    size_t auth_len = (size_t)(end_auth - rest);
    if (auth_len == 0 || auth_len > 260) {
        snprintf(err_buf, err_cap, "Invalid server hostname.");
        return false;
    }
    if (memchr(rest, '@', auth_len) != NULL) {
        snprintf(err_buf, err_cap, "Credentials are not allowed in the server address.");
        return false;
    }

    /* Split host and optional port */
    const char *host_start = rest;
    size_t host_len = auth_len;
    const char *port_start = NULL;
    size_t port_len = 0;
    if (*rest == '[') {
        const char *rb = memchr(rest, ']', auth_len);
        if (!rb) {
            snprintf(err_buf, err_cap, "Malformed IPv6 host.");
            return false;
        }
        host_len = (size_t)(rb - rest + 1);
        if (rb + 1 < end_auth) {
            if (*(rb + 1) != ':') {
                snprintf(err_buf, err_cap, "Malformed host/port.");
                return false;
            }
            port_start = rb + 2;
            port_len = (size_t)(end_auth - port_start);
        }
    } else {
        const char *colon = memchr(rest, ':', auth_len);
        if (colon) {
            host_len = (size_t)(colon - rest);
            port_start = colon + 1;
            port_len = (size_t)(end_auth - port_start);
        }
    }
    if (host_len == 0) {
        snprintf(err_buf, err_cap, "Missing server hostname.");
        return false;
    }
    if (port_start) {
        if (port_len == 0 || port_len > 5) {
            snprintf(err_buf, err_cap, "Invalid port number.");
            return false;
        }
        int pval = 0;
        for (size_t i = 0; i < port_len; i++) {
            if (!isdigit((unsigned char)port_start[i])) {
                snprintf(err_buf, err_cap, "Port must be numeric.");
                return false;
            }
            pval = pval * 10 + (port_start[i] - '0');
        }
        if (pval <= 0 || pval > 65535) {
            snprintf(err_buf, err_cap, "Port out of range.");
            return false;
        }
    }

    bool local = nyx_is_localhost_host(host_start, host_len);
    if (!explicit_scheme && local) {
        scheme = "http";
    }
    if (strcmp(scheme, "http") == 0 && !local) {
        snprintf(err_buf, err_cap, "Remote servers require https:// encryption.");
        return false;
    }

    char lower_auth[300];
    for (size_t i = 0; i < auth_len; i++) {
        lower_auth[i] = (char)tolower((unsigned char)rest[i]);
    }
    lower_auth[auth_len] = '\0';
    int n = snprintf(out, out_cap, "%s://%s", scheme, lower_auth);
    return n > 0 && (size_t)n < out_cap;
}

/* Returns true ONLY when url belongs to the exact configured server origin. */
static bool nyx_is_on_server(const char *url, const char *origin) {
    if (!url || !origin || *origin == '\0' || nyx_has_unsafe_chars(url)) return false;
    size_t olen = strlen(origin);
    if (strncasecmp(url, origin, olen) != 0) return false;
    char next = url[olen];
    return next == '\0' || next == '/' || next == '?' || next == '#';
}

/* External browser links allow only https/http/mailto and NEVER leak ?claim= tokens. */
static bool nyx_may_open_outside(const char *url) {
    if (!url || *url == '\0' || nyx_has_unsafe_chars(url)) return false;
    if (strstr(url, "claim=") != NULL || strstr(url, "CLAIM=") != NULL) return false;
    if (strncasecmp(url, "https://", 8) == 0 || strncasecmp(url, "http://", 7) == 0) {
        const char *auth = strstr(url, "://") + 3;
        const char *slash = strpbrk(auth, "/?#");
        size_t alen = slash ? (size_t)(slash - auth) : strlen(auth);
        return alen > 0 && memchr(auth, '@', alen) == NULL;
    }
    if (strncasecmp(url, "mailto:", 7) == 0 && url[7] != '\0' && url[7] != '/') return true;
    return false;
}

#endif
